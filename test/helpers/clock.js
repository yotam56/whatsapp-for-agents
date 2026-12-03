// Minimal fake clock for tests: now() and advance(ms).
export function fakeClock(start = Date.parse('2026-12-03T10:00:00.000Z')) {
  let t = start;
  return { now: () => t, advance(ms) { t += ms; return t; }, set(v) { t = v; } };
}

// Lets pending promise chains run: several macrotask turns.
export async function settle(turns = 20) {
  for (let i = 0; i < turns; i++) await new Promise(resolve => setImmediate(resolve));
}

// A manual scheduler with the watcher's timer interface ({ every, after }), driven by a fake clock.
// advance(ms) fires due timers in time order, moving the clock to each one, and lets async work
// started by a timer run before the next fires.
export function fakeScheduler(clock) {
  const timers = new Set();
  const add = (ms, fn, repeat) => {
    const timer = { at: clock.now() + ms, ms, fn, repeat };
    timers.add(timer);
    return () => timers.delete(timer);
  };
  return {
    every: (ms, fn) => add(ms, fn, true),
    after: (ms, fn) => add(ms, fn, false),
    get size() { return timers.size; },
    async advance(ms) {
      const end = clock.now() + ms;
      for (;;) {
        let next = null;
        for (const timer of timers) if (timer.at <= end && (!next || timer.at < next.at)) next = timer;
        if (!next) break;
        // After a clock jump an overdue timer fires once, now, like a real timer after sleep.
        clock.set(Math.max(clock.now(), next.at));
        if (next.repeat) next.at = clock.now() + next.ms; else timers.delete(next);
        next.fn();
        await new Promise(resolve => setImmediate(resolve));
      }
      clock.set(end);
      await settle();
    },
  };
}
