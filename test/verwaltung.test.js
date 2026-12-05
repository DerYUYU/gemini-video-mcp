import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { listeKopien, loescheAlleKopien } from '../src/files.js';
import { loescheLokal, zustandLokal } from '../src/lokal.js';
import { diagnose, formatiereDiagnose } from '../src/diagnose.js';
import { KETTEN, hebeSperrenAuf, vergissAliasse } from '../src/gemini.js';
import { starteTestserver, fehlerAntwort } from './hilfe/testserver.js';

const inStunden = (h) => new Date(Date.now() + h * 3600 * 1000).toISOString();

const DATEIEN = [
  { name: 'files/l1', displayName: 'lokal-aaaa-bbbb', sizeBytes: '2500000', state: 'ACTIVE', expirationTime: inStunden(30) },
  { name: 'files/i1', displayName: 'instagram-123', sizeBytes: '800000', state: 'PROCESSING', expirationTime: inStunden(10) },
  { name: 'files/x1', displayName: 'von-anderem-programm', sizeBytes: '1', state: 'ACTIVE', expirationTime: inStunden(5) },
];

beforeEach(() => {
  delete process.env.GEMINI_MODEL;
  delete process.env.GEMINI_MODEL_FALLBACKS;
  hebeSperrenAuf();
  vergissAliasse();
});

test('list zeigt nur Kopien dieses Servers, nach Ablauf sortiert, fremde nur gezaehlt', async () => {
  const server = await starteTestserver({ dateien: DATEIEN });
  try {
    const { kopien, andere } = await listeKopien({ client: server.client });
    assert.deepEqual(kopien.map((k) => [k.name, k.art, k.groesse, k.zustand]), [
      ['files/i1', 'instagram', 800000, 'PROCESSING'],
      ['files/l1', 'lokal', 2500000, 'ACTIVE'],
    ]);
    assert.equal(andere, 1);
  } finally {
    await server.schliessen();
  }
});

test('delete_all loescht nur Kopien dieses Servers', async () => {
  const server = await starteTestserver({ dateien: DATEIEN });
  try {
    assert.deepEqual(await loescheAlleKopien({ client: server.client }), { geloescht: 2, fehlgeschlagen: 0 });
    assert.deepEqual(server.geloescht.sort(), ['files/i1', 'files/l1']);
    assert.deepEqual(server.ablage.map((f) => f.name), ['files/x1']);
  } finally {
    await server.schliessen();
  }
});

test('status und delete lehnen relative Pfade ab, bevor Google gefragt wird', async () => {
  const server = await starteTestserver({ dateien: DATEIEN });
  try {
    await assert.rejects(zustandLokal('video.mp4', { client: server.client }), { name: 'FehlerDatei' });
    await assert.rejects(loescheLokal('.\\video.mp4', { client: server.client }), { name: 'FehlerDatei' });
    assert.equal(server.anfragen.length, 0);
  } finally {
    await server.schliessen();
  }
});

test('diagnose: Ketten gegen models.list, Key gueltig, kein Key-Wert im Text', async () => {
  const vorhanden = KETTEN.schnell.filter((m) => m !== KETTEN.schnell[2]);
  const server = await starteTestserver({
    modelsList: { status: 200, body: { models: vorhanden.map((m) => ({ name: `models/${m}` })) } },
  });
  try {
    const d = await diagnose({ client: server.client, serverVersion: '0.2.0+abc1234' });
    assert.equal(d.key.gueltig, true);
    assert.equal(d.ketten.schnell[0].modell, KETTEN.schnell[0]);
    assert.equal(d.ketten.schnell[2].verfuegbar, false);
    const text = formatiereDiagnose(d);
    assert.match(text, /gueltig ja/);
    assert.match(text, new RegExp(`${KETTEN.schnell[2]} \\[nicht in models.list\\]`));
    assert.match(text, /0\.2\.0\+abc1234/);
    assert.doesNotMatch(text, /test-key/);
    assert.equal(server.interaktionen().length, 0, 'Diagnose darf keine Analyse ausloesen');
  } finally {
    await server.schliessen();
  }
});

test('diagnose: abgelehnter Key heisst gueltig nein', async () => {
  const server = await starteTestserver({ modelsList: fehlerAntwort(400, 'API key not valid. Please pass a valid API key.') });
  try {
    const d = await diagnose({ client: server.client });
    assert.equal(d.key.gueltig, false);
    assert.match(formatiereDiagnose(d), /gueltig nein/);
  } finally {
    await server.schliessen();
  }
});
