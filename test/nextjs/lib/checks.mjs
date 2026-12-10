// Soft assertions: a scenario records every mismatch instead of stopping at the
// first one, so one run shows everything that is wrong with an event.
import { isDeepStrictEqual } from 'node:util';

const show = (value) => {
  const text = JSON.stringify(value);
  return text === undefined ? String(value) : text.length > 300 ? `${text.slice(0, 300)}...` : text;
};

export class Checks {
  failures = [];
  notes = [];
  /** How many events the sink must hold for this scenario at the end of the run. */
  expectedEvents = null;

  fail(message) {
    this.failures.push(message);
  }

  ok(condition, message) {
    if (!condition) this.failures.push(message);
    return Boolean(condition);
  }

  equal(actual, expected, label) {
    return this.ok(isDeepStrictEqual(actual, expected), `${label}: expected ${show(expected)}, got ${show(actual)}`);
  }

  match(actual, regexp, label) {
    return this.ok(typeof actual === 'string' && regexp.test(actual), `${label}: expected to match ${regexp}, got ${show(actual)}`);
  }

  includes(actual, part, label) {
    return this.ok(typeof actual === 'string' && actual.includes(part), `${label}: expected to contain ${show(part)}, got ${show(actual)}`);
  }

  note(text) {
    this.notes.push(text);
  }
}
