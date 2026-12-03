// resolve ID: clear a coverage_gap or send_unknown fault after review.
import { BridgeError } from '../errors.js';
import { resolveFault } from '../store/faults.js';
import { parse } from './shared.js';

export async function run({ args, db, now }) {
  const { positionals } = parse(args, {}, { min: 1, max: 1, name: 'resolve' });
  if (!resolveFault(db, positionals[0], now())) {
    throw new BridgeError('fault_not_found',
      `No open coverage_gap or send_unknown fault ${positionals[0]}. Other faults clear themselves.`);
  }
  return { output: { resolved: true, id: positionals[0] } };
}
