/**
 * The one pool of agent subnets, `10.213.N.0/24`, shared by computers and browsers
 * (docs/specs/2026-12-23-agent-browser.md). A unique constraint can't span two tables, so every
 * allocation runs behind one lock in this process and reads both tables plus the subnets Docker
 * still has on `alfred.agent` networks (e.g. of an agent deleted while Docker was down).
 */
import type Docker from 'dockerode';
import { db } from './db/client.js';
import { agentBrowsers, agentComputers } from './db/schema.js';
import { type DockerApi, MAX_SUBNETS, subnetNumber, subnetOf } from './computer/docker.js';

/** Thrown when every subnet is in use; the managers turn it into a 409. */
export class SubnetsExhausted extends Error {
  constructor() {
    super(`All ${MAX_SUBNETS} agent networks are in use.`);
  }
}

let chain: Promise<unknown> = Promise.resolve();

/** Runs fn alone: no other allocation runs until it has finished (its insert included). */
export function withSubnetLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = chain.catch(() => {}).then(fn);
  chain = next.catch(() => {});
  return next;
}

/** The subnet numbers in use: both tables, Docker's agent networks, and `also`. */
async function usedNumbers(api: DockerApi | undefined, also: Iterable<string> = []): Promise<Set<number>> {
  const rows = [
    ...(await db.select({ subnet: agentComputers.subnet }).from(agentComputers)),
    ...(await db.select({ subnet: agentBrowsers.subnet }).from(agentBrowsers)),
  ].map((r) => r.subnet);
  const docker = api ? await api.alfredSubnets() : [];
  const used = new Set<number>();
  for (const s of [...rows, ...docker, ...also]) {
    const n = subnetNumber(s);
    if (n !== undefined) used.add(n);
  }
  return used;
}

/**
 * Picks the lowest free subnet and hands it to `insert` (which stores it), under the lock.
 * `also`: subnets to skip besides those in use, e.g. one Docker just refused as overlapping.
 */
export function allocateSubnet<T>(api: DockerApi | undefined, insert: (subnet: string) => Promise<T>, also: Iterable<string> = []): Promise<T> {
  return withSubnetLock(async () => {
    const used = await usedNumbers(api, also);
    let n = 1;
    while (n <= MAX_SUBNETS && used.has(n)) n++;
    if (n > MAX_SUBNETS) throw new SubnetsExhausted();
    return insert(subnetOf(n));
  });
}

/**
 * Whether the named network is missing, has this subnet, or has another one (e.g. left over from
 * an earlier row of the same agent, or from another database on the same Docker): a container
 * given an address in the stored subnet can't join it.
 */
export async function networkState(api: DockerApi, name: string, subnet: string): Promise<'missing' | 'match' | 'other'> {
  const subnets = await api.networkSubnets(name);
  if (!subnets) return 'missing';
  return subnets.includes(subnet) ? 'match' : 'other';
}

const isOverlap = (err: unknown) => /overlap/i.test(err instanceof Error ? err.message : String(err));

/**
 * Creates the network when it's missing, and recreates it when it has another subnet than the
 * stored one (its containers must be gone first: the managers recreate the container then). When Docker refuses the subnet as overlapping another
 * network (one this backend doesn't know of), picks another from the pool, stores it with
 * `setSubnet` and tries again. Returns the subnet the network has.
 */
export async function ensureNetwork(
  api: DockerApi,
  name: string,
  subnet: string,
  spec: (subnet: string) => Docker.NetworkCreateOptions,
  setSubnet: (subnet: string) => Promise<void>,
): Promise<string> {
  const state = await networkState(api, name, subnet);
  if (state === 'match') return subnet;
  if (state === 'other') await api.removeNetwork(name);
  const refused: string[] = [];
  for (let attempt = 0; ; attempt++) {
    try {
      await api.createNetwork(spec(subnet));
      return subnet;
    } catch (err) {
      if (!isOverlap(err) || attempt >= 4) throw err;
      refused.push(subnet);
      subnet = await allocateSubnet(
        api,
        async (s) => {
          await setSubnet(s);
          return s;
        },
        refused,
      );
    }
  }
}
