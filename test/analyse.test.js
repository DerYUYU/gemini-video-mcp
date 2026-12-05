import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { analyseVideo, formatiere, INHALTSZEILE } from '../src/analyze.js';
import { KETTEN, STANDARD_QUALITAET, vergissAliasse, hebeSperrenAuf } from '../src/gemini.js';
import { SYSTEM_ANWEISUNG } from '../src/prompt.js';
import { starteTestserver, okAntwort, fehlerAntwort, KURZE_PAUSEN } from './hilfe/testserver.js';

const STANDARD = KETTEN[STANDARD_QUALITAET];
const [M1, M2, , LITE] = STANDARD;
const URL = 'https://youtu.be/jNQXAC9IVRw';

beforeEach(() => {
  delete process.env.GEMINI_MODEL;
  delete process.env.GEMINI_MODEL_FALLBACKS;
  vergissAliasse();
  hebeSperrenAuf();
});

async function analysiere(modelle, args = {}) {
  const server = await starteTestserver({ modelle });
  try {
    const ergebnis = await analyseVideo(
      { url: URL, ...args },
      { client: server.client, pausen: KURZE_PAUSEN, holeTitel: async () => 'Me at the zoo' },
    );
    return { ergebnis, text: formatiere(ergebnis), server };
  } finally {
    await server.schliessen();
  }
}

test('Kopf: Titel, Modell, aufgeschluesselte Tokens, Dauer, feste Inhaltszeile', async () => {
  const { text, server } = await analysiere({ [M1]: [okAntwort(M1, 'Ein Mann vor Elefanten.')] });
  assert.match(text, /\*\*Titel:\*\* Me at the zoo/);
  assert.match(text, new RegExp(`\\*\\*Modell:\\*\\* ${M1}, Qualitaet gruendlich`));
  assert.match(text, /1\.234 Tokens \(Eingabe 1\.000, Denken 100, Werkzeug 84, Ausgabe 50\)/);
  assert.match(text, /\*\*Dauer:\*\* \d+ s/);
  assert.ok(text.indexOf(INHALTSZEILE) < text.indexOf('Ein Mann vor Elefanten.'));
  assert.doesNotMatch(text, /Warnung/);
  assert.equal(server.interaktionen()[0].body.system_instruction, SYSTEM_ANWEISUNG);
});

test('gruendlich beginnt mit 3.8-flash', async () => {
  const { ergebnis, server } = await analysiere({ 'gemini-3.8-flash': [okAntwort('gemini-3.8-flash')] }, { qualitaet: 'gruendlich' });
  assert.equal(server.gefragteModelle()[0], 'gemini-3.8-flash');
  assert.equal(ergebnis.meta.qualitaet, 'gruendlich');
});

test('angefragtes und gemeldetes Modell stehen getrennt im Kopf', async () => {
  const { text } = await analysiere({ [M1]: [okAntwort(`${M1}-preview-12`)] });
  assert.match(text, new RegExp(`${M1} angefragt, von der API gemeldet: ${M1}-preview-12`));
});

test('Ausweichen nennt das angefragte Modell und den Grund', async () => {
  const { text } = await analysiere({ [M1]: [fehlerAntwort(503, 'overloaded')], [M2]: [okAntwort(M2)] });
  assert.match(text, new RegExp(`Automatisch auf ${M2} ausgewichen. Davor nicht verfuegbar: ${M1} \\(ueberlastet \\(HTTP 503\\)\\)`));
});

test('Warnung oben, wenn das Lite-Modell antwortet', async () => {
  const modelle = Object.fromEntries(STANDARD.slice(0, 3).map((m) => [m, [fehlerAntwort(404, `models/${m} not found`)]]));
  modelle[LITE] = [okAntwort(LITE)];
  const { text } = await analysiere(modelle);
  assert.ok(text.startsWith('> **Warnung:** Geantwortet hat das kleine Modell'));
});

test('Warnung, wenn agentic ohne Verarbeitungsschritt und ohne Werkzeug-Tokens antwortet', async () => {
  const ohne = okAntwort(M1, 'ausgedacht', {
    steps: [{ type: 'model_output', content: [{ type: 'text', text: 'ausgedacht' }] }],
    usage: { total_tokens: 50 },
  });
  const { text } = await analysiere({ [M1]: [ohne] });
  assert.match(text, /vermutlich gar nicht angesehen/);
});

test('Status incomplete erscheint als Hinweis', async () => {
  const { text } = await analysiere({ [M1]: [okAntwort(M1, 'halb', { status: 'incomplete' })] });
  assert.match(text, /unvollstaendig \(Status "incomplete"\)/);
});

test('enger Ausschnitt geht static mit Offsets an die API', async () => {
  const { server } = await analysiere({ [M1]: [okAntwort(M1)] }, { start: '0:05', end: '0:15' });
  const video = server.interaktionen()[0].body.input[0];
  assert.deepEqual(video.processing, { type: 'static', start_offset: '5s', end_offset: '15s' });
  assert.equal(video.resolution, 'low');
});

test('Moduszeile nennt die Begruendung, t= in der URL wird als Hinweis gemeldet', async () => {
  const { text } = await analysiere({ [M1]: [okAntwort(M1, 'Antwort')] }, { url: 'https://youtu.be/jNQXAC9IVRw?t=1m30s' });
  assert.match(text, /\*\*Modus:\*\* agentic \(auto, ganzes Video/);
  assert.match(text, /Zeitmarke t=1m30s/);
  assert.match(text, /start: "1:30"/);
});

test('Systemanweisung verlangt die Sprache der Frage und geht bei jeder Frage mit', async () => {
  assert.match(SYSTEM_ANWEISUNG, /Antworte in der Sprache der Frage/);
  const server = await starteTestserver({ modelle: { [M1]: [okAntwort(M1)] } });
  try {
    await analyseVideo({ url: URL, prompt: 'x', start: 0, end: 30 }, { client: server.client, holeTitel: async () => null });
    assert.match(server.interaktionen()[0].body.system_instruction, /Sprache der Frage/);
  } finally {
    await server.schliessen();
  }
});
