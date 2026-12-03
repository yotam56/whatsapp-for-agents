// Minimal fake clock for tests: now() and advance(ms).
export function fakeClock(start = Date.parse('2026-12-03T10:00:00.000Z')) {
  let t = start;
  return { now: () => t, advance(ms) { t += ms; return t; }, set(v) { t = v; } };
}
