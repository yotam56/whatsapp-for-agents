// retry EVENT_ID | --parked: re-queue parked webhook deliveries.
import { BridgeError } from '../errors.js';
import { retryEvents } from '../store/events.js';
import { parse } from './shared.js';

export async function run({ args, db, now }) {
  const { values, positionals } = parse(args, { parked: { type: 'boolean' } }, { min: 0, max: 1, name: 'retry' });
  if (values.parked) {
    if (positionals.length) throw new BridgeError('usage', 'retry: use either EVENT_ID or --parked.');
    return { output: { retried: retryEvents(db, { parked: true }, now()) } };
  }
  if (!positionals.length) throw new BridgeError('usage', 'retry: give an EVENT_ID or --parked.');
  const row = db.prepare('SELECT state FROM events WHERE id = ?').get(positionals[0]);
  if (!row) throw new BridgeError('event_not_found', `No event ${positionals[0]}.`);
  if (row.state !== 'parked') throw new BridgeError('event_not_parked', `Event ${positionals[0]} is ${row.state}, not parked.`);
  return { output: { retried: retryEvents(db, { id: positionals[0] }, now()) } };
}
