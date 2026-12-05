import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { analyseVideo, formatiere, fuerKurzclip, KURZCLIP_MAX_S } from '../src/analyze.js';
import { KETTEN, STANDARD_QUALITAET, klassifiziere, leseAntworttext, vergissAliasse, hebeSperrenAuf, QUALITAETS_EINSTELLUNG } from '../src/gemini.js';
import { ladeInstagramVideo, entferneVerzeichnis } from '../src/ytdlp.js';
import { starteTestserver, okAntwort, fehlerAntwort, KURZE_PAUSEN } from './hilfe/testserver.js';

const [M1, M2] = KETTEN[STANDARD_QUALITAET];
const URL = 'https://youtu.be/jNQXAC9IVRw';
const ordner = await mkdtemp(join(tmpdir(), 'etappe4-test-'));

beforeEach(() => {
  delete process.env.GEMINI_MODEL;
  delete process.env.GEMINI_MODEL_FALLBACKS;
  vergissAliasse();
  hebeSperrenAuf();
});
after(async () => {
  delete process.env.YTDLP_PATH;
  await rm(ordner, { recursive: true, force: true });
});

async function frage(args, { modelle = { [M1]: [okAntwort(M1)] }, dateien } = {}) {
  const server = await starteTestserver({ modelle, dateien });
  try {
    const ergebnis = await analyseVideo(
      { url: URL, ...args },
      { client: server.client, pausen: KURZE_PAUSEN, holeTitel: async () => null },
    );
    return { ergebnis, text: formatiere(ergebnis), bodies: server.interaktionen().map((a) => a.body) };
  } finally {
    await server.schliessen();
  }
}

test('qualitaet steuert thinking_level und max_output_tokens, ohne Angabe gruendlich', async () => {
  const standard = await frage({ prompt: 'x' });
  assert.deepEqual(standard.bodies[0].generation_config, QUALITAETS_EINSTELLUNG.gruendlich);
  assert.equal(standard.bodies[0].generation_config.thinking_level, 'high');
  assert.match(standard.text, /Qualitaet gruendlich/);
  const [S1] = KETTEN.schnell;
  const schnell = await frage({ prompt: 'x', qualitaet: 'schnell' }, { modelle: { [S1]: [okAntwort(S1)] } });
  assert.deepEqual(schnell.bodies[0].generation_config, QUALITAETS_EINSTELLUNG.schnell);
  assert.equal(schnell.bodies[0].generation_config.thinking_level, 'medium');
});

test('ohne fuer_folgefragen wird nichts gespeichert und keine Interaktion genannt', async () => {
  const { bodies, text } = await frage({ prompt: 'x' });
  assert.equal(bodies[0].store, false);
  assert.doesNotMatch(text, /\*\*Interaktion:\*\*/);
});

test('fuer_folgefragen speichert und nennt die Interaktionskennung', async () => {
  const { bodies, text } = await frage({ prompt: 'x', fuer_folgefragen: true });
  assert.equal(bodies[0].store, true);
  assert.match(text, /\*\*Interaktion:\*\* interaktion-1 \(fuer Folgefragen/);
});

test('Folgefrage schickt nur Text mit previous_interaction_id, ohne Video', async () => {
  const { bodies, text } = await frage({ prompt: 'Und die Jacke?', folgefrage_zu: 'v1_abc' });
  assert.equal(bodies[0].previous_interaction_id, 'v1_abc');
  assert.equal(bodies[0].store, true);
  assert.deepEqual(bodies[0].input, [{ type: 'text', text: 'Und die Jacke?' }]);
  assert.match(text, /\*\*Modus:\*\* Folgefrage \(zu v1_abc\)/);
});

test('Folgefrage lehnt Ausschnitt, Modus und fehlenden prompt ab', async () => {
  await assert.rejects(frage({ prompt: 'x', folgefrage_zu: 'v1_abc', start: 10 }), /"start" gilt nur fuer die erste Frage/);
  await assert.rejects(frage({ folgefrage_zu: 'v1_abc' }), /braucht "prompt"/);
  await assert.rejects(frage({ prompt: 'x', folgefrage_zu: 'a b' }), { name: 'FehlerEingabe' });
});

test('unbekannte Interaktion: klare Meldung, kein Modell wird gesperrt', async () => {
  const nichtDa = fehlerAntwort(404, 'Interaction v1_alt not found.');
  await assert.rejects(
    frage({ prompt: 'x', folgefrage_zu: 'v1_alt' }, { modelle: { [M1]: [nichtDa] } }),
    (f) => f.name === 'FehlerEingabe' && /fuer_folgefragen: true/.test(f.message),
  );
  assert.equal(klassifiziere({ status: 404, message: 'Interaction v1_alt not found.' }).art, 'abgelehnt');
});

test('fps geht im statischen Modus an die API, im agentic-Modus wird es abgelehnt', async () => {
  const { bodies, text } = await frage({ prompt: 'x', start: 0, end: 60, fps: 0.25 });
  assert.equal(bodies[0].input[0].processing.fps, 0.25);
  assert.match(text, /0\.25 Bilder\/s/);
  await assert.rejects(frage({ prompt: 'x', fps: 2 }), /"fps" gilt nur im statischen Modus/);
  await assert.rejects(frage({ prompt: 'x', start: 0, end: 60, fps: 30 }), { name: 'FehlerEingabe' });
});

test('Antworttext: Zwischentext vor einem Verarbeitungsschritt gehoert nicht dazu', () => {
  const antwort = {
    steps: [
      { type: 'model_output', content: [{ type: 'text', text: 'Ich sehe mir 0:30 an.' }] },
      { type: 'processing_call' },
      { type: 'processing_result' },
      { type: 'thought', content: [{ type: 'text', text: 'geheim' }] },
      { type: 'model_output', content: [{ type: 'text', text: 'Die Antwort.' }] },
    ],
  };
  assert.equal(leseAntworttext(antwort), 'Die Antwort.');
  assert.equal(leseAntworttext({ ...antwort, output_text: 'Vom SDK.' }), 'Vom SDK.');
});

test('Kurzclip: nur im auto-Modus fuer ganze Videos bis zur Grenze', () => {
  const anfrage = { kurzclipMoeglich: true, processing: 'agentic' };
  assert.equal(fuerKurzclip(anfrage, KURZCLIP_MAX_S).anfrage.processing.type, 'static');
  assert.equal(fuerKurzclip(anfrage, KURZCLIP_MAX_S).anfrage.resolution, 'low');
  assert.equal(fuerKurzclip(anfrage, KURZCLIP_MAX_S + 1).plan, null);
  assert.equal(fuerKurzclip(anfrage, null).plan, null);
  assert.equal(fuerKurzclip({ ...anfrage, kurzclipMoeglich: false }, 10).plan, null);
});

test('Instagram: Kopie aus der letzten Stunde wird ohne Download wiederverwendet, Kurzclip static', async () => {
  process.env.YTDLP_PATH = join(ordner, 'gibt-es-nicht.exe');
  const jetzt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const dateien = [
    {
      name: 'files/ig1',
      displayName: 'instagram-ABC_1-1700000000000',
      state: 'ACTIVE',
      uri: 'https://g/files/ig1',
      mimeType: 'video/mp4',
      createTime: jetzt,
      videoMetadata: { videoDuration: '20s' },
    },
    { name: 'files/ig2', displayName: 'instagram-ABC_1-x-1700000000001', state: 'ACTIVE', uri: 'u', createTime: jetzt },
  ];
  const { bodies, text, ergebnis } = await frage(
    { url: 'https://www.instagram.com/reel/ABC_1/', prompt: 'x' },
    { dateien },
  );
  assert.equal(bodies[0].input[0].uri, 'https://g/files/ig1');
  assert.equal(bodies[0].input[0].processing.type, 'static');
  assert.equal(ergebnis.meta.modus, 'static');
  assert.match(text, /Clip von 20 s/);
  assert.match(text, /wiederverwendet, kein neuer Download/);
});

test('yt-dlp: Dauer wird aus der Ausgabe gelesen', async () => {
  const js = join(ordner, 'yt.mjs');
  await writeFile(
    js,
    "import { writeFileSync } from 'node:fs';\n" +
      "const a = process.argv.slice(2); writeFileSync(a[a.indexOf('-o') + 1], 'x');\n" +
      "console.log('19.5');\n",
  );
  const windows = process.platform === 'win32';
  const pfad = join(ordner, windows ? 'yt.cmd' : 'yt.sh');
  await writeFile(
    pfad,
    windows ? `@echo off\r\n"${process.execPath}" "${js}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`,
  );
  if (!windows) await chmod(pfad, 0o755);
  process.env.YTDLP_PATH = pfad;
  const d = await ladeInstagramVideo('https://www.instagram.com/reel/ABC_1/');
  try {
    assert.equal(d.dauerS, 19.5);
  } finally {
    await entferneVerzeichnis(d.verzeichnis);
  }
});

const OHNE_VIDEO = {
  usage: { total_tokens: 3816, total_tool_use_tokens: 417, tool_use_tokens_by_modality: [{ modality: 'text', tokens: 417 }] },
};
const MIT_VIDEO = {
  usage: { total_tokens: 23973, total_tool_use_tokens: 13632, tool_use_tokens_by_modality: [{ modality: 'video', tokens: 11616 }] },
};

test('agentic ohne Video-Tokens: einmal dasselbe Modell mit Pflicht zum Ansehen und high', async () => {
  const [S1] = KETTEN.schnell;
  const modelle = { [S1]: [okAntwort(S1, 'aus dem Titel', OHNE_VIDEO), okAntwort(S1, 'angesehen', MIT_VIDEO)] };
  const { bodies, text, ergebnis } = await frage({ prompt: 'Worum geht es?', qualitaet: 'schnell' }, { modelle });
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].generation_config.thinking_level, 'medium');
  assert.equal(bodies[1].generation_config.thinking_level, 'high');
  assert.equal(bodies[1].generation_config.max_output_tokens, QUALITAETS_EINSTELLUNG.schnell.max_output_tokens);
  assert.match(bodies[1].input[1].text, /^Worum geht es\?\n\nSieh dir das Video selbst an/);
  assert.match(text, /angesehen/);
  assert.equal(ergebnis.tokens, 23973);
  assert.match(text, /Der erste Versuch \(gemini-3\.6-flash, 3\.816 Tokens\) hat das Video nicht angesehen\. Wiederholt/);
  assert.doesNotMatch(text, /\*\*Warnung:\*\*/);
});

test('agentic, auch der zweite Versuch ohne Video-Tokens: Fehler statt ausgedachter Analyse', async () => {
  const modelle = { [M1]: [okAntwort(M1, 'a', OHNE_VIDEO), okAntwort(M1, 'b', OHNE_VIDEO)] };
  await assert.rejects(frage({ prompt: 'x' }, { modelle }), (f) => {
    assert.equal(f.code, 'video_nicht_angesehen');
    assert.match(f.message, /auch im zweiten Versuch keinen einzigen Video-Token/);
    // Schon gruendlich: nicht zu gruendlich raten, sondern Ausschnitt.
    assert.doesNotMatch(f.message, /qualitaet "gruendlich"/);
    assert.match(f.message, /Ausschnitt mit "start" und "end"/);
    assert.match(f.message, /Versuche: .*kein Video angesehen, zweiter Durchlauf/);
    return true;
  });
  const [S1] = KETTEN.schnell;
  const schnell = { [S1]: [okAntwort(S1, 'a', OHNE_VIDEO), okAntwort(S1, 'b', OHNE_VIDEO)] };
  await assert.rejects(frage({ prompt: 'x', qualitaet: 'schnell' }, { modelle: schnell }), /mit qualitaet "gruendlich" fragen/);
});

test('Lite antwortet nach Ausweichen ohne Video: sofort Fehler, kein zweiter Lite-Versuch', async () => {
  const kette = KETTEN[STANDARD_QUALITAET];
  const lite = kette.at(-1);
  const modelle = Object.fromEntries(kette.slice(0, -1).map((m) => [m, [fehlerAntwort(503, 'overloaded')]]));
  modelle[lite] = [okAntwort(lite, 'ausgedacht', OHNE_VIDEO)];
  const server = await starteTestserver({ modelle });
  try {
    await assert.rejects(
      analyseVideo({ url: URL, prompt: 'x' }, { client: server.client, pausen: { ...KURZE_PAUSEN, runden: [] }, holeTitel: async () => null }),
      (f) => {
        assert.equal(f.code, 'video_nicht_angesehen');
        assert.match(f.message, /In einigen Minuten erneut fragen/);
        assert.match(f.message, new RegExp(`Versuche: ${kette[0]} ueberlastet \\(HTTP 503\\) nach \\d+ s;`));
        return true;
      },
    );
    assert.equal(server.interaktionen().filter((a) => a.body.model === lite).length, 1);
  } finally {
    await server.schliessen();
  }
});

test('Kopf zeigt jeden Versuch samt Pause, ein einzelner Versuch bleibt ohne Zeile', async () => {
  const modelle = { [M1]: [fehlerAntwort(503, 'overloaded')], [M2]: [okAntwort(M2)] };
  const { text } = await frage({ prompt: 'x' }, { modelle });
  assert.match(text, new RegExp(`\\*\\*Versuche:\\*\\* ${M1} ueberlastet \\(HTTP 503\\) nach \\d+ s; ${M2} Antwort nach \\d+ s`));
  hebeSperrenAuf();
  const einfach = await frage({ prompt: 'x' });
  assert.doesNotMatch(einfach.text, /\*\*Versuche:\*\*/);
});

test('Kopf zeigt die Vorbereitung mit Download und Upload', () => {
  const text = formatiere({
    text: 't',
    tokens: 1,
    meta: { url: 'u', modus: 'agentic', hinweise: [], vorbereitung: { download: 9, upload: 6 }, versuche: '' },
  });
  assert.match(text, /\*\*Vorbereitung:\*\* Download 9 s, Upload und Verarbeitung bei Google 6 s/);
});

test('static und Folgefrage werden nicht wiederholt, auch ohne Video-Tokens', async () => {
  const statisch = await frage({ prompt: 'x', start: 0, end: 30 }, { modelle: { [M1]: [okAntwort(M1, 'a', OHNE_VIDEO)] } });
  assert.equal(statisch.bodies.length, 1);
  const folge = await frage({ prompt: 'x', folgefrage_zu: 'v1_abc' }, { modelle: { [M1]: [okAntwort(M1, 'a', OHNE_VIDEO)] } });
  assert.equal(folge.bodies.length, 1);
  assert.doesNotMatch(folge.text, /Warnung/);
});

test('Upload liefert die Dauer aus den Metadaten, weil yt-dlp bei Instagram "NA" meldet', async () => {
  const { ladeHoch } = await import('../src/files.js');
  const fertig = { name: 'files/ig', state: 'ACTIVE', uri: 'https://g/files/ig', mimeType: 'video/mp4', videoMetadata: { videoDuration: '32s' } };
  const client = { files: { upload: async () => fertig, get: async () => fertig } };
  const h = await ladeHoch('egal.mp4', 'video/mp4', 'instagram-X-1', { client });
  assert.equal(h.dauerS, 32);
});
