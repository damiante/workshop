import { describe, expect, it } from 'vitest';
import { fiveHourTarget, giveWayLimit, hoursLeft, pointsPerAgentHour, PRIOR_AGENT_HOURS, PRIOR_HOURS_LEFT, PRIOR_POINTS_PER_HOUR, resumeLimit, startLimit } from '../src/start-limit.ts';

const H = 3600_000;
const now = Date.parse('2026-12-22T10:00:00Z');

describe('startLimit', () => {
  const at = (running: number, over: Partial<Parameters<typeof startLimit>[0]> = {}) => startLimit({ stop: 85, running, use: { pointsPerHour: 8, hoursLeft: 0.5 }, resetsAt: now + 4 * H, now, ...over });

  it('keeps room under the pause limit for each running agent and the next one', () => {
    expect(at(0)).toEqual({ limit: 81, perAgent: 4 });
    expect(at(3).limit).toBe(69);
    expect(at(6).limit).toBe(57);
  });

  it('counts use only until the window resets, so the limit rises towards the pause limit before it', () => {
    expect(at(5).limit).toBe(61);
    expect(at(5, { resetsAt: now + 15 * 60_000 }).limit).toBe(73);
    expect(at(5, { resetsAt: now + 60_000 }).limit).toBe(84);
    // No reset time, or one that has passed: a whole window may be ahead.
    expect(at(5, { resetsAt: null }).limit).toBe(61);
    expect(at(5, { resetsAt: now - 1 }).limit).toBe(61);
  });

  it('always lets one agent start under half the pause limit, and goes below 0 when the running ones need the window', () => {
    const use = { pointsPerHour: 100, hoursLeft: 2 };
    expect(at(0, { use })).toMatchObject({ limit: 42, perAgent: 42.5 });
    expect(at(1, { use }).limit).toBe(0);
    expect(at(2, { use }).limit).toBeLessThan(0);
  });

  it('stays at the ends when the pause limit is there', () => {
    expect(at(0, { stop: 0 })).toMatchObject({ limit: 0, perAgent: 0 });
    expect(at(0, { stop: 100, use: { pointsPerHour: 0, hoursLeft: 1 } }).limit).toBe(100);
  });
});

describe('pointsPerAgentHour', () => {
  const resets = now + 5 * H;
  const r = (min: number, five: number | null, active: number | null, fiveResets: number | null = resets) => ({ ts: now + min * 60_000, five, fiveResets, active });
  const blend = (points: number, hours: number) => (PRIOR_POINTS_PER_HOUR * PRIOR_AGENT_HOURS + points) / (PRIOR_AGENT_HOURS + hours);

  it('starts from a typical figure and moves to what was measured', () => {
    expect(pointsPerAgentHour([])).toBe(PRIOR_POINTS_PER_HOUR);
    // 4 agents for an hour, 40 points: 10 an agent-hour.
    expect(pointsPerAgentHour([r(0, 10, 4), r(30, 30, 4), r(60, 50, 4)])).toBeCloseTo(blend(40, 4));
    const long = Array.from({ length: 200 }, (_, i) => r(i * 60, (i % 5) * 20, 1, now + (Math.floor(i / 5) + 1) * 5 * H));
    expect(pointsPerAgentHour(long)).toBeGreaterThan(19);
  });

  it("counts a rise once when agents' readings arrive out of order", () => {
    expect(pointsPerAgentHour([r(0, 10, 2), r(20, 20, 2), r(21, 12, 2), r(40, 20, 2), r(60, 22, 2)])).toBeCloseTo(blend(12, 2));
  });

  it('skips time without agents, gaps, resets and readings without figures', () => {
    expect(pointsPerAgentHour([r(0, 10, 0), r(30, 30, 0), r(60, 50, 2)])).toBe(PRIOR_POINTS_PER_HOUR);
    expect(pointsPerAgentHour([r(0, 10, 2), r(180, 60, 2)])).toBe(PRIOR_POINTS_PER_HOUR);
    expect(pointsPerAgentHour([r(0, 60, 2), r(30, 90, 2, resets + 5 * H)])).toBe(PRIOR_POINTS_PER_HOUR);
    expect(pointsPerAgentHour([r(0, 10, null), r(30, null, 2), r(60, 50, 2)])).toBe(PRIOR_POINTS_PER_HOUR);
    // Your use while nothing ran isn't charged to the agents that start afterwards.
    expect(pointsPerAgentHour([r(0, 10, 0), r(30, 50, 0), r(31, 50, 1), r(61, 54, 1)])).toBeCloseTo(blend(4, 0.5));
  });
});

describe('giving way to older agents', () => {
  it('pauses each agent where the ones ahead of it need the rest, and the oldest only at the pause limit', () => {
    expect([0, 1, 2, 3].map((ahead) => giveWayLimit(85, ahead, 4))).toEqual([85, 81, 77, 73]);
    // However many are ahead, nothing pauses in an empty window.
    expect(giveWayLimit(85, 30, 4)).toBe(0);
  });

  it('resumes an agent when everything running and it have room, or in the place of one that finished while it fits there', () => {
    expect(resumeLimit(85, 2, 4, false)).toBe(73);
    expect(resumeLimit(85, 0, 4, false)).toBe(81);
    expect(resumeLimit(85, 2, 4, true)).toBe(77);
    expect(resumeLimit(85, 0, 4, true)).toBe(85);
    // Without a place to take, always below where it would give way again.
    for (let ahead = 0; ahead < 10; ahead++) expect(resumeLimit(85, ahead, 4, false)).toBeLessThan(giveWayLimit(85, ahead, 4));
  });
});

describe('hoursLeft', () => {
  it('starts from a typical figure', () => {
    expect(hoursLeft([])).toBe(PRIOR_HOURS_LEFT);
  });

  it('is half the length when every run takes the same time', () => {
    expect(hoursLeft(Array(1000).fill(2))).toBeCloseTo(1, 2);
  });

  it('goes by the long runs, which are the ones usually running, not by many short ones', () => {
    const lengths = [...Array(900).fill(0.02), ...Array(100).fill(2)];
    expect(hoursLeft(lengths)).toBeGreaterThan(0.85); // the plain mean is 0.22
  });
});

describe('fiveHourTarget', () => {
  it('is the pause limit while the start limit moves', () => {
    const limits = { fiveHour: 61, fiveHourStop: 85, weekly: 80 };
    expect(fiveHourTarget({ limits, autoStart: null })).toBe(61);
    expect(fiveHourTarget({ limits, autoStart: { limit: 61, running: 5, throttled: 0, perAgent: 4, fixed: 70 } })).toBe(85);
  });
});
