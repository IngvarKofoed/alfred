/**
 * The browser container's Docker config (docs/specs/2026-12-23-agent-browser.md): fixed values
 * only, as for the computer (computer/docker.ts). Its own network and profile volume, so nothing
 * the computer's shell runs can reach the browser's debugging connection or its cookies.
 */
import type Docker from 'dockerode';
import { containerIp, gatewayOf, RESOLV_CONF } from '../computer/docker.js';

export const BROWSER_IMAGE = 'alfred-browser:latest';
export const BROWSERD_PORT = 7001;
/** Chromium exits cleanly on SIGTERM (keeping the session); Docker's default grace. */
export const BROWSER_STOP_S = 10;

export const browserContainerName = (agentId: string) => `alfred-browser-${agentId}`;
export const browserNetworkName = (agentId: string) => `alfred-browser-${agentId}`;
export const profileVolumeName = (agentId: string) => `alfred-browser-profile-${agentId}`;

/** `alfred.agent` puts the network in the shared subnet pool (alfredSubnets lists it). */
export const BROWSER_LABELS = (agentId: string) => ({ 'alfred.agent': agentId, 'alfred.kind': 'browser' });

export function browserNetworkSpec(agentId: string, subnet: string): Docker.NetworkCreateOptions {
  return {
    Name: browserNetworkName(agentId),
    Driver: 'bridge',
    CheckDuplicate: true,
    Labels: BROWSER_LABELS(agentId),
    IPAM: { Driver: 'default', Config: [{ Subnet: subnet, Gateway: gatewayOf(subnet) }] },
  };
}

/** The container: fixed values only. Nothing from a request or the model reaches this. */
export function browserContainerSpec(agentId: string, token: string, subnet: string, resolvConf = RESOLV_CONF): Docker.ContainerCreateOptions {
  return {
    name: browserContainerName(agentId),
    Image: BROWSER_IMAGE,
    User: '1000:1000',
    Env: [`BROWSERD_TOKEN=${token}`],
    Labels: BROWSER_LABELS(agentId),
    HostConfig: {
      Runtime: 'runsc',
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      NanoCpus: 2e9,
      Memory: 2 * 1024 ** 3,
      PidsLimit: 512,
      ShmSize: 1024 ** 3,
      RestartPolicy: { Name: 'unless-stopped' },
      Mounts: [
        { Type: 'volume', Source: profileVolumeName(agentId), Target: '/profile' },
        // Public resolvers, asked directly: see RESOLV_CONF in computer/docker.ts.
        { Type: 'bind', Source: resolvConf, Target: '/etc/resolv.conf', ReadOnly: true },
      ],
      NetworkMode: browserNetworkName(agentId),
      Dns: ['1.1.1.1', '9.9.9.9'],
      Privileged: false,
    },
    NetworkingConfig: {
      EndpointsConfig: { [browserNetworkName(agentId)]: { IPAMConfig: { IPv4Address: containerIp(subnet) } } },
    },
  };
}
