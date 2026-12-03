import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { startWatchdog } from '../../src/watcher/watchdog.js';

test('onStall fires when beats stop', async () => {
  let stalls = 0;
  const dog = startWatchdog({ timeoutMs: 150, onStall: () => { stalls++; } });
  try {
    for (let i = 0; i < 6; i++) { dog.beat(); await delay(50); }
    assert.equal(stalls, 0, 'beating keeps it quiet');
    // Worker start-up can take a second on slow CI runners, so wait with a deadline.
    const deadline = Date.now() + 5000;
    while (stalls === 0 && Date.now() < deadline) await delay(25);
    assert.equal(stalls, 1, 'fires after beats stop');
    await delay(300);
    assert.equal(stalls, 1, 'fires once');
  } finally {
    await dog.stop();
  }
});
