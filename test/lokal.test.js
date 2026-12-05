import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { pruefeLokaleDatei, stelleBereit } from '../src/lokal.js';
import { warteAufAktiv } from '../src/files.js';
import { starteTestserver } from './hilfe/testserver.js';

let ordner;
before(async () => {
  ordner = await mkdtemp(join(tmpdir(), 'lokal-test-'));
});
after(async () => {
  await rm(ordner, { recursive: true, force: true });
});

const inStunden = (h) => new Date(Date.now() + h * 3600 * 1000).toISOString();

test('vorhandene Kopie wird wiederverwendet, nur andere Versionen werden geloescht', async () => {
  const pfad = join(ordner, 'probe.mp4');
  await writeFile(pfad, Buffer.alloc(1000, 1));
  const { id, datei } = pruefeLokaleDatei(pfad);
  const andereVersion = `${id.slice(0, id.lastIndexOf('-') + 1)}000000000000`;
  const basis = { mimeType: 'video/mp4', sizeBytes: '1000' };

  const server = await starteTestserver({
    dateien: [
      { ...basis, name: 'files/aktuell', displayName: id, state: 'ACTIVE', uri: 'https://g/files/aktuell', expirationTime: inStunden(40) },
      { ...basis, name: 'files/zweite', displayName: id, state: 'PROCESSING', expirationTime: inStunden(47) },
      { ...basis, name: 'files/alt', displayName: andereVersion, state: 'ACTIVE', expirationTime: inStunden(20) },
      { ...basis, name: 'files/fremd', displayName: 'lokal-0000000000000000-000000000000', state: 'ACTIVE', expirationTime: inStunden(20) },
    ],
  });
  try {
    const bereit = await stelleBereit(datei, () => {}, { client: server.client });
    assert.equal(bereit.wiederverwendet, true);
    assert.equal(bereit.uri, 'https://g/files/aktuell');
    assert.deepEqual(server.geloescht, ['files/alt']);
  } finally {
    await server.schliessen();
  }
});

/** Client-Attrappe nur fuer files.get und files.delete. */
function attrappe(antworten) {
  const geloescht = [];
  let n = 0;
  return {
    geloescht,
    abfragen: () => n,
    files: {
      get: async () => {
        const a = antworten[Math.min(n, antworten.length - 1)];
        n += 1;
        if (a instanceof Error) throw a;
        return a;
      },
      delete: async ({ name }) => {
        geloescht.push(name);
      },
    },
  };
}

test('Zustandsabfrage: einzelne Fehler werden wiederholt', async () => {
  const client = attrappe([new Error('netz'), new Error('netz'), { name: 'files/f', state: 'ACTIVE', uri: 'u' }]);
  const fertig = await warteAufAktiv(client, { name: 'files/f', state: 'PROCESSING' }, 5000, { abstandMs: 1 });
  assert.equal(fertig.state, 'ACTIVE');
  assert.equal(client.abfragen(), 3);
});

test('Zustandsabfrage: drei Fehler in Folge brechen ab', async () => {
  const client = attrappe([new Error('netz')]);
  await assert.rejects(
    warteAufAktiv(client, { name: 'files/f', state: 'PROCESSING' }, 5000, { abstandMs: 1 }),
    { code: 'zustand_unbekannt' },
  );
  assert.equal(client.abfragen(), 3);
});

test('beim Warten auf einen fremden Upload wird nie geloescht', async () => {
  const client = attrappe([{ name: 'files/f', state: 'FAILED' }]);
  await assert.rejects(
    warteAufAktiv(client, { name: 'files/f', state: 'PROCESSING' }, 5000, { abstandMs: 1, loeschenBeiFehler: false }),
    { code: 'verarbeitung_fehlgeschlagen' },
  );
  assert.deepEqual(client.geloescht, []);
});
