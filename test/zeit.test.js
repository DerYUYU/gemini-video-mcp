import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseZeit, alsOffset, alsZeitcode } from '../src/time.js';

test('Zahl ohne Einheit ist Sekunden (E2)', () => {
  assert.equal(parseZeit(90, 'start'), 90);
  assert.equal(parseZeit('90', 'start'), 90);
  assert.equal(parseZeit('12.5', 'start'), 12.5);
});

test('Zeitcodes, auch mit mehr als 99 Minuten', () => {
  assert.equal(parseZeit('12:30', 'start'), 750);
  assert.equal(parseZeit('1:02:30', 'start'), 3750);
  assert.equal(parseZeit('100:00', 'start'), 6000);
  assert.equal(parseZeit('0:05', 'start'), 5);
});

test('Einheiten: s, m, h kombinierbar', () => {
  assert.equal(parseZeit('750s', 'start'), 750);
  assert.equal(parseZeit('1.5s', 'start'), 1.5);
  assert.equal(parseZeit('1m30s', 'start'), 90);
  assert.equal(parseZeit('2h', 'start'), 7200);
  assert.equal(parseZeit('1h2m3s', 'start'), 3723);
  assert.equal(parseZeit('5m', 'start'), 300);
});

test('leer ist null', () => {
  assert.equal(parseZeit(undefined, 'start'), null);
  assert.equal(parseZeit('', 'start'), null);
});

test('Unsinn wird abgelehnt', () => {
  for (const wert of ['abc', '1:75', '1:60:00', '1:00:60', 'm', '1m30', -5, Infinity, {}, '25h']) {
    assert.throws(() => parseZeit(wert, 'start'), { name: 'FehlerZeit' }, String(wert));
  }
});

test('Ausgabeformate', () => {
  assert.equal(alsOffset(750), '750s');
  assert.equal(alsZeitcode(750), '12:30');
  assert.equal(alsZeitcode(3750), '1:02:30');
});
