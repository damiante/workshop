import { useEffect, type ReactNode } from 'react';
import type { AutoStart, UsageWindow } from '../../../server/src/api-types.ts';
import { clock, type Tone } from '../format.ts';

export function Status({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className={`status ${tone}`}>{children}</span>;
}

/** Why the automatic 5-hour start limit is where it is: "with 3 agents running and about 6% for each of them and the next one". */
export const startLimitReason = (a: AutoStart) =>
  a.throttled > 0 ? `held there while ${a.throttled} paused ${a.throttled === 1 ? 'agent waits' : 'agents wait'} for older ones to finish` : a.running === 0 ? `with no agents running and about ${points(a.perAgent)} for the next one` : `with ${a.running} ${a.running === 1 ? 'agent' : 'agents'} running and about ${points(a.perAgent)} for each of them and the next one`;
const points = (n: number) => `${n < 10 ? Math.round(n * 10) / 10 : Math.round(n)}%`;

/** A usage bar with your limit as a solid line, a second one where running agents pause (`stop`) when that differs, and the weekly burndown's line dotted when it's on. `auto` says how a start limit Workshop worked out came about. */
export function Meter({ label, window, threshold, stop = threshold, burndown = null, target, auto = null }: { label: string; window: UsageWindow | null; threshold: number; stop?: number; burndown?: number | null; target?: number; auto?: AutoStart | null }) {
  const pct = window && (!window.resetsAt || window.resetsAt > Date.now()) ? window.pct : 0;
  const line = burndown === null ? threshold : Math.min(threshold, burndown);
  const title =
    stop > threshold
      ? `No new agents start above ${threshold}%${auto ? ` for now, ${startLimitReason(auto)}` : ''}. ${auto ? `Closer to ${stop}%, the newest agents pause so the older ones can finish. All pause above it.` : `Running agents carry on, and pause above ${stop}%.`}`
      : burndown === null
        ? `Workshop starts no new agents above ${threshold}%`
        : `Solid line: your limit, ${threshold}%. Dotted line: the burndown, ${Math.round(burndown)}% now${target === undefined ? '' : `, rising to ${target}% by the reset`}. No new agents start above the lower one.`;
  const limits =
    stop > threshold
      ? `no new agents above ${threshold}%, running agents pause above ${stop}%`
      : `limit ${threshold}%${burndown === null ? '' : `, burndown ${Math.round(burndown)}%`}`;
  return (
    <div className="meter" title={title}>
      <span>{label}</span>
      <div
        className="meter-track"
        role="meter"
        aria-label={`${label} allowance used, ${limits}`}
        aria-valuenow={Math.round(pct)}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div className={`meter-fill${pct > line ? ' over' : ''}`} style={{ width: `${Math.min(100, pct)}%` }} />
        <div className="meter-mark" style={{ left: `${threshold}%` }} />
        {stop > threshold && <div className="meter-mark" style={{ left: `${stop}%` }} />}
        {burndown !== null && <div className="meter-mark burndown" style={{ left: `${Math.min(100, burndown)}%` }} />}
      </div>
      <span className="muted">
        {Math.round(pct)}%{window?.resetsAt ? `, resets ${clock(window.resetsAt)}` : ''}
      </span>
    </div>
  );
}

/** A bar for how much of a run's limit is used, e.g. turns of max turns. */
/** `over` (a full bar turns the error colour) defaults to the bar being full; pass false for a progress count. */
export function Progress({ label, value, max, text, over = value >= max }: { label: string; value: number; max: number; text: string; over?: boolean }) {
  const pct = max > 0 ? Math.min(100, (value / max) * 100) : 100;
  return (
    <div className="meter">
      <span>{label}</span>
      <div className="meter-track" role="meter" aria-label={label} aria-valuenow={value} aria-valuemin={0} aria-valuemax={max}>
        <div className={`meter-fill${over ? ' over' : ''}`} style={{ width: `${pct}%` }} />
      </div>
      <span className="muted">{text}</span>
    </div>
  );
}

export function Modal({ title, onClose, className, children }: { title: string; onClose: () => void; className?: string; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={className ? `modal ${className}` : 'modal'} role="dialog" aria-modal="true" aria-label={title}>
        <div className="spread">
          <h2>{title}</h2>
          <button className="link" onClick={onClose}>
            Close
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function Panel({ title, action, children }: { title: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="panel">
      <div className="panel-head spread">
        <h2>{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

export function ErrorNote({ error }: { error: string | null | undefined }) {
  return error ? (
    <p className="notice error" role="alert">
      {error}
    </p>
  ) : null;
}
