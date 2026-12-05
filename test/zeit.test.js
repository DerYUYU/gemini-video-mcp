import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseZeit, alsOffset, alsZeitcode } from '../src/time.js';

test('Zeitcodes und Sekunden mit Einheit', () => {
  assert.equal(parseZeit('12:30', 'start'), 750);
  assert.equal(parseZeit('1:02:30', 'start'), 3750);
  assert.equal(parseZeit('750s', 'start'), 750);
  assert.equal(parseZeit('1.5s', 'start'), 1.5);
  assert.equal(parseZeit(undefined, 'start'), null);
  assert.equal(parseZeit('', 'start'), null);
});

test('Unsinn wird abgelehnt', () => {
  assert.throws(() => parseZeit('abc', 'start'), { name: 'FehlerZeit' });
  assert.throws(() => parseZeit(-5, 'start'), { name: 'FehlerZeit' });
  assert.throws(() => parseZeit({}, 'start'), { name: 'FehlerZeit' });
});

test('Ausgabeformate', () => {
  assert.equal(alsOffset(750), '750s');
  assert.equal(alsZeitcode(750), '12:30');
  assert.equal(alsZeitcode(3750), '1:02:30');
});
