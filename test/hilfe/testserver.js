/**
 * Lokaler Ersatz fuer die Gemini-API. Kostet kein Kontingent und laesst sich
 * jede Fehlerart erzeugen.
 *
 * Je Modell eine Liste von Antworten: jede Anfrage nimmt die naechste, die
 * letzte bleibt stehen. Eine Antwort ist {status, body}, optional mit
 * `verzoegerungMs`, oder {haengt: true} (antwortet nie).
 */

import http from 'node:http';
import { setTimeout as warte } from 'node:timers/promises';
import { GoogleGenAI } from '@google/genai';

export async function starteTestserver({
  modelle = {},
  modelsList = { status: 200, body: { models: [] } },
  dateien = [],
} = {}) {
  const anfragen = [];
  const geloescht = [];
  const ablage = [...dateien];
  const gleichzeitig = { jetzt: 0, max: 0 };
  const warteschlangen = new Map(Object.entries(modelle).map(([m, liste]) => [m, [...liste]]));

  const server = http.createServer(async (req, res) => {
    let roh = '';
    for await (const teil of req) roh += teil;
    let body = null;
    try {
      body = roh ? JSON.parse(roh) : null;
    } catch {
      body = roh;
    }
    anfragen.push({ methode: req.method, pfad: req.url, body });

    let antwort;
    if (req.method === 'POST' && req.url.startsWith('/v1beta/interactions')) {
      const liste = warteschlangen.get(body?.model);
      antwort = !liste?.length
        ? fehlerAntwort(404, `models/${body?.model} is not found for API version v1beta`)
        : liste.length > 1
        ? liste.shift()
        : liste[0];
    } else if (req.method === 'GET' && req.url.startsWith('/v1beta/models')) {
      antwort = modelsList;
    } else if (req.method === 'GET' && req.url.startsWith('/v1beta/files?')) {
      antwort = { status: 200, body: { files: ablage } };
    } else if (req.method === 'DELETE' && req.url.startsWith('/v1beta/files/')) {
      const name = decodeURIComponent(req.url.slice('/v1beta/'.length).split('?')[0]);
      const stelle = ablage.findIndex((f) => f.name === name);
      if (stelle >= 0) ablage.splice(stelle, 1);
      geloescht.push(name);
      antwort = { status: 200, body: {} };
    } else {
      antwort = fehlerAntwort(404, 'unbekannter Pfad im Testserver');
    }

    if (antwort.haengt) return;
    gleichzeitig.jetzt += 1;
    gleichzeitig.max = Math.max(gleichzeitig.max, gleichzeitig.jetzt);
    if (antwort.verzoegerungMs) await warte(antwort.verzoegerungMs);
    gleichzeitig.jetzt -= 1;
    res.writeHead(antwort.status ?? 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(antwort.body ?? {}));
  });

  await new Promise((fertig) => server.listen(0, '127.0.0.1', fertig));
  const { port } = server.address();
  const client = new GoogleGenAI({ apiKey: 'test-key', httpOptions: { baseUrl: `http://127.0.0.1:${port}` } });

  return {
    client,
    anfragen,
    gleichzeitig,
    geloescht,
    ablage,
    interaktionen: () => anfragen.filter((a) => a.pfad.startsWith('/v1beta/interactions')),
    gefragteModelle: () =>
      anfragen.filter((a) => a.pfad.startsWith('/v1beta/interactions')).map((a) => a.body?.model),
    schliessen: () =>
      new Promise((fertig) => {
        server.closeAllConnections();
        server.close(fertig);
      }),
  };
}

/** Erfolgreiche Antwort im Format des interactions-Endpoints. */
export function okAntwort(model, text = 'Antwort des Modells', extra = {}) {
  return {
    status: 200,
    body: {
      id: 'interaktion-1',
      status: 'completed',
      model,
      steps: [
        { type: 'processing_call' },
        { type: 'processing_result' },
        { type: 'model_output', content: [{ type: 'text', text }] },
      ],
      usage: {
        total_tokens: 1234,
        total_input_tokens: 1000,
        total_thought_tokens: 100,
        total_tool_use_tokens: 84,
        total_output_tokens: 50,
      },
      ...extra,
    },
  };
}

export function fehlerAntwort(status, message, details) {
  const kennung = { 400: 'INVALID_ARGUMENT', 403: 'PERMISSION_DENIED', 404: 'NOT_FOUND', 429: 'RESOURCE_EXHAUSTED' };
  return {
    status,
    body: { error: { code: status, message, status: kennung[status] ?? 'UNAVAILABLE', ...(details && { details }) } },
  };
}

/** 429 mit QuotaFailure wie bei Google. */
export function kontingent429({ quotaId, quotaValue = '20', retryDelay } = {}) {
  const details = [
    { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId, quotaValue }] },
  ];
  if (retryDelay) details.push({ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay });
  return fehlerAntwort(429, `You exceeded your current quota. Quota: ${quotaId}, limit: ${quotaValue}`, details);
}

/** Pausen fuer Tests: alles im Millisekundenbereich. */
export const KURZE_PAUSEN = { runden: [5, 5], netz: 5, minuteMax: 50, zugriff: 5 };
