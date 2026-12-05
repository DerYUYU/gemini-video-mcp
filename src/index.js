#!/usr/bin/env node
/**
 * MCP-Server zur Analyse oeffentlicher Videos von YouTube und Instagram sowie
 * eigener Videodateien per lokalem Pfad mit der Google Gemini API.
 * Transport: stdio.
 *
 * WICHTIG: stdout gehoert dem MCP-Protokoll. Jede Diagnoseausgabe muss nach
 * stderr, sonst zerschiesst sie den JSON-RPC-Stream.
 */

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { analyseVideo, formatiere, MODI, DETAILSTUFEN, FPS_MAX, FehlerEingabe } from './analyze.js';
import { QUALITAETEN } from './gemini.js';
import { pruefeLokaleDatei, stelleBereit, loescheLokal, zustandLokal } from './lokal.js';
import { loescheAlteKopien, listeKopien, loescheAlleKopien } from './files.js';
import { raeumeTempAuf } from './ytdlp.js';
import { diagnose, formatiereDiagnose } from './diagnose.js';

const HIER = dirname(fileURLToPath(import.meta.url));
const WURZEL = join(HIER, '..');

ladeEnv();

const paket = JSON.parse(readFileSync(join(WURZEL, 'package.json'), 'utf8'));
const stand = await gitStand();
const VERSION = stand ? `${paket.version}+${stand}` : paket.version;

const server = new McpServer(
  { name: 'gemini-video-mcp', version: paket.version },
  {
    instructions:
      'Analysiert oeffentliche Videos von YouTube und Instagram sowie eigene Videodateien per lokalem ' +
      'Pfad mit Google Gemini. Tonspur und Bild ' +
      'werden gemeinsam ausgewertet, ein separates Transkript ist nicht noetig. Fuer ganze Videos den ' +
      'Default-Modus "auto" nutzen: er nimmt agentic, Gemini sucht sich die Stellen selbst. Standard ' +
      'ist qualitaet "gruendlich" (gemini-3.8-flash, sieht genau hin, trifft die Zeitstempel). ' +
      'Gemessen 12/2026: etwa 3.000 Tokens fuer 20 s, 10.000 fuer 4 Minuten, 124.000 in gut einer ' +
      'Minute fuer ein 14-Minuten-Video. "schnell" braucht dort etwa 24.000 Tokens und 45 s, ist ' +
      'aber ungenauer. Eigene Videodateien gehen per vollstaendigem lokalem Pfad (z. B. ' +
      'C:\\Videos\\vortrag.mp4). Sie werden einmal hochgeladen und bleiben 48 Stunden fuer ' +
      'Folgefragen liegen. Ablauf fuer lange Videos: erst manage_local_video mit action "upload", ' +
      'dann analyze_video ohne start/end fuer die Uebersicht mit Kapiteln, dann Kapitel fuer Kapitel ' +
      'mit start und end, zum Schluss manage_local_video mit action "delete". Der Server bearbeitet ' +
      'hoechstens zwei Gemini-Anfragen gleichzeitig, weitere warten und melden das als Fortschritt. ' +
      'Bei Problemen mit Modellen, Key oder yt-dlp zuerst video_status mit action "diagnose".',
  },
);

server.registerTool(
  'analyze_video',
  {
    title: 'Video analysieren (YouTube, Instagram, lokale Datei)',
    description:
      'Analysiert ein oeffentliches Video von YouTube oder Instagram oder eine eigene Videodatei ' +
      'per lokalem Pfad mit Google Gemini und beantwortet eine Frage dazu. Ohne "prompt" liefert das Tool eine vollstaendige Analyse mit ' +
      'Kapiteln, Zeitstempeln und visuellen Details. Bild und Ton werden gemeinsam ausgewertet. Die ' +
      'Antwort weist immer den Tokenverbrauch aus. Bei YouTube und Instagram funktioniert es nur mit ' +
      'oeffentlichen Videos (keine privaten oder nicht gelisteten). Instagram-Beitraege ohne Video, etwa reine Bilder oder ' +
      'Bild-Karussells, lassen sich nicht analysieren. Lokale Dateien (mp4, mov, webm, avi, wmv, ' +
      'mpeg, mpg, flv, 3gp, hoechstens 2 GB) werden beim ersten Aufruf hochgeladen und bei ' +
      'Folgefragen zur unveraenderten Datei wiederverwendet statt erneut hochgeladen. Bei grossen ' +
      'Dateien vorher manage_local_video mit action "upload" aufrufen. Im kostenlosen Tarif darf ' +
      'Google eingereichte Inhalte zur Verbesserung seiner Produkte nutzen; private Videos deshalb nur ' +
      'bewusst hochladen.',
    inputSchema: {
      url: z
        .string()
        .describe(
          'URL des oeffentlichen Videos. YouTube, z. B. https://www.youtube.com/watch?v=VIDEOID, ' +
            'oder Instagram als Reel oder Video-Beitrag, z. B. https://www.instagram.com/reel/KENNUNG/. ' +
            'Oder der vollstaendige Pfad einer eigenen Videodatei auf diesem Rechner, z. B. ' +
            'C:\\Users\\Name\\Videos\\vortrag.mp4. Andere Plattformen werden nicht unterstuetzt.',
        ),
      prompt: z
        .string()
        .optional()
        .describe(
          'Die konkrete Frage an das Video. Ohne Angabe wird eine vollstaendige strukturierte ' +
            'Analyse mit Kapiteln und Zeitstempeln angefordert.',
        ),
      mode: z
        .enum(MODI)
        .optional()
        .describe(
          '"agentic": Gemini sieht sich die relevanten Stellen selbst an, die Kosten haengen von ' +
            'Laenge und qualitaet ab (siehe dort). "static": Bild fuer ' +
            'Bild, etwa 100 Tokens pro Videosekunde, exakte Zeit-Offsets und feinere Aufloesung moeglich. ' +
            '"auto" (Default): static bei Ausschnitten bis 5 Minuten und bei ganzen Instagram-Videos ' +
            'oder lokalen Dateien bis 60 Sekunden, sonst agentic.',
        ),
      start: z
        .union([z.string(), z.number()])
        .optional()
        .describe('Beginn des Ausschnitts: "12:30", "1:02:30", "1m30s", "750s" oder Sekunden als Zahl (750).'),
      end: z
        .union([z.string(), z.number()])
        .optional()
        .describe('Ende des Ausschnitts, gleiche Formate wie "start".'),
      detail: z
        .enum(DETAILSTUFEN)
        .optional()
        .describe(
          '"normal" (Default, Aufloesung low, ~100 Tokens pro Videosekunde), "mittel" (medium, bei ' +
            'Video derzeit gemessen gleich teuer und gleich gut wie normal) oder "hoch" (high, ~300 ' +
            'Tokens pro Videosekunde). "mittel" und "hoch" erzwingen den statischen ' +
            'Modus und gehen nur mit "start" und "end" und hoechstens 5 Minuten Ausschnitt. Erst ' +
            'setzen, wenn bei "normal" Bildschirmtexte, Code oder feine Bilddetails fehlen.',
        ),
      qualitaet: z
        .enum(QUALITAETEN)
        .optional()
        .describe(
          '"gruendlich" (Default) beginnt mit gemini-3.8-flash und denkt mehr: sieht lange Videos ' +
            'genauer an und trifft Zeitstempel und Liedzeilen, braucht aber mehr Zeit und Tokens ' +
            '(14-Minuten-Video: 124.000 Tokens, 74 s). "schnell" beginnt mit gemini-3.6-flash ' +
            '(dort 24.000 Tokens, 45 s), reicht fuer Ueberblick und Inhaltsfragen. Bei Ueberlastung ' +
            'oder erschoepftem Kontingent wird automatisch auf das naechste Modell ausgewichen.',
        ),
      fps: z
        .number()
        .positive()
        .max(FPS_MAX)
        .optional()
        .describe(
          'Bilder pro Sekunde, nur im statischen Modus (Default 1). Weniger (z. B. 0.2) spart bei ' +
            'Vortraegen und Gespraechen Tokens, mehr hilft bei schnellen Bewegungen.',
        ),
      fuer_folgefragen: z
        .boolean()
        .optional()
        .describe(
          'true speichert Frage und Antwort bei Google, der Kopf nennt dann eine Interaktionskennung ' +
            'fuer folgefrage_zu. Ohne Angabe wird nichts gespeichert.',
        ),
      folgefrage_zu: z
        .string()
        .optional()
        .describe(
          'Interaktionskennung aus dem Kopf einer frueheren Antwort mit fuer_folgefragen: true. Dann ' +
            'geht nur "prompt" an Gemini, das Video wird nicht erneut verarbeitet; "url" bleibt dieselbe, ' +
            'mode, start, end, detail und fps entfallen.',
        ),
    },
    // Laedt Instagram-Videos und lokale Dateien zu Google hoch, liest also nicht nur.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async (args, extra) => {
    const herz = herzschlag(extra);
    try {
      const ergebnis = await analyseVideo(args, { melde: herz.melde, signal: extra?.signal });
      // _meta lesen Clients nicht vor, scripts/messen.mjs wertet es aus.
      const { modellAngefragt, modellGemeldet, usage, status, sekundenGemini, sekundenGesamt, modus, interaktionId } = ergebnis.meta;
      return {
        ...antwort(formatiere(ergebnis)),
        _meta: { modellAngefragt, modellGemeldet, usage, status, sekundenGemini, sekundenGesamt, modus, interaktionId },
      };
    } catch (fehler) {
      return fehlerAntwort('Analyse fehlgeschlagen', fehler);
    } finally {
      herz.stop();
    }
  },
);

/** Vorsilbe der Fehlermeldung je Aktion, damit ein gescheiterter Upload nicht "Analyse" heisst. */
const VORSILBE = {
  upload: 'Upload fehlgeschlagen',
  delete: 'Loeschen fehlgeschlagen',
  delete_all: 'Loeschen fehlgeschlagen',
  status: 'Statusabfrage fehlgeschlagen',
  list: 'Liste fehlgeschlagen',
  diagnose: 'Diagnose fehlgeschlagen',
};

const PFAD_SCHEMA = z
  .string()
  .optional()
  .describe('Vollstaendiger lokaler Pfad der Videodatei, z. B. C:\\Users\\Name\\Videos\\vortrag.mp4.');

server.registerTool(
  'manage_local_video',
  {
    title: 'Kopien bei Google hochladen oder loeschen',
    description:
      'Verwaltet die Kopien, die dieser Server bei der Gemini Files API anlegt. "upload" laedt eine ' +
      'eigene Videodatei hoch und wartet, bis Gemini sie verarbeitet hat. Das trennt den langen ' +
      'Upload grosser Dateien von der Analyse, danach antwortet analyze_video mit demselben Pfad ' +
      'ohne neuen Upload. Eine vorhandene Kopie der unveraenderten Datei wird nicht erneut ' +
      'hochgeladen. "delete" loescht alle Kopien dieser Datei bei Google, die lokale Datei bleibt ' +
      'unberuehrt. "delete_all" loescht alle Kopien dieses Servers (lokale Dateien und ' +
      'Instagram), Dateien anderer Programme bleiben. Ohne Loeschen verfallen Kopien nach 48 ' +
      'Stunden. Zum Nachsehen ohne Aenderung dient video_status. Im kostenlosen Tarif darf Google ' +
      'eingereichte Inhalte zur Verbesserung seiner Produkte nutzen; private Videos nur bewusst hochladen.',
    inputSchema: {
      action: z
        .enum(['upload', 'delete', 'delete_all'])
        .describe('"upload" und "delete" brauchen "path", "delete_all" nicht.'),
      path: PFAD_SCHEMA,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
  async ({ action, path }, extra) => {
    const herz = herzschlag(extra);
    try {
      return antwort(await verwalte(action, path, herz.melde));
    } catch (fehler) {
      return fehlerAntwort(VORSILBE[action] ?? 'Fehlgeschlagen', fehler);
    } finally {
      herz.stop();
    }
  },
);

server.registerTool(
  'video_status',
  {
    title: 'Kopien bei Google und Server-Zustand ansehen',
    description:
      'Nur lesend. "status" zeigt fuer eine eigene Videodatei ("path"), ob und bis wann eine Kopie ' +
      'bei Google liegt. "list" zeigt alle Kopien dieses Servers bei Google mit Art, Groesse, ' +
      'Zustand und Ablauf. "diagnose" zeigt Modellketten, Aliasse, gesperrte Modelle, ob der API-Key ' +
      'gesetzt und gueltig ist (nie seinen Wert) und die yt-dlp-Version; sie fragt bei Google nur ' +
      'die Modellliste ab und verbraucht kein Analyse-Kontingent.',
    inputSchema: {
      action: z.enum(['status', 'list', 'diagnose']).describe('"status" braucht "path", die anderen nicht.'),
      path: PFAD_SCHEMA,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ action, path }) => {
    try {
      return antwort(await zeige(action, path));
    } catch (fehler) {
      return fehlerAntwort(VORSILBE[action] ?? 'Fehlgeschlagen', fehler);
    }
  },
);

async function verwalte(action, path, melde) {
  if (action === 'delete_all') {
    const { geloescht, fehlgeschlagen } = await loescheAlleKopien();
    return [
      `${geloescht} Kopie(n) dieses Servers bei Google geloescht.`,
      fehlgeschlagen ? `${fehlgeschlagen} Kopie(n) liessen sich nicht loeschen, bitte erneut versuchen.` : null,
    ].filter(Boolean).join('\n');
  }

  brauchePfad(action, path);

  if (action === 'upload') {
    const { url, datei } = pruefeLokaleDatei(path);
    const bereit = await stelleBereit(datei, melde);
    return [
      `${bereit.wiederverwendet ? 'Bereits hochgeladen, kein neuer Upload noetig' : 'Hochgeladen und verarbeitet'}: ${url}`,
      `Liegt bei Google bis: ${datum(bereit.ablauf)}`,
      'Jetzt analyze_video mit demselben Pfad aufrufen.',
    ].join('\n');
  }

  const { geloescht, fehlgeschlagen, laeuftNoch } = await loescheLokal(path);
  return [
    `${geloescht} Kopie(n) bei Google geloescht.`,
    fehlgeschlagen ? `${fehlgeschlagen} Kopie(n) liessen sich nicht loeschen, bitte erneut versuchen.` : null,
    laeuftNoch ? 'Ein Upload dieser Datei laeuft noch. Nach seinem Ende erneut loeschen.' : null,
  ].filter(Boolean).join('\n');
}

async function zeige(action, path) {
  if (action === 'diagnose') return formatiereDiagnose(await diagnose({ serverVersion: VERSION }));

  if (action === 'list') {
    const { kopien, andere } = await listeKopien();
    const zeilen = kopien.map(
      (k) =>
        `- ${k.art === 'lokal' ? 'lokale Datei' : 'Instagram'}, ${groesse(k.groesse)}, ${k.zustand}, ` +
        `bis ${datum(k.ablauf)} (${k.name})`,
    );
    return [
      kopien.length ? `Kopien dieses Servers bei Google (${kopien.length}):\n${zeilen.join('\n')}` : 'Keine Kopien dieses Servers bei Google.',
      andere ? `${andere} weitere Datei(en) im Projekt gehoeren nicht zu diesem Server und bleiben unberuehrt.` : null,
      kopien.length ? 'Lokale Kopien tragen nur einen Hash im Namen, der Pfad verlaesst den Rechner nicht.' : null,
    ].filter(Boolean).join('\n');
  }

  brauchePfad(action, path);
  const { pfad, laeuftNoch, kopien } = await zustandLokal(path);
  const zeilen = kopien.map(
    (k) => `- ${k.zustand}, bis ${datum(k.ablauf)}${k.aktuell ? ', passt zur aktuellen Datei' : ', aeltere Version'}`,
  );
  return [
    `Datei: ${pfad}`,
    laeuftNoch ? 'Ein Upload dieser Datei laeuft gerade.' : null,
    kopien.length ? `Kopien bei Google:\n${zeilen.join('\n')}` : 'Keine Kopie bei Google.',
  ].filter(Boolean).join('\n');
}

function brauchePfad(action, path) {
  if (!path?.trim()) throw new FehlerEingabe(`action "${action}" braucht "path", den vollstaendigen Pfad der Videodatei.`);
}

function datum(iso) {
  return iso ? new Date(iso).toLocaleString('de-DE') : 'unbekannt';
}

function groesse(bytes) {
  if (!bytes) return 'Groesse unbekannt';
  const [wert, einheit] = bytes < 1e9 ? [bytes / 1e6, 'MB'] : [bytes / 1e9, 'GB'];
  return `${wert.toLocaleString('de-DE', { maximumFractionDigits: 1 })} ${einheit}`;
}

function antwort(text) {
  return { content: [{ type: 'text', text }] };
}

/** Verstaendliche Fehlermeldung mit Vorsilbe je Werkzeug, niemals ein roher Stacktrace. */
function fehlerAntwort(vorsilbe, fehler) {
  const text = fehler?.istNutzerfehler
    ? `${vorsilbe}: ${fehler.message}`
    : `${vorsilbe} (unerwarteter Fehler): ${String(fehler?.message ?? fehler ?? 'unbekannter Fehler').split('\n')[0]}`;
  return { isError: true, content: [{ type: 'text', text }] };
}

/**
 * Sendet Fortschrittsmeldungen, solange ein Aufruf laeuft, sofern der Client
 * ein progressToken mitschickt. Claude Code bricht stdio-Aufrufe ohne Antwort
 * und ohne Fortschritt nach 30 Minuten ab (CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT),
 * und Upload plus Verarbeitung einer grossen Datei kann so lange dauern.
 */
function herzschlag(extra) {
  const token = extra?._meta?.progressToken;
  if (token === undefined) return { melde: () => {}, stop: () => {} };

  const beginn = Date.now();
  let schritt = 0;
  let letzte = 'laeuft';
  const sende = () => {
    schritt += 1;
    const minuten = Math.floor((Date.now() - beginn) / 60000);
    extra
      .sendNotification({
        method: 'notifications/progress',
        params: { progressToken: token, progress: schritt, message: `${letzte} (${minuten} min)` },
      })
      .catch(() => {});
  };
  const takt = setInterval(sende, 60 * 1000);
  return {
    melde: (text) => {
      letzte = text;
      sende();
    },
    stop: () => clearInterval(takt),
  };
}

/**
 * Liest .env aus dem Projektverzeichnis. Fehlt die Datei, ist das kein Fehler:
 * der Key kann auch aus der MCP-Konfiguration als Umgebungsvariable kommen.
 */
function ladeEnv() {
  try {
    process.loadEnvFile(join(WURZEL, '.env'));
  } catch {
    // bewusst ignoriert
  }
}

/** Kurz-Hash des ausgecheckten Stands fuer die Startzeile, null ohne git. */
async function gitStand() {
  try {
    const { stdout } = await promisify(execFile)('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: WURZEL,
      timeout: 2000,
      windowsHide: true,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Reste eines abgestuerzten Laufs entfernen: temporaere Download-Ordner und
 * Instagram-Kopien bei Google, jeweils aelter als eine Stunde. Laeuft nach dem
 * Start im Hintergrund und wirft nie.
 */
async function raeumeBeimStartAuf() {
  const [ordner, kopien] = await Promise.all([raeumeTempAuf(), loescheAlteKopien()]);
  if (ordner || kopien) {
    process.stderr.write(`gemini-video-mcp: aufgeraeumt, ${ordner} Temp-Ordner, ${kopien} alte Instagram-Kopien\n`);
  }
}

const transport = new StdioServerTransport();
await server.connect(transport);
process.stderr.write(`gemini-video-mcp ${VERSION} bereit (stdio)\n`);
void raeumeBeimStartAuf();
// Instagram-Kopien bleiben fuer Folgefragen etwa eine Stunde liegen, danach weg.
setInterval(() => void loescheAlteKopien(), 15 * 60 * 1000).unref();
