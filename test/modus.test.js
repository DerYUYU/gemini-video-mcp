import { test } from 'node:test';
import assert from 'node:assert/strict';

import { waehleModus } from '../src/analyze.js';

const plan = (args) => waehleModus({ mode: 'auto', detail: 'normal', start: null, end: null, ...args });

test('auto: ganzes Video ist agentic', () => {
  const p = plan({});
  assert.equal(p.modus, 'agentic');
  assert.equal(p.processing, 'agentic');
});

test('auto: Ausschnitt mit Anfang und Ende bis 5 Minuten ist static low', () => {
  const p = plan({ start: 60, end: 360 });
  assert.equal(p.modus, 'static');
  assert.deepEqual(p.processing, { type: 'static', start_offset: '60s', end_offset: '360s' });
  assert.equal(p.resolution, 'low');
});

test('auto: nur Anfang oder nur Ende ist agentic, nicht das ganze Restvideo static', () => {
  assert.equal(plan({ start: 60 }).modus, 'agentic');
  assert.equal(plan({ end: 60 }).modus, 'agentic');
});

test('auto: Ausschnitt laenger als 5 Minuten ist agentic', () => {
  assert.equal(plan({ start: 0, end: 301 }).modus, 'agentic');
});

test('detail hoch ohne engen Ausschnitt wird abgelehnt', () => {
  assert.throws(() => plan({ detail: 'hoch' }), { name: 'FehlerEingabe' });
  assert.throws(() => plan({ detail: 'hoch', start: 10 }), { name: 'FehlerEingabe' });
  assert.throws(() => plan({ detail: 'hoch', start: 0, end: 400 }), { name: 'FehlerEingabe' });
});

test('detail hoch mit engem Ausschnitt ist static high und ueberstimmt agentic', () => {
  const p = plan({ detail: 'hoch', mode: 'agentic', start: 0, end: 60 });
  assert.equal(p.modus, 'static');
  assert.equal(p.resolution, 'high');
  assert.ok(p.hinweise.some((h) => h.includes('ueberstimmt')));
});

test('ausdruecklich static ohne Ausschnitt bleibt erlaubt, mit Warnung', () => {
  const p = plan({ mode: 'static' });
  assert.equal(p.modus, 'static');
  assert.ok(p.hinweise.some((h) => h.includes('sehr teuer')));
});

test('detail mittel ist static medium, nur mit engem Ausschnitt', () => {
  assert.throws(() => plan({ detail: 'mittel' }), { name: 'FehlerEingabe' });
  const p = plan({ detail: 'mittel', start: 0, end: 60 });
  assert.equal(p.modus, 'static');
  assert.equal(p.resolution, 'medium');
});

test('Begruendung ist kurz und nennt den Grund, ohne Dauerhinweis zur Aufloesung', () => {
  assert.match(plan({}).begruendung, /ganzes Video/);
  assert.match(plan({ start: 0, end: 60 }).begruendung, /bis 5 min/);
  assert.equal(plan({ start: 0, end: 60 }).hinweise.length, 0);
});
