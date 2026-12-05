#!/usr/bin/env node
/**
 * Wiederholbare Messungen: startet den Server ueber stdio, so wie ein
 * MCP-Client es tut, und ruft analyze_video fuer jeden Fall einer Liste auf.
 * Ergebnis je Fall: Modell, Status, Tokens nach Art, Dauer und Antworttext,
 * als JSON-Zeile in der Ausgabedatei und als Kurzzeile auf stdout.
 *
 * Aufruf:  node scripts/messen.mjs <faelle.json> [ausgabe.jsonl]
 *
 * faelle.json ist eine Liste von Faellen:
 *   [{ "name": "zoo-agentic-36", "modell": "gemini-3.6-flash",
 *      "args": { "url": "https://youtu.be/jNQXAC9IVRw", "prompt": "..." } }]
 *
 * "modell" erzwingt genau dieses Modell ohne Ausweichen (GEMINI_MODEL und
 * GEMINI_MODEL_FALLBACKS=none fuer den Serverprozess). Weil GEMINI_MODEL nur
 * fuer die Kette "schnell" gilt, braucht ein beliebiges Modell
 * "args.qualitaet": "schnell"; sonst nur das erste Modell der Qualitaet
 * (ohne Angabe "gruendlich"). Ohne "modell" gilt die Kette der gewaehlten
 * qualitaet. Den API-Key liest der Server selbst aus
 * seiner Konfiguration, dieses Skript sieht ihn nicht. Jeder Fall ist ein
 * echter Gemini-Aufruf und zaehlt gegen das Tageskontingent.
 */

import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { KETTEN, STANDARD_QUALITAET } from '../src/gemini.js';

const WURZEL = join(dirname(fileURLToPath(import.meta.url)), '..');
const [faelleDatei, ausgabe = 'messungen.jsonl'] = process.argv.slice(2);
if (!faelleDatei) {
  process.stderr.write('Aufruf: node scripts/messen.mjs <faelle.json> [ausgabe.jsonl]\n');
  process.exit(2);
}

const faelle = JSON.parse(readFileSync(resolve(faelleDatei), 'utf8'));

for (const fall of faelle) {
  // GEMINI_MODEL setzt nur das erste Modell der Kette "schnell". Bei jeder
  // anderen Qualitaet waere ein abweichendes "modell" still wirkungslos.
  const qualitaet = fall.args?.qualitaet ?? STANDARD_QUALITAET;
  if (fall.modell && qualitaet !== 'schnell' && fall.modell !== KETTEN[qualitaet]?.[0]) {
    process.stderr.write(
      `${fall.name}: "modell" ${fall.modell} geht nur mit qualitaet "schnell" oder als erstes Modell ` +
        `von "${qualitaet}" (${KETTEN[qualitaet]?.[0]}). Fall uebersprungen.\n`,
    );
    continue;
  }
  const env = { ...process.env };
  // Leere Werte ueberschreiben, was der Server sonst aus seiner Konfiguration laedt.
  env.GEMINI_MODEL = fall.modell ?? '';
  env.GEMINI_MODEL_FALLBACKS = fall.modell ? 'none' : (process.env.GEMINI_MODEL_FALLBACKS ?? '');

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(WURZEL, 'src', 'index.js')],
    env,
    stderr: 'ignore',
  });
  const client = new Client({ name: 'messen', version: '1' });
  await client.connect(transport);

  const beginn = Date.now();
  let r;
  try {
    r = await client.callTool({ name: 'analyze_video', arguments: fall.args }, undefined, { timeout: 20 * 60 * 1000 });
  } catch (fehler) {
    r = { isError: true, content: [{ type: 'text', text: String(fehler?.message ?? fehler) }] };
  } finally {
    await client.close();
  }

  const meta = r._meta ?? {};
  const u = meta.usage ?? {};
  const zeile = {
    zeit: new Date().toISOString(),
    name: fall.name,
    args: fall.args,
    modell: fall.modell ?? null,
    modellAngefragt: meta.modellAngefragt ?? null,
    modellGemeldet: meta.modellGemeldet ?? null,
    modus: meta.modus ?? null,
    status: meta.status ?? null,
    fehler: Boolean(r.isError),
    tokens: {
      gesamt: u.total_tokens ?? null,
      eingabe: u.total_input_tokens ?? null,
      denken: u.total_thought_tokens ?? null,
      werkzeug: u.total_tool_use_tokens ?? null,
      ausgabe: u.total_output_tokens ?? null,
      eingabeNachArt: u.input_tokens_by_modality ?? null,
      werkzeugNachArt: u.tool_use_tokens_by_modality ?? null,
    },
    sekundenGemini: meta.sekundenGemini ?? null,
    sekundenGesamt: Math.round((Date.now() - beginn) / 1000),
    interaktionId: meta.interaktionId ?? null,
    text: r.content?.map((c) => c.text).join('\n') ?? '',
  };
  appendFileSync(resolve(ausgabe), `${JSON.stringify(zeile)}\n`);
  console.log(
    `${fall.name}: ${zeile.fehler ? 'FEHLER' : zeile.status} ${zeile.modellAngefragt ?? '-'} ` +
      `${zeile.tokens.gesamt ?? '-'} Tokens, ${zeile.sekundenGesamt} s`,
  );
}
