import { test } from 'node:test';
import assert from 'node:assert/strict';

import { erkenneQuelle } from '../src/quelle.js';

test('YouTube: Formen werden auf die watch-URL normalisiert', () => {
  for (const eingabe of [
    'https://www.youtube.com/watch?v=jNQXAC9IVRw',
    'https://youtu.be/jNQXAC9IVRw',
    'https://m.youtube.com/watch?v=jNQXAC9IVRw&t=10',
    'https://www.youtube.com/shorts/jNQXAC9IVRw',
    'https://www.youtube.com/live/jNQXAC9IVRw',
  ]) {
    const q = erkenneQuelle(eingabe);
    assert.equal(q.plattform, 'youtube', eingabe);
    assert.equal(q.url, 'https://www.youtube.com/watch?v=jNQXAC9IVRw');
  }
});

test('Instagram: Reel, Beitrag, Benutzerpfad, Tracking faellt weg', () => {
  assert.equal(erkenneQuelle('https://www.instagram.com/reel/ABC123/?igsh=xyz').url, 'https://www.instagram.com/reel/ABC123/');
  assert.equal(erkenneQuelle('https://instagram.com/p/ABC123').url, 'https://www.instagram.com/p/ABC123/');
  assert.equal(erkenneQuelle('https://www.instagram.com/name.x/reel/ABC123/').url, 'https://www.instagram.com/reel/ABC123/');
});

test('abgelehnt: andere Hosts, Profilseiten, kaputte Eingaben', () => {
  assert.throws(() => erkenneQuelle('https://www.tiktok.com/@x/video/1'), { name: 'FehlerUrl' });
  assert.throws(() => erkenneQuelle('https://www.instagram.com/name/'), { name: 'FehlerUrl' });
  assert.throws(() => erkenneQuelle(''), { name: 'FehlerUrl' });
  assert.throws(() => erkenneQuelle('ftp://youtube.com/watch?v=jNQXAC9IVRw'), { name: 'FehlerUrl' });
});

test('lokaler Pfad wird erkannt, fehlende Datei klar gemeldet', () => {
  assert.throws(() => erkenneQuelle('C:\\gibt\\es\\nicht.mp4'), (f) => f.name === 'FehlerDatei' && /existiert nicht/.test(f.message));
});
