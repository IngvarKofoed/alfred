/**
 * Docker access for agent computers (docs/specs/2026-12-23-agent-computers.md). The backend never
 * touches the Docker socket: it talks to the socket proxy at `DOCKER_HOST` (tcp://127.0.0.1:2375
 * in dev), which allows only the container, network, volume and image (read) endpoints. The
 * container config is built here, in code only, from fixed values: the proxy filters endpoints,
 * not request bodies.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import Docker from 'dockerode';

export const AGENT_IMAGE = 'alfred-agent:latest';
export const EXECD_PORT = 7000;
/** Agent networks get `10.213.N.0/24`, N from 1 to 254. */
export const SUBNET_PREFIX = '10.213';
export const MAX_SUBNETS = 254;

export const containerName = (agentId: string) => `alfred-agent-${agentId}`;
export const networkName = (agentId: string) => `alfred-agent-${agentId}`;
export const volumeName = (agentId: string) => `alfred-workspace-${agentId}`;

/**
 * The containers' resolv.conf, bind-mounted read-only over /etc/resolv.conf. Docker's embedded
 * resolver (127.0.0.11) doesn't answer under gVisor: it relies on an iptables redirect inside the
 * container's network namespace, which gVisor's own network stack ignores. So containers ask the
 * public resolvers directly (the egress rules drop lookups to LAN or Tailscale resolvers).
 */
export const RESOLV_CONF = process.env.AGENT_RESOLV_CONF || resolve(import.meta.dirname, '../../../data/agent-resolv.conf');
const RESOLV_CONTENT = '# Written by Alfred for agent computers (docs/specs/2026-12-23-agent-computers.md).\nnameserver 1.1.1.1\nnameserver 9.9.9.9\noptions edns0\n';

/** Writes the resolv.conf file if it is missing or differs; returns its path. */
export function ensureResolvConf(path = RESOLV_CONF): string {
  let current: string | undefined;
  try {
    current = readFileSync(path, 'utf8');
  } catch {}
  if (current !== RESOLV_CONTENT) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, RESOLV_CONTENT, { mode: 0o644 });
  }
  return path;
}

export const subnetOf = (n: number) => `${SUBNET_PREFIX}.${n}.0/24`;
/** The third octet of a subnet this backend allocated, or undefined. */
export function subnetNumber(subnet: string): number | undefined {
  const m = /^10\.213\.(\d{1,3})\.0\/24$/.exec(subnet);
  const n = m ? Number(m[1]) : NaN;
  return n >= 1 && n <= MAX_SUBNETS ? n : undefined;
}
const octets = (subnet: string) => subnet.replace(/\.0\/24$/, '');
export const gatewayOf = (subnet: string) => `${octets(subnet)}.1`;
/** The container's fixed address on its network: execd is reached here. */
export const containerIp = (subnet: string) => `${octets(subnet)}.2`;

export type ContainerState = { exists: false } | { exists: true; running: boolean; id: string };

/** What the manager needs from Docker; the tests use a fake. */
export interface DockerApi {
  ping(): Promise<void>;
  imageExists(image: string): Promise<boolean>;
  /** The subnets of the named network, or undefined when it doesn't exist. */
  networkSubnets(name: string): Promise<string[] | undefined>;
  /** The subnets of every agent network Docker has (label `alfred.agent`), including orphaned ones. */
  alfredSubnets(): Promise<string[]>;
  createNetwork(opts: Docker.NetworkCreateOptions): Promise<void>;
  removeNetwork(name: string): Promise<void>;
  createVolume(name: string, labels: Record<string, string>): Promise<void>;
  removeVolume(name: string): Promise<void>;
  createContainer(opts: Docker.ContainerCreateOptions): Promise<string>;
  inspectContainer(name: string): Promise<ContainerState>;
  startContainer(name: string): Promise<void>;
  /** Stops with SIGTERM, then SIGKILL after `timeoutS` (default 5 s). */
  stopContainer(name: string, timeoutS?: number): Promise<void>;
  removeContainer(name: string): Promise<void>;
}

const LABELS = (agentId: string) => ({ 'alfred.agent': agentId });

/** The agent network: its own bridge with a subnet this backend allocated. */
export function networkSpec(agentId: string, subnet: string): Docker.NetworkCreateOptions {
  return {
    Name: networkName(agentId),
    Driver: 'bridge',
    CheckDuplicate: true,
    Labels: LABELS(agentId),
    IPAM: { Driver: 'default', Config: [{ Subnet: subnet, Gateway: gatewayOf(subnet) }] },
  };
}

/** The container: fixed values only. Nothing from a request or the model reaches this. */
export function containerSpec(agentId: string, token: string, subnet: string, resolvConf = RESOLV_CONF): Docker.ContainerCreateOptions {
  return {
    name: containerName(agentId),
    Image: AGENT_IMAGE,
    User: '1000:1000',
    Env: [`EXECD_TOKEN=${token}`, 'HOME=/workspace/.home'],
    Labels: LABELS(agentId),
    WorkingDir: '/workspace',
    HostConfig: {
      Runtime: 'runsc',
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      NanoCpus: 2e9,
      Memory: 2 * 1024 ** 3,
      PidsLimit: 512,
      RestartPolicy: { Name: 'unless-stopped' },
      Mounts: [
        { Type: 'volume', Source: volumeName(agentId), Target: '/workspace' },
        // Public resolvers, asked directly: see RESOLV_CONF.
        { Type: 'bind', Source: resolvConf, Target: '/etc/resolv.conf', ReadOnly: true },
      ],
      NetworkMode: networkName(agentId),
      Dns: ['1.1.1.1', '9.9.9.9'],
      Privileged: false,
    },
    NetworkingConfig: {
      EndpointsConfig: { [networkName(agentId)]: { IPAMConfig: { IPv4Address: containerIp(subnet) } } },
    },
  };
}

const statusOf = (err: unknown) => (err as { statusCode?: number })?.statusCode;
/** Runs a removal, treating "not there" (404) as done. */
async function gone(p: Promise<unknown>): Promise<void> {
  try {
    await p;
  } catch (err) {
    if (statusOf(err) !== 404) throw err;
  }
}

/** A `dockerode` client on the socket proxy. */
export function dockerodeApi(host: string, port: number): DockerApi {
  const d = new Docker({ host, port, protocol: 'http', timeout: 120_000 });
  return {
    async ping() {
      await d.ping();
    },
    async imageExists(image) {
      try {
        await d.getImage(image).inspect();
        return true;
      } catch (err) {
        if (statusOf(err) === 404) return false;
        throw err;
      }
    },
    async networkSubnets(name) {
      try {
        const n = (await d.getNetwork(name).inspect()) as { IPAM?: { Config?: { Subnet?: string }[] } };
        return (n.IPAM?.Config ?? []).map((c) => c.Subnet).filter((x): x is string => typeof x === 'string');
      } catch (err) {
        if (statusOf(err) === 404) return undefined;
        throw err;
      }
    },
    async alfredSubnets() {
      const nets = await d.listNetworks({ filters: { label: ['alfred.agent'] } });
      return nets.flatMap((n) => (n.IPAM?.Config ?? []).map((c) => c.Subnet).filter((x): x is string => typeof x === 'string'));
    },
    async createNetwork(opts) {
      await d.createNetwork(opts);
    },
    removeNetwork: (name) => gone(d.getNetwork(name).remove()),
    async createVolume(name, labels) {
      await d.createVolume({ Name: name, Labels: labels });
    },
    removeVolume: (name) => gone(d.getVolume(name).remove()),
    async createContainer(opts) {
      const c = await d.createContainer(opts);
      return c.id;
    },
    async inspectContainer(name) {
      try {
        const info = await d.getContainer(name).inspect();
        return { exists: true, running: Boolean(info.State?.Running), id: info.Id };
      } catch (err) {
        if (statusOf(err) === 404) return { exists: false };
        throw err;
      }
    },
    async startContainer(name) {
      try {
        await d.getContainer(name).start();
      } catch (err) {
        if (statusOf(err) !== 304) throw err; // already running
      }
    },
    async stopContainer(name, timeoutS = 5) {
      try {
        await d.getContainer(name).stop({ t: timeoutS });
      } catch (err) {
        if (statusOf(err) !== 304 && statusOf(err) !== 404) throw err;
      }
    },
    removeContainer: (name) => gone(d.getContainer(name).remove({ force: true })),
  };
}

export type DockerConfig = { api: DockerApi } | { error: string };

/** The Docker client from `DOCKER_HOST`, or why there is none. Only tcp:// (the socket proxy) is accepted. */
export function dockerFromEnv(env: NodeJS.ProcessEnv = process.env): DockerConfig {
  const raw = env.DOCKER_HOST?.trim();
  if (!raw) return { error: 'Docker isn\'t set up: DOCKER_HOST isn\'t set. Run scripts/setup-host.sh, start the socket proxy and set DOCKER_HOST=tcp://127.0.0.1:2375 in .env.' };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { error: `DOCKER_HOST (${raw}) isn't a valid address; use tcp://127.0.0.1:2375.` };
  }
  if (url.protocol !== 'tcp:' && url.protocol !== 'http:') {
    return { error: 'DOCKER_HOST must point at the socket proxy (tcp://127.0.0.1:2375), never the Docker socket itself.' };
  }
  return { api: dockerodeApi(url.hostname, Number(url.port || 2375)) };
}
