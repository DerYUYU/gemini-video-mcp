import { test } from 'node:test';
import assert from 'node:assert/strict';

import { erkenneQuelle, loeseInstagramShareAuf } from '../src/quelle.js';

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

test('Instagram-Share-Links: jede Form wird erkannt, nicht als Beitragskennung missdeutet', () => {
  for (const [eingabe, url] of [
    ['https://www.instagram.com/share/AbC123', 'https://www.instagram.com/share/AbC123/'],
    ['https://www.instagram.com/share/reel/AbC123/?igsh=x', 'https://www.instagram.com/share/reel/AbC123/'],
    ['https://www.instagram.com/share/p/AbC123', 'https://www.instagram.com/share/p/AbC123/'],
  ]) {
    const q = erkenneQuelle(eingabe);
    assert.equal(q.art, 'share', eingabe);
    assert.equal(q.url, url);
  }
});

test('Share-Link wird ueber die Weiterleitung aufgeloest, je Form', async () => {
  const umleitung = (ziel) => async () => new Response(null, { status: 302, headers: { location: ziel } });
  for (const share of ['https://www.instagram.com/share/X1/', 'https://www.instagram.com/share/reel/X1/', 'https://www.instagram.com/share/p/X1/']) {
    assert.equal(
      await loeseInstagramShareAuf(share, { fetchFn: umleitung('https://www.instagram.com/reel/ECHT_1/?igsh=abc') }),
      'https://www.instagram.com/reel/ECHT_1/',
    );
  }
  assert.equal(
    await loeseInstagramShareAuf('https://www.instagram.com/share/p/X1/', { fetchFn: umleitung('/p/ECHT_2/') }),
    'https://www.instagram.com/p/ECHT_2/',
  );
});

test('Share-Link bleibt unveraendert bei Login-Seite, fremdem Host oder Netzfehler', async () => {
  const share = 'https://www.instagram.com/share/reel/X1/';
  const umleitung = (ziel) => async () => new Response(null, { status: 302, headers: { location: ziel } });
  assert.equal(await loeseInstagramShareAuf(share, { fetchFn: umleitung('https://www.instagram.com/accounts/login/') }), share);
  assert.equal(await loeseInstagramShareAuf(share, { fetchFn: umleitung('https://evil.example/reel/ECHT/') }), share);
  assert.equal(await loeseInstagramShareAuf(share, { fetchFn: async () => new Response('ok', { status: 200 }) }), share);
  assert.equal(await loeseInstagramShareAuf(share, { fetchFn: async () => { throw new Error('offline'); } }), share);
});
