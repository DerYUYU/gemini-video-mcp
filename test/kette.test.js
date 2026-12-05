import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { frageVideo, modellKette, vergissAliasse, hebeSperrenAuf, KETTEN, STANDARD_QUALITAET } from '../src/gemini.js';
import { starteTestserver, okAntwort, fehlerAntwort, kontingent429, KURZE_PAUSEN } from './hilfe/testserver.js';

const STANDARD = KETTEN[STANDARD_QUALITAET];
const [M1, M2, M3, M4] = STANDARD;

beforeEach(() => {
  delete process.env.GEMINI_MODEL;
  delete process.env.GEMINI_MODEL_FALLBACKS;
  vergissAliasse();
  hebeSperrenAuf();
});

async function frage(server, extra = {}) {
  return frageVideo({
    url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
    prompt: 'Was passiert?',
    processing: 'agentic',
    client: server.client,
    pausen: KURZE_PAUSEN,
    timeoutMs: 5000,
    ...extra,
  });
}

async function mitServer(modelle, ablauf, optionen = {}) {
  const server = await starteTestserver({ modelle, ...optionen });
  try {
    return await ablauf(server);
  } finally {
    await server.schliessen();
  }
}

test('Standardkette schnell und gruendlich nach E1, ohne Angabe gruendlich', () => {
  assert.equal(STANDARD_QUALITAET, 'gruendlich');
  assert.deepEqual(modellKette({ qualitaet: 'schnell' }), [
    'gemini-3.6-flash',
    'gemini-3.8-flash',
    'gemini-4-hydrogen',
    'gemini-3.5-flash-lite',
  ]);
  assert.deepEqual(modellKette({ qualitaet: 'gruendlich' }), [
    'gemini-3.8-flash',
    'gemini-4-hydrogen',
    'gemini-3.6-flash',
    'gemini-3.5-flash-lite',
  ]);
  assert.deepEqual(modellKette(), modellKette({ qualitaet: 'gruendlich' }));
});

test('GEMINI_MODEL gilt nur fuer schnell, bekannte Aliasse fallen weg', () => {
  process.env.GEMINI_MODEL = 'gemini-3.7-flash';
  const schnell = { qualitaet: 'schnell' };
  assert.deepEqual(modellKette(schnell), ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-4-hydrogen', 'gemini-3.5-flash-lite']);
  process.env.GEMINI_MODEL = 'gemini-3.6-flash';
  assert.equal(modellKette({ qualitaet: 'gruendlich' })[0], 'gemini-3.8-flash');
  assert.equal(modellKette()[0], 'gemini-3.8-flash');
  process.env.GEMINI_MODEL = 'gemini-3.7-flash';
  process.env.GEMINI_MODEL_FALLBACKS = 'gemini-3.8-flash, gemini-3.7-flash, gemini-3.6-flash, gemini-3.5-flash';
  assert.deepEqual(modellKette(schnell), ['gemini-3.8-flash', 'gemini-3.6-flash']);
});

test('GEMINI_MODEL_FALLBACKS=none schaltet das Ausweichen ab', () => {
  process.env.GEMINI_MODEL_FALLBACKS = 'none';
  assert.deepEqual(modellKette(), ['gemini-3.8-flash']);
  assert.deepEqual(modellKette({ qualitaet: 'schnell' }), ['gemini-3.6-flash']);
});

test('erstes Modell antwortet: Text, Tokens, keine Ausweichliste, store aus, Regeln mitgeschickt', async () => {
  await mitServer({ [M1]: [okAntwort(M1, 'Hallo Welt')] }, async (server) => {
    const e = await frage(server, { systemAnweisung: 'Regel A' });
    assert.equal(e.text, 'Hallo Welt');
    assert.equal(e.tokens, 1234);
    assert.equal(e.modellAngefragt, M1);
    assert.equal(e.modellGemeldet, M1);
    assert.equal(e.uebersprungen.length, 0);
    assert.equal(e.verarbeitungsschritte, 2);
    const body = server.interaktionen()[0].body;
    assert.equal(body.store, false);
    assert.equal(body.system_instruction, 'Regel A');
    assert.equal(body.input[0].processing, 'agentic');
  });
});

for (const status of [503, 500, 504]) {
  test(`HTTP ${status} gilt als Ueberlastung: naechstes Modell, ohne SDK-Wiederholung`, async () => {
    await mitServer({ [M1]: [fehlerAntwort(status, 'The model is overloaded.')], [M2]: [okAntwort(M2)] }, async (server) => {
      const e = await frage(server);
      assert.equal(e.modellAngefragt, M2);
      assert.deepEqual(server.gefragteModelle(), [M1, M2]);
      assert.equal(e.uebersprungen[0].art, 'ueberlastet');
    });
  });
}

test('404 eines abgeschalteten Modells wird uebersprungen statt als Videofehler gemeldet', async () => {
  await mitServer(
    { [M1]: [fehlerAntwort(404, 'models/gemini-3.6-flash is no longer available to new users.')], [M2]: [okAntwort(M2)] },
    async (server) => {
      const e = await frage(server);
      assert.equal(e.modellAngefragt, M2);
      assert.equal(e.uebersprungen[0].art, 'modell');
    },
  );
});

test('400 mit Modellbezug wird uebersprungen, 400 zum Video bricht ab', async () => {
  await mitServer(
    { [M1]: [fehlerAntwort(400, 'Model gemini-3.6-flash does not support this request.')], [M2]: [okAntwort(M2)] },
    async (server) => {
      assert.equal((await frage(server)).modellAngefragt, M2);
    },
  );
  hebeSperrenAuf();
  await mitServer({ [M1]: [fehlerAntwort(400, 'The video URI could not be fetched.')], [M2]: [okAntwort(M2)] }, async (server) => {
    await assert.rejects(frage(server), { code: 'video_nicht_abrufbar' });
    assert.deepEqual(server.gefragteModelle(), [M1]);
  });
});

test('429 Tageslimit und Grenze 0 werden uebersprungen, nicht wiederholt', async () => {
  await mitServer(
    {
      [M1]: [kontingent429({ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' })],
      [M2]: [kontingent429({ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaValue: '0' })],
      [M3]: [okAntwort(M3)],
    },
    async (server) => {
      const e = await frage(server);
      assert.equal(e.modellAngefragt, M3);
      assert.deepEqual(server.gefragteModelle(), [M1, M2, M3]);
      assert.deepEqual(e.uebersprungen.map((u) => u.art), ['tageslimit', 'grenze0']);
      assert.match(e.uebersprungen[0].text, /Pazifikzeit/);
    },
  );
});

test('429 Minutenlimit: warten und dasselbe Modell erneut fragen', async () => {
  await mitServer(
    {
      [M1]: [
        kontingent429({ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier', retryDelay: '0.01s' }),
        okAntwort(M1),
      ],
    },
    async (server) => {
      const e = await frage(server);
      assert.equal(e.modellAngefragt, M1);
      assert.deepEqual(server.gefragteModelle(), [M1, M1]);
    },
  );
});

test('403 bei gueltigem Key: einmal wiederholen, dann ausweichen', async () => {
  await mitServer(
    { [M1]: [fehlerAntwort(403, 'The caller does not have permission')], [M2]: [okAntwort(M2)] },
    async (server) => {
      const e = await frage(server);
      assert.equal(e.modellAngefragt, M2);
      assert.deepEqual(server.gefragteModelle(), [M1, M1, M2]);
    },
  );
});

test('403 bei jedem Modell mit gueltigem Key: Meldung zum Video, je Quelle', async () => {
  const alle = Object.fromEntries(STANDARD.map((m) => [m, [fehlerAntwort(403, 'The caller does not have permission')]]));
  await mitServer(alle, async (server) => {
    await assert.rejects(frage(server), (f) => f.code === 'video_nicht_abrufbar' && /YouTube-Video/.test(f.message));
  });
  await mitServer(alle, async (server) => {
    await assert.rejects(frage(server, { quelle: 'lokal', url: 'C:\\v.mp4' }), (f) => /manage_local_video/.test(f.message));
  });
});

test('403 bei ungueltigem Key: sofort Schluesselfehler, kein Ausweichen', async () => {
  await mitServer(
    { [M1]: [fehlerAntwort(403, 'The caller does not have permission')], [M2]: [okAntwort(M2)] },
    async (server) => {
      await assert.rejects(frage(server), { code: 'key_abgelehnt' });
      assert.deepEqual(server.gefragteModelle(), [M1]);
    },
    { modelsList: fehlerAntwort(400, 'API key not valid. Please pass a valid API key.') },
  );
});

test('gemeldetes Modell weicht ab: Alias merken und in der naechsten Runde ueberspringen', async () => {
  process.env.GEMINI_MODEL_FALLBACKS = 'modell-ziel,modell-alias,modell-drei';
  await mitServer({ 'modell-alias': [okAntwort('modell-ziel')] }, async (server) => {
    const e = await frage(server, { modell: 'modell-alias' });
    assert.equal(e.modellAngefragt, 'modell-alias');
    assert.equal(e.modellGemeldet, 'modell-ziel');
  });
  await mitServer(
    { 'modell-ziel': [fehlerAntwort(503, 'overloaded')], 'modell-alias': [okAntwort('modell-ziel')], 'modell-drei': [okAntwort('modell-drei')] },
    async (server) => {
      const e = await frage(server, { modell: 'modell-ziel' });
      assert.equal(e.modellAngefragt, 'modell-drei');
      assert.deepEqual(server.gefragteModelle(), ['modell-ziel', 'modell-drei']);
      assert.equal(e.uebersprungen.find((u) => u.modell === 'modell-alias').art, 'alias');
    },
  );
});

test('leere Antwort: einmal das naechste Modell, beim zweiten Mal Fehler', async () => {
  const leer = (m) => okAntwort(m, '', { steps: [{ type: 'model_output', content: [] }] });
  await mitServer({ [M1]: [leer(M1)], [M2]: [okAntwort(M2)] }, async (server) => {
    assert.equal((await frage(server)).modellAngefragt, M2);
  });
  await mitServer({ [M1]: [leer(M1)], [M2]: [leer(M2)], [M3]: [okAntwort(M3)] }, async (server) => {
    await assert.rejects(frage(server), { code: 'leere_antwort' });
    assert.deepEqual(server.gefragteModelle(), [M1, M2]);
  });
});

test('Status ungleich completed wird durchgereicht', async () => {
  await mitServer({ [M1]: [okAntwort(M1, 'halb', { status: 'incomplete' })] }, async (server) => {
    assert.equal((await frage(server)).status, 'incomplete');
  });
});

test('alle ueberlastet: drei Runden, dann Meldung mit allen Modellen', async () => {
  const alle = Object.fromEntries(STANDARD.map((m) => [m, [fehlerAntwort(503, 'overloaded')]]));
  await mitServer(alle, async (server) => {
    await assert.rejects(frage(server), (f) => f.code === 'kette_erschoepft' && /3 Runden/.test(f.message) && f.message.includes(M4));
    assert.equal(server.gefragteModelle().length, 12);
  });
});

test('Zeitueberschreitung wird als timeout gemeldet', async () => {
  await mitServer({ [M1]: [{ haengt: true }] }, async (server) => {
    await assert.rejects(frage(server, { timeoutMs: 200 }), { code: 'timeout' });
  });
});

test('Abbruch durch den Client stoppt die laufende Anfrage sofort', async () => {
  await mitServer({ [M1]: [{ haengt: true }] }, async (server) => {
    const steuerung = new AbortController();
    setTimeout(() => steuerung.abort(), 50);
    const beginn = Date.now();
    await assert.rejects(frage(server, { signal: steuerung.signal }), { code: 'abgebrochen' });
    assert.ok(Date.now() - beginn < 2000);
  });
});

test('nach Zeitueberschreitung einmal das schnellste Modell', async () => {
  await mitServer({ 'gemini-3.8-flash': [{ haengt: true }], 'gemini-3.6-flash': [okAntwort('gemini-3.6-flash')] }, async (server) => {
    const e = await frage(server, { qualitaet: 'gruendlich', timeoutMs: 200 });
    assert.equal(e.modellAngefragt, 'gemini-3.6-flash');
    assert.deepEqual(server.gefragteModelle(), ['gemini-3.8-flash', 'gemini-3.6-flash']);
    assert.equal(e.uebersprungen[0].art, 'timeout');
  });
});

test('Gesamtfrist: ohne genug Restzeit kein Versuch, klare Meldung', async () => {
  await mitServer({ [M1]: [okAntwort(M1)] }, async (server) => {
    await assert.rejects(frage(server, { gesamtMs: 5000 }), (f) => f.code === 'timeout' && /Gesamtfrist/.test(f.message));
    assert.equal(server.gefragteModelle().length, 0);
  });
});

test('hoechstens zwei Gemini-Anfragen gleichzeitig, der Rest wartet mit Meldung', async () => {
  await mitServer({ [M1]: [{ ...okAntwort(M1), verzoegerungMs: 150 }] }, async (server) => {
    const meldungen = [];
    const alle = await Promise.all([1, 2, 3, 4].map(() => frage(server, { melde: (t) => meldungen.push(t) })));
    assert.equal(alle.length, 4);
    assert.equal(server.gleichzeitig.max, 2);
    assert.ok(meldungen.some((m) => /freien Platz/.test(m)));
  });
});

test('Sperrliste: ein ueberlastetes Modell wird im naechsten Aufruf uebersprungen', async () => {
  await mitServer({ [M1]: [fehlerAntwort(503, 'overloaded'), okAntwort(M1)], [M2]: [okAntwort(M2)] }, async (server) => {
    await frage(server);
    const zweiter = await frage(server);
    assert.equal(zweiter.modellAngefragt, M2);
    assert.deepEqual(server.gefragteModelle(), [M1, M2, M2]);
    assert.match(zweiter.uebersprungen[0].text, /gesperrt bis \d\d:\d\d Uhr/);
  });
});

test('Sperrliste: sind alle nur ueberlastet gesperrt, wird trotzdem gefragt', async () => {
  process.env.GEMINI_MODEL_FALLBACKS = 'none';
  const ueberlastet = fehlerAntwort(503, 'overloaded');
  await mitServer({ [M1]: [ueberlastet, ueberlastet, ueberlastet, okAntwort(M1)] }, async (server) => {
    await assert.rejects(frage(server), { code: 'kette_erschoepft' });
    assert.equal((await frage(server)).modellAngefragt, M1);
  });
});

test('Kettenereignisse gehen an melde', async () => {
  await mitServer({ [M1]: [fehlerAntwort(503, 'overloaded')], [M2]: [okAntwort(M2)] }, async (server) => {
    const meldungen = [];
    await frage(server, { melde: (t) => meldungen.push(t) });
    assert.deepEqual(meldungen, [`Frage ${M1}.`, `${M1}: ueberlastet (HTTP 503).`, `Frage ${M2}.`]);
  });
});
