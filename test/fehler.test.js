import { test } from 'node:test';
import assert from 'node:assert/strict';

import { klassifiziere, kontingentArt, uebersetzeFehler, naechsteRuecksetzung, ruecksetzungText } from '../src/gemini.js';

/** Nachbau eines SDK-Fehlers (APIError) mit Status, Meldung und Fehlerkoerper. */
function apiFehler(status, message, details) {
  const body = JSON.stringify({ error: { code: status, message, details } });
  return Object.assign(new Error(`${status} ${message}`), { name: 'APIError', status, body });
}

test('klassifiziere: Status vor Text', () => {
  assert.equal(klassifiziere(apiFehler(503, 'overloaded')).art, 'ueberlastet');
  assert.equal(klassifiziere(apiFehler(500, 'internal')).art, 'ueberlastet');
  assert.equal(klassifiziere(apiFehler(504, 'deadline')).art, 'ueberlastet');
  assert.equal(klassifiziere(apiFehler(404, 'models/x is not found')).art, 'modell');
  assert.equal(klassifiziere(apiFehler(404, 'File files/abc not found')).art, 'abgelehnt');
  assert.equal(klassifiziere(apiFehler(400, 'Model x is not supported')).art, 'modell');
  assert.equal(klassifiziere(apiFehler(400, 'Invalid start_offset in processing')).art, 'abgelehnt');
  assert.equal(klassifiziere(apiFehler(403, 'permission denied')).art, 'zugriff');
  assert.equal(klassifiziere(Object.assign(new Error('x'), { name: 'APIUserAbortError' })).art, 'abbruch');
  assert.equal(klassifiziere(Object.assign(new Error('x'), { name: 'APIConnectionTimeoutError' })).art, 'timeout');
  const netz = Object.assign(new Error('Connection error.'), { cause: Object.assign(new Error('socket'), { code: 'ECONNRESET' }) });
  assert.equal(klassifiziere(netz).art, 'netz');
});

test('kontingentArt: Grenze 0, Tageslimit, Minutenlimit mit Wartezeit', () => {
  const q = (quotaId, quotaValue = '20', extra = []) =>
    apiFehler(429, 'quota', [{ violations: [{ quotaId, quotaValue }] }, ...extra]);
  assert.equal(kontingentArt(q('GenerateRequestsPerDayPerProjectPerModel-FreeTier', '0')).art, 'grenze0');
  assert.equal(kontingentArt(apiFehler(429, 'Quota exceeded, limit: 0, model: gemini-4-neon')).art, 'grenze0');
  assert.equal(kontingentArt(q('GenerateRequestsPerDayPerProjectPerModel-FreeTier')).art, 'tageslimit');
  const minute = kontingentArt(q('GenerateRequestsPerMinutePerProjectPerModel-FreeTier', '5', [{ retryDelay: '34s' }]));
  assert.deepEqual(minute, { art: 'minutenlimit', warteMs: 34000 });
  assert.equal(kontingentArt(apiFehler(429, 'Resource exhausted')).art, 'kontingent');
});

test('uebersetzeFehler: "during" ist kein Hinweis auf das Video', () => {
  const f = uebersetzeFehler(apiFehler(400, 'An error occurred during request setup'), { url: 'u' });
  assert.equal(f.code, 'ungueltige_anfrage');
});

test('uebersetzeFehler: Meldung passt zur Quelle', () => {
  const f403 = apiFehler(403, 'The caller does not have permission');
  assert.match(uebersetzeFehler(f403, { url: 'u', quelle: 'youtube', keyGueltig: true }).message, /YouTube-Video/);
  assert.match(uebersetzeFehler(f403, { url: 'u', quelle: 'instagram', keyGueltig: true }).message, /Instagram/);
  assert.match(uebersetzeFehler(f403, { url: 'u', quelle: 'lokal', keyGueltig: true }).message, /manage_local_video/);
  assert.equal(uebersetzeFehler(f403, { url: 'u' }).code, 'key_abgelehnt');
});

test('uebersetzeFehler: Key ungueltig, Kontingent, Server, Netz, Timeout', () => {
  assert.equal(uebersetzeFehler(apiFehler(400, 'API key not valid. Please pass a valid API key.')).code, 'key_abgelehnt');
  const t = uebersetzeFehler(apiFehler(429, 'quota', [{ violations: [{ quotaId: 'PerDay', quotaValue: '20' }] }]));
  assert.equal(t.code, 'kontingent');
  assert.doesNotMatch(t.message, /20 Anfragen/);
  assert.equal(uebersetzeFehler(apiFehler(502, 'bad gateway')).code, 'serverfehler');
  const netz = Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } });
  assert.match(uebersetzeFehler(netz, { sekunden: 3 }).message, /ENOTFOUND, Abbruch nach 3 s/);
  assert.equal(uebersetzeFehler(Object.assign(new Error('x'), { name: 'APIConnectionTimeoutError' })).code, 'timeout');
});

test('Tageslimit: Ruecksetzung um Mitternacht Pazifikzeit, meist 9 Uhr deutscher Zeit', () => {
  assert.equal(naechsteRuecksetzung(new Date('2026-12-05T12:00:00Z')).toISOString(), '2026-12-06T08:00:00.000Z');
  assert.equal(naechsteRuecksetzung(new Date('2026-07-01T12:00:00Z')).toISOString(), '2026-07-02T07:00:00.000Z');
  // US-Sommerzeit beginnt drei Wochen vor der deutschen: dann 8 Uhr.
  assert.match(ruecksetzungText(new Date('2026-03-20T12:00:00Z')), /08:00 Uhr deutscher Zeit/);
  assert.match(ruecksetzungText(new Date('2026-12-05T12:00:00Z')), /09:00 Uhr deutscher Zeit/);
});
