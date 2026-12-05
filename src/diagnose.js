/**
 * Diagnose ohne Kontingent: nur models.list bei Google und lokale Pruefungen.
 * Der Wert des API-Keys erscheint nirgends, nur ob er gesetzt und gueltig ist.
 */

import { modellKette, alleAliasse, gesperrteModelle, holeClient, QUALITAETEN } from './gemini.js';
import { ytdlpVersion, ytdlpPfad, VERSION_ALT_TAGE } from './ytdlp.js';
import { kurz } from './hilfen.js';

/**
 * @param {{client?: object, serverVersion?: string}} [opt]
 * @returns {Promise<object>}
 */
export async function diagnose({ client, serverVersion } = {}) {
  const [google, ytdlp] = await Promise.all([pruefeGoogle(client), ytdlpVersion({ neu: true })]);

  const sperren = new Map(gesperrteModelle().map((s) => [s.modell, s]));
  const ketten = Object.fromEntries(
    QUALITAETEN.map((q) => [
      q,
      modellKette({ qualitaet: q }).map((modell) => ({
        modell,
        verfuegbar: google.modelle ? google.modelle.has(modell) : null,
        sperre: sperren.get(modell) ?? null,
      })),
    ]),
  );

  return {
    serverVersion: serverVersion ?? null,
    node: process.version,
    key: { gesetzt: google.gesetzt, gueltig: google.gueltig, fehler: google.fehler },
    umgebung: {
      GEMINI_MODEL: process.env.GEMINI_MODEL?.trim() || null,
      GEMINI_MODEL_FALLBACKS: process.env.GEMINI_MODEL_FALLBACKS?.trim() || null,
    },
    ketten,
    aliasse: alleAliasse(),
    sperren: [...sperren.values()],
    ytdlp: { pfad: ytdlpPfad(), version: ytdlp?.version ?? null, alterTage: ytdlp?.alterTage ?? null },
  };
}

/** Fragt models.list ab. Kostet kein Kontingent fuer Analysen. */
async function pruefeGoogle(client) {
  try {
    client ??= holeClient();
  } catch {
    return { gesetzt: false, gueltig: null, modelle: null, fehler: null };
  }
  try {
    const modelle = new Set();
    for await (const m of await client.models.list({ config: { pageSize: 100 } })) {
      if (m?.name) modelle.add(m.name.replace(/^models\//, ''));
    }
    return { gesetzt: true, gueltig: true, modelle, fehler: null };
  } catch (fehler) {
    const status = fehler?.status;
    const ungueltig = status === 400 || status === 401 || status === 403 || /api key not valid/i.test(fehler?.message ?? '');
    return { gesetzt: true, gueltig: ungueltig ? false : null, modelle: null, fehler: kurz(fehler, 200) };
  }
}

/** Diagnose als Text fuer die MCP-Antwort. */
export function formatiereDiagnose(d) {
  const janein = (w) => (w === true ? 'ja' : w === false ? 'nein' : 'unbekannt');
  const zeit = (bis) => (bis ? `bis ${bis.toLocaleString('de-DE')}` : 'bis zum Neustart des Servers');

  const ketten = Object.entries(d.ketten).map(([q, kette]) => {
    const glieder = kette.map(({ modell, verfuegbar, sperre }) => {
      const zusatz = [
        verfuegbar === false ? 'nicht in models.list' : null,
        sperre ? `gesperrt (${sperre.art}) ${zeit(sperre.bis)}` : null,
      ].filter(Boolean);
      return zusatz.length ? `${modell} [${zusatz.join(', ')}]` : modell;
    });
    return `- ${q}: ${glieder.join(' -> ')}`;
  });

  const aliasse = [
    ...Object.entries(d.aliasse.bekannt).map(([a, z]) => `- ${a} -> ${z} (bekannt)`),
    ...Object.entries(d.aliasse.erkannt).map(([a, z]) => `- ${a} -> ${z} (in diesem Lauf erkannt)`),
  ];

  const ytdlp = d.ytdlp.version
    ? `${d.ytdlp.version}, ${d.ytdlp.alterTage} Tage alt` +
      (d.ytdlp.alterTage > VERSION_ALT_TAGE ? ' (veraltet, "yt-dlp -U" aktualisiert)' : '')
    : `nicht gefunden oder nicht lauffaehig (gesucht: ${d.ytdlp.pfad}), Instagram geht dann nicht`;

  return [
    `**Server:** gemini-video-mcp ${d.serverVersion ?? 'unbekannt'}, Node ${d.node}`,
    `**API-Key:** gesetzt ${janein(d.key.gesetzt)}, gueltig ${janein(d.key.gueltig)}` +
      (d.key.fehler ? ` (models.list: ${d.key.fehler})` : ''),
    `**GEMINI_MODEL:** ${d.umgebung.GEMINI_MODEL ?? 'nicht gesetzt'}`,
    `**GEMINI_MODEL_FALLBACKS:** ${d.umgebung.GEMINI_MODEL_FALLBACKS ?? 'nicht gesetzt'}`,
    '',
    'Modellketten:',
    ...ketten,
    '',
    'Aliasse:',
    ...(aliasse.length ? aliasse : ['- keine']),
    '',
    `Gesperrte Modelle: ${
      d.sperren.length ? d.sperren.map((s) => `${s.modell} (${s.art}) ${zeit(s.bis)}`).join(', ') : 'keine'
    }`,
    `yt-dlp: ${ytdlp}`,
    '',
    'Die Diagnose fragt bei Google nur die Modellliste ab und verbraucht kein Analyse-Kontingent.',
  ].join('\n');
}
