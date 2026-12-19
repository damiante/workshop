import { clearAlert, raiseAlert } from '../alerts.ts';
import { config } from '../config.ts';
import { environmentOf, getConnection, setConnectionStatus, type Connection } from '../providers/index.ts';
import { hostNetworkProblem } from './gates.ts';

/**
 * Whether containers on each agent host can reach the network. The host check only pings the container engine, which
 * keeps answering when containers have lost DNS or their route out; then every run there fails while the host still
 * looks healthy. So Workshop also runs a short container that reaches GitHub and the Claude API: every
 * NETWORK_OK_RECHECK_MS while that works, every NETWORK_FAIL_RECHECK_MS while it doesn't, and at once after a run
 * failed there for want of the network (`networkDown`). A host is healthy only while both checks pass.
 */
export const NETWORK_OK_RECHECK_MS = 10 * 60_000;
export const NETWORK_FAIL_RECHECK_MS = 2 * 60_000;
const NETWORK_TIMEOUT_MS = 60_000;
const ENDPOINTS = ['https://github.com', 'https://api.anthropic.com'];
/** `sh -c` script: curl exits non-zero on DNS, connection and TLS failures, not on HTTP status codes. */
const SCRIPT = `for u in ${ENDPOINTS.join(' ')}; do curl -sS -o /dev/null --max-time 20 "$u" || exit 1; done`;

const state = new Map<number, { checkedAt: number; error: string | null }>();

/** Why containers on this host can't reach the network, from its latest check, or null. */
export const networkError = (hostId: number) => state.get(hostId)?.error ?? null;

export const forgetNetwork = (hostId?: number) => (hostId === undefined ? state.clear() : state.delete(hostId));

/** The connection status message for a host whose containers can't reach the network. */
export const NETWORK_STATUS = "Containers can't reach the network";
const statusText = (reason: string) => `${NETWORK_STATUS}: ${reason}`;

/**
 * A run on this host just failed for want of the network: the host is unhealthy at once, so the next ticket isn't
 * placed there, until a check (due at the next host check) says otherwise.
 */
export function networkDown(host: Connection, reason: string) {
  state.set(host.id, { checkedAt: 0, error: reason });
  setConnectionStatus(host.id, 'error', statusText(reason));
  alert(host, reason);
}

const checking = new Set<number>();

/**
 * Runs a due network check in the background and applies it: a host that answers its ping but whose containers can't
 * reach the network is unhealthy; one whose containers can again is healthy (`onRecovered` then fills its slots).
 * A host whose ping fails keeps that status.
 */
export async function refreshNetwork(host: Connection, onRecovered: () => void) {
  if (checking.has(host.id)) return;
  checking.add(host.id);
  try {
    const error = await checkNetwork(host);
    const now = getConnection(host.id);
    if (!now) return;
    const networkStatus = now.status === 'ok' || (now.status === 'error' && (now.error ?? '').startsWith(NETWORK_STATUS));
    if (!networkStatus) return;
    if (error) setConnectionStatus(host.id, 'error', statusText(error));
    else if (now.status !== 'ok') {
      setConnectionStatus(host.id, 'ok');
      onRecovered();
    }
  } finally {
    checking.delete(host.id);
  }
}

/** The status a host whose ping answered should show, given its latest network check. */
export function pingedStatus(hostId: number): { status: 'ok' | 'error'; error: string | null } {
  const error = networkError(hostId);
  return error ? { status: 'error', error: statusText(error) } : { status: 'ok', error: null };
}

function alert(host: Connection, reason: string) {
  raiseAlert('error', 'host-network', `Containers on agent host ${host.name} can't reach the network: ${reason}. Workshop starts no agents there until they can; it checks again every few minutes.`, `host:${host.id}`);
}

/** Runs the network check on this host when it's due. Returns the reason containers can't reach the network, or null. */
export async function checkNetwork(host: Connection, now = Date.now()): Promise<string | null> {
  const last = state.get(host.id);
  if (last && now - last.checkedAt < (last.error ? NETWORK_FAIL_RECHECK_MS : NETWORK_OK_RECHECK_MS)) return last.error;
  const error = await reachOut(host).catch((err: Error) => err.message.replace(/\.+$/, ''));
  state.set(host.id, { checkedAt: now, error });
  if (error) alert(host, error);
  else clearAlert('host-network', `host:${host.id}`);
  return error;
}

async function reachOut(host: Connection): Promise<string | null> {
  const env = environmentOf(host);
  await env.ensureImage(config.agentImage);
  const id = await env.start({
    image: config.agentImage,
    entrypoint: ['sh', '-c', SCRIPT],
    cmd: ['net-check'], // $0 for the script
    env: {},
    labels: { 'workshop.instance': config.instance, 'workshop.netcheck': String(host.id) },
  });
  const lines: string[] = [];
  let timer: NodeJS.Timeout | undefined;
  try {
    const followed = env.follow(id, 0, (l) => void lines.push(l.text));
    const timeout = new Promise<'timeout'>((done) => (timer = setTimeout(() => done('timeout'), NETWORK_TIMEOUT_MS)));
    if ((await Promise.race([followed.then(() => 'done' as const), timeout])) === 'timeout') return `no answer from ${ENDPOINTS.join(' or ')} after ${NETWORK_TIMEOUT_MS / 1000} s`;
    const { exitCode } = await env.wait(id);
    if (exitCode === 0) return null;
    return hostNetworkProblem(lines) ?? (lines.at(-1)?.trim() || `the check exited with ${exitCode}`);
  } finally {
    clearTimeout(timer);
    await env.remove(id).catch(() => {});
  }
}
