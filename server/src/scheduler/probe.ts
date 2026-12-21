// What the short checks that run on an agent host share (a plan's usage, a plan's models).
import { listConnections } from '../providers/index.ts';

/** A wait that `withTimeout` gave up on. */
export class TimedOut extends Error {}

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimedOut(`no answer after ${ms / 1000} s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * The hosts a check may run on: switched on, healthy ones first in your order, then ones not checked yet.
 * A host whose check failed is skipped, and a schedule doesn't matter (a check is brief).
 */
export function probeHosts() {
  const on = listConnections('environment').filter((h) => h.status !== 'error' && (h.config as { available?: boolean }).available !== false);
  return [...on.filter((h) => h.status === 'ok'), ...on.filter((h) => h.status !== 'ok')];
}
