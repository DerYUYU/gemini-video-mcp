import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { erkenneQuelle } from '../src/quelle.js';
import { bereinigeEingabe } from '../src/hilfen.js';

const WATCH = 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
let ordner;
let datei;

before(async () => {
  ordner = await mkdtemp(join(tmpdir(), 'eingaben-test-'));
  datei = join(ordner, 'probe mit leerzeichen.mp4');
  await writeFile(datei, Buffer.alloc(10, 1));
});
after(async () => {
  await rm(ordner, { recursive: true, force: true });
});

test('umschliessende Zeichen werden entfernt, auch verschachtelt', () => {
  assert.equal(bereinigeEingabe('  "C:\\a.mp4" '), 'C:\\a.mp4');
  assert.equal(bereinigeEingabe("'https://youtu.be/x'"), 'https://youtu.be/x');
  assert.equal(bereinigeEingabe('<https://youtu.be/x>'), 'https://youtu.be/x');
  assert.equal(bereinigeEingabe('`"x"`'), 'x');
  assert.equal(bereinigeEingabe("it's"), "it's");
});

test('fehlendes https wird ergaenzt', () => {
  assert.equal(erkenneQuelle('youtube.com/watch?v=jNQXAC9IVRw').url, WATCH);
  assert.equal(erkenneQuelle('youtu.be/jNQXAC9IVRw').url, WATCH);
  assert.equal(erkenneQuelle('www.instagram.com/reel/ABC_1/').url, 'https://www.instagram.com/reel/ABC_1/');
});

test('Anfuehrungszeichen um URL und Pfad stoeren nicht', () => {
  assert.equal(erkenneQuelle(`'${WATCH}'`).url, WATCH);
  assert.equal(erkenneQuelle(`"${datei}"`).plattform, 'lokal');
  assert.equal(erkenneQuelle(`'${datei}'`).url, datei);
});

test('file://-Adresse wird als lokaler Pfad genommen', () => {
  const q = erkenneQuelle(pathToFileURL(datei).href);
  assert.equal(q.plattform, 'lokal');
  assert.equal(q.url, datei);
});

test('youtube-nocookie.com und instagr.am werden erkannt', () => {
  assert.equal(erkenneQuelle('https://www.youtube-nocookie.com/embed/jNQXAC9IVRw').url, WATCH);
  const ig = erkenneQuelle('https://instagr.am/p/ABC_1/');
  assert.equal(ig.plattform, 'instagram');
  assert.equal(ig.url, 'https://www.instagram.com/p/ABC_1/');
});

test('YouTube-Clip wird mit klarer Meldung abgelehnt', () => {
  assert.throws(
    () => erkenneQuelle('https://www.youtube.com/clip/UgkxAbCdEf'),
    (f) => f.name === 'FehlerUrl' && /Clips/.test(f.message) && /start/.test(f.message),
  );
});

test('Zeitmarke t= wird gemeldet, nicht in die URL uebernommen', () => {
  const q = erkenneQuelle('https://youtu.be/jNQXAC9IVRw?t=90');
  assert.equal(q.url, WATCH);
  assert.equal(q.zeitInUrl, '90');
  assert.equal(erkenneQuelle(WATCH).zeitInUrl, null);
});

test('relative Pfade bekommen eine klare Meldung statt "keine gueltige URL"', () => {
  for (const eingabe of ['video.mp4', '.\\clips\\a.mov', 'Videos/vortrag.mp4', '..\\a.webm']) {
    assert.throws(
      () => erkenneQuelle(eingabe),
      (f) => f.name === 'FehlerDatei' && /relativer Pfad/.test(f.message) && /vollstaendigen Pfad/.test(f.message),
      eingabe,
    );
  }
});
