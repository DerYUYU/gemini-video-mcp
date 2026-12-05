/**
 * Duenner Wrapper um `@google/genai` -> POST /v1beta/interactions.
 *
 * Bewusst NICHT `models.generateContent`: das Feld `processing`, das zwischen
 * agentic und static waehlt, gibt es dort gar nicht (400 INVALID_ARGUMENT).
 *
 * Kern ist die Modellkette: scheitert ein Modell an Ueberlastung, Kontingent
 * oder weil es abgeschaltet ist, kommt das naechste dran. Fehler, die bei
 * jedem Modell gleich ausgingen (kaputter Key, privates Video), brechen sofort
 * ab, damit kein Kontingent verbrennt.
 */

import { setTimeout as warte } from 'node:timers/promises';
import { GoogleGenAI } from '@google/genai';

export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Ausweichketten je Qualitaetsstufe (Stand 05.12.2026, gemessen im kostenlosen
 * Tarif). "schnell" beginnt mit 3.6-flash: fuer ein 14-Minuten-Video 36 s statt
 * 150 s bei 3.8-flash, bei aehnlicher Gliederung. "gruendlich" nimmt 3.8-flash
 * zuerst. Das Lite-Modell steht immer am Ende, weil es Einzelheiten im Bild
 * erfindet; antwortet es, steht eine Warnung oben in der Antwort.
 */
export const KETTEN = Object.freeze({
  schnell: Object.freeze(['gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-3.5-flash-lite']),
  gruendlich: Object.freeze(['gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-3.6-flash', 'gemini-3.5-flash-lite']),
});
export const QUALITAETEN = Object.freeze(Object.keys(KETTEN));

/**
 * Von Google als andere Namen bestaetigte Modelle: angefragt -> tatsaechlich.
 * Stehen sie in einer Kette, wird dasselbe Modell nicht zweimal gefragt.
 */
export const BEKANNTE_ALIASSE = Object.freeze({
  'gemini-3.7-flash': 'gemini-3.8-flash',
  'gemini-3.5-flash': 'gemini-3.6-flash',
});

/** Zur Laufzeit erkannt: Antwort meldete ein anderes Modell als angefragt. */
const erkannteAliasse = new Map();

/** HTTP-Status, die auf voruebergehende Ueberlastung deuten: warten und erneut. */
const UEBERLASTET_STATUS = new Set([500, 502, 503, 504]);

/**
 * Wartezeiten. `runden`: vor der zweiten und dritten Runde durch die Kette,
 * nur nach Ueberlastung. `netz`: vor dem einen erneuten Versuch nach kurzem
 * Verbindungsabbruch. `minuteMax`: hoechstens so lange auf ein Minutenlimit
 * warten. `zugriff`: vor dem erneuten Versuch nach 401/403 bei gueltigem Key.
 */
export const PAUSEN_MS = Object.freeze({
  runden: [20 * 1000, 60 * 1000],
  netz: 2 * 1000,
  minuteMax: 65 * 1000,
  zugriff: 1000,
});

/** Ursachen von "fetch failed", die auf einen kurzen Abbruch deuten. */
const KURZE_NETZFEHLER = new Set([
  'ECONNRESET',
  'UND_ERR_SOCKET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** Ein Modell in diesem Zustand wird im selben Aufruf nicht noch einmal gefragt. */
const ENDGUELTIG = new Set(['tageslimit', 'grenze0', 'kontingent', 'minutenlimit', 'modell', 'zugriff', 'leer']);

let clientCache = null;
let dispatcherCache;

/** Liefert den Gemini-Client. Wirft eine klare Meldung, wenn der Key fehlt. */
export function holeClient() {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key) {
    throw new FehlerGemini(
      'GEMINI_API_KEY ist nicht gesetzt. Trage den Key in die .env des Servers ein ' +
        '(Vorlage: .env.example) oder setze ihn als Umgebungsvariable in der MCP-Konfiguration.',
      'kein_key',
    );
  }
  if (!clientCache || clientCache.key !== key) {
    clientCache = { key, client: new GoogleGenAI({ apiKey: key }) };
  }
  return clientCache.client;
}

/**
 * Schickt ein Video plus Frage an den interactions-Endpoint und weicht bei
 * Bedarf auf das naechste Modell der Kette aus.
 *
 * @param {object} p
 * @param {string} p.url        YouTube-URL oder URI einer hochgeladenen Datei.
 * @param {string} p.prompt     Die Frage an das Modell.
 * @param {'agentic'|object} p.processing  "agentic" oder {type:'static',...}.
 * @param {string} [p.resolution]  "low" | "medium" | "high".
 * @param {string} [p.mimeTyp]  Nur fuer hochgeladene Dateien noetig.
 * @param {string} [p.systemAnweisung]  Regeln, die immer gelten.
 * @param {'schnell'|'gruendlich'} [p.qualitaet]
 * @param {string} [p.modell]   Erzwingt das erste Modell (nur fuer Tests und Messungen).
 * @param {'youtube'|'instagram'|'lokal'} [p.quelle]  Fuer passende Fehlermeldungen.
 * @param {number} [p.timeoutMs]
 * @param {object} [p.pausen]   Nur fuer Tests kuerzer als PAUSEN_MS.
 * @param {object} [p.client]   Gemini-Client, sonst holeClient().
 */
export async function frageVideo({
  url,
  prompt,
  processing,
  resolution,
  mimeTyp,
  systemAnweisung,
  qualitaet = 'schnell',
  modell,
  quelle = 'youtube',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  pausen = PAUSEN_MS,
  client = holeClient(),
}) {
  const kette = modellKette({ qualitaet, modell });

  const video = { type: 'video', uri: url, processing };
  if (resolution) video.resolution = resolution;
  if (mimeTyp) video.mime_type = mimeTyp;

  // store: false, solange es keine Folgefragen gibt: Google muss Frage und
  // Antwort nicht aufheben (Entscheidung E3).
  const anfrage = { input: [video, { type: 'text', text: prompt }], store: false };
  if (systemAnweisung) anfrage.system_instruction = systemAnweisung;

  const kontext = { url, quelle, client, keyGueltig: undefined };
  /** Letzter Ausgang je Modell, in Kettenreihenfolge. */
  const zustand = new Map();
  let leerGesehen = false;

  for (let runde = 1; ; runde += 1) {
    const gescheitert = new Set();
    const offen = kette.filter((m) => !ENDGUELTIG.has(zustand.get(m)?.art));

    for (const modellName of offen) {
      const ziel = aliasZiel(modellName);
      if (ziel !== modellName && gescheitert.has(ziel)) {
        zustand.set(modellName, { art: 'alias', ziel });
        continue;
      }

      const versuch = await versucheModell(client, modellName, anfrage, timeoutMs, pausen, kontext);

      if (versuch.antwort) {
        const { antwort, sekunden } = versuch;
        merkeAlias(modellName, antwort.model);
        const text = leseAntworttext(antwort);
        if (!text) {
          // Eine leere Antwort ist oft ein Ausrutscher des Modells: einmal
          // das naechste fragen, beim zweiten Mal aufgeben.
          if (leerGesehen) throw leereAntwort(antwort);
          leerGesehen = true;
          zustand.set(modellName, { art: 'leer', status: antwort.status, fehler: antwort.errors });
          gescheitert.add(modellName).add(aliasZiel(modellName));
          continue;
        }
        return ergebnis({ antwort, text, modellName, sekunden, kette, zustand, runde });
      }

      const k = versuch.klasse;
      if (!k.weiter) throw uebersetzeFehler(k.fehler, { ...kontext, sekunden: k.sekunden });
      zustand.set(modellName, k);
      gescheitert.add(modellName).add(aliasZiel(modellName));
    }

    const ueberlastet = offen.filter((m) => zustand.get(m)?.art === 'ueberlastet');
    if (!ueberlastet.length || runde > pausen.runden.length) {
      throw ketteErschoepft(zustand, runde, kontext);
    }

    const pause = pausen.runden[runde - 1];
    log(
      `Runde ${runde} ohne Antwort, ueberlastet: ${ueberlastet.join(', ')}. ` +
        `Naechste Runde in ${Math.round(pause / 1000)} s.`,
    );
    await warte(pause);
  }
}

/**
 * Fragt ein Modell. Wiederholt selbst nur in drei Faellen: kurzer
 * Netzabbruch (einmal), Minutenlimit (einmal nach der von Google genannten
 * Wartezeit) und 401/403 bei nachweislich gueltigem Key (einmal). Wirft nie,
 * sondern liefert Antwort oder Fehlerklasse samt Laufzeit.
 */
async function versucheModell(client, modellName, anfrage, timeoutMs, pausen, kontext) {
  const schon = new Set();
  for (;;) {
    const beginn = Date.now();
    try {
      const antwort = await client.interactions.create(
        { model: modellName, ...anfrage },
        {
          timeout_ms: timeoutMs,
          // Die SDK-eigenen Wiederholungen muessen aus: sie fragen dasselbe
          // Modell mehrfach, bevor die Kette ueberhaupt weiterschaltet.
          retries: { strategy: 'none' },
          ...dispatcherOption(),
        },
      );
      return { antwort, sekunden: sekundenSeit(beginn) };
    } catch (fehler) {
      const sekunden = sekundenSeit(beginn);
      const k = { ...klassifiziere(fehler), fehler, sekunden };

      if (k.art === 'netz' && !schon.has('netz')) {
        schon.add('netz');
        log(`${modellName}: Verbindung nach ${sekunden} s abgebrochen (${ursachenCode(fehler)}), neuer Versuch.`);
        await warte(pausen.netz);
        continue;
      }
      if (k.art === 'minutenlimit' && !schon.has('minute')) {
        schon.add('minute');
        const ms = Math.min(k.warteMs ?? pausen.minuteMax, pausen.minuteMax);
        log(`${modellName}: Minutenlimit erreicht, neuer Versuch in ${Math.round(ms / 1000)} s.`);
        await warte(ms);
        continue;
      }
      if (k.art === 'zugriff') {
        if (kontext.keyGueltig === undefined) kontext.keyGueltig = await pruefeKey(kontext.client);
        if (kontext.keyGueltig !== true) return { klasse: { ...k, weiter: false } };
        if (!schon.has('zugriff')) {
          schon.add('zugriff');
          await warte(pausen.zugriff);
          continue;
        }
      }
      return { klasse: { ...k, weiter: WEITER.has(k.art) } };
    }
  }
}

/** Fehlerarten, bei denen das naechste Modell eine echte Chance hat. */
const WEITER = new Set(['ueberlastet', 'tageslimit', 'grenze0', 'kontingent', 'minutenlimit', 'modell', 'zugriff']);

function ergebnis({ antwort, text, modellName, sekunden, kette, zustand, runde }) {
  const usage = antwort.usage ?? {};
  const schritte = Array.isArray(antwort.steps) ? antwort.steps : [];
  return {
    text,
    tokens: typeof usage.total_tokens === 'number' ? usage.total_tokens : null,
    usage,
    status: antwort.status ?? 'unbekannt',
    fehlerDetails: Array.isArray(antwort.errors) ? antwort.errors : [],
    modellAngefragt: modellName,
    modellGemeldet: typeof antwort.model === 'string' ? antwort.model : null,
    sekunden,
    verarbeitungsschritte: schritte.filter(
      (s) => s?.type === 'processing_call' || s?.type === 'processing_result',
    ).length,
    // Alles vor dem antwortenden Modell, was in diesem Aufruf nicht geklappt hat.
    uebersprungen: kette
      .slice(0, kette.indexOf(modellName))
      .filter((m) => zustand.has(m))
      .map((m) => ({ modell: m, ...beschreibe(zustand.get(m)) })),
    runden: runde,
  };
}

/**
 * Baut die Modellkette fuer eine Qualitaetsstufe.
 *
 * GEMINI_MODEL bleibt bei "schnell" das erste Modell. GEMINI_MODEL_FALLBACKS
 * ersetzt die Ausweichmodelle beider Stufen, der Wert "none" schaltet das
 * Ausweichen ab. Bekannte Aliasse werden auf ihr Ziel abgebildet und doppelte
 * Eintraege entfernt, damit kein Modell zweimal gefragt wird.
 *
 * @param {{qualitaet?: string, modell?: string}} [opt]
 * @returns {string[]}
 */
export function modellKette({ qualitaet = 'schnell', modell } = {}) {
  const basis = KETTEN[qualitaet] ?? KETTEN.schnell;
  const ausEnv = process.env.GEMINI_MODEL?.trim();
  const start = modell || (qualitaet === 'schnell' && ausEnv) || basis[0];

  const roh = process.env.GEMINI_MODEL_FALLBACKS?.trim();
  let ausweich = basis;
  if (roh?.toLowerCase() === 'none') ausweich = [];
  else if (roh) ausweich = roh.split(',').map((m) => m.trim()).filter(Boolean);

  return [...new Set([start, ...ausweich].map((m) => BEKANNTE_ALIASSE[m] ?? m))];
}

/** Das Modell, das hinter einem Namen tatsaechlich antwortet. */
export function aliasZiel(modell) {
  return erkannteAliasse.get(modell) ?? BEKANNTE_ALIASSE[modell] ?? modell;
}

/** Alle bekannten und in diesem Prozess erkannten Aliasse. */
export function alleAliasse() {
  return { ...BEKANNTE_ALIASSE, ...Object.fromEntries(erkannteAliasse) };
}

/**
 * Merkt sich einen Alias, wenn die API ein anderes Modell meldet. Eine reine
 * Versionsendung ("-001") oder ein "models/"-Praefix zaehlt nicht als Alias.
 */
function merkeAlias(angefragt, gemeldet) {
  if (typeof gemeldet !== 'string' || !gemeldet) return;
  const sauber = gemeldet.replace(/^models\//, '');
  if (sauber === angefragt || sauber.startsWith(`${angefragt}-`)) return;
  erkannteAliasse.set(angefragt, sauber);
}

/** Nur fuer Tests. */
export function vergissAliasse() {
  erkannteAliasse.clear();
}

/**
 * Ordnet einen Fehler einer Art zu. Massgeblich ist zuerst der HTTP-Status,
 * der Meldungstext entscheidet nur innerhalb eines Status.
 *
 * @returns {{art: string, status: number|null, warteMs?: number}}
 */
export function klassifiziere(fehler) {
  const status = statusVon(fehler);
  const text = fehlerText(fehler);

  if (istAbbruch(fehler)) return { art: 'abbruch', status };
  if (istZeitueberschreitung(fehler)) return { art: 'timeout', status };
  if (UEBERLASTET_STATUS.has(status)) return { art: 'ueberlastet', status };
  if (status === 429) return { ...kontingentArt(fehler), status };
  if (status === 404) {
    // Ein abgeschaltetes Modell meldet 404. Betrifft die Meldung dagegen die
    // Datei oder das Video, wuerde jedes Modell gleich scheitern.
    return { art: /\b(files?|video|uri)\b/i.test(text) ? 'abgelehnt' : 'modell', status };
  }
  if (status === 400 && /\bmodels?\b/i.test(text) && !/\b(video|files?|uri|offset|processing)\b/i.test(text)) {
    return { art: 'modell', status };
  }
  if (status === 401 || status === 403) return { art: 'zugriff', status };
  if (!status && KURZE_NETZFEHLER.has(ursachenCode(fehler))) return { art: 'netz', status };
  return { art: 'abgelehnt', status };
}

/**
 * Unterscheidet die drei Arten von HTTP 429 anhand des Fehlerkoerpers:
 * Minutenlimit (warten lohnt), Tageslimit (erst nach der Ruecksetzung) und
 * Grenze 0 (Modell im kostenlosen Tarif gar nicht freigeschaltet).
 */
export function kontingentArt(fehler) {
  const text = fehlerText(fehler);
  const details = fehlerDetails(fehler);
  const verstoesse = details.flatMap((d) => (Array.isArray(d?.violations) ? d.violations : []));
  const kennungen = `${verstoesse.map((v) => `${v?.quotaId ?? ''} ${v?.quotaMetric ?? ''}`).join(' ')} ${text}`;
  const warteMs = dauerInMs(details.find((d) => d?.retryDelay)?.retryDelay ?? text.match(/retry in ([\d.]+)\s*s/i)?.[1]);

  if (verstoesse.some((v) => String(v?.quotaValue) === '0') || /\blimit:\s*0\b/i.test(text)) {
    return { art: 'grenze0' };
  }
  if (/per_?day|perday|daily/i.test(kennungen)) return { art: 'tageslimit' };
  if (/per_?minute|perminute/i.test(kennungen)) return { art: 'minutenlimit', warteMs };
  return { art: 'kontingent', warteMs };
}

/** "34s", "1.5s" oder eine Zahl in Sekunden -> Millisekunden. */
function dauerInMs(wert) {
  if (wert === undefined || wert === null) return undefined;
  const zahl = Number(String(wert).trim().replace(/s$/i, ''));
  return Number.isFinite(zahl) && zahl >= 0 ? Math.round(zahl * 1000) : undefined;
}

/**
 * Das Tageskontingent setzt Google um Mitternacht Pazifikzeit zurueck, in
 * Deutschland meist 9 Uhr. Liefert den naechsten Zeitpunkt.
 */
export function naechsteRuecksetzung(jetzt = new Date()) {
  const teile = (d) =>
    Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Los_Angeles',
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
      })
        .formatToParts(d)
        .map((p) => [p.type, Number(p.value)]),
    );
  const versatz = (d) => {
    const t = teile(d);
    return Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute, t.second) - Math.floor(d.getTime() / 1000) * 1000;
  };
  const heute = teile(jetzt);
  const mitternacht = Date.UTC(heute.year, heute.month - 1, heute.day + 1);
  let ziel = mitternacht - versatz(jetzt);
  // Liegt eine Zeitumstellung dazwischen, stimmt der Versatz am Ziel nicht mehr.
  ziel = mitternacht - versatz(new Date(ziel));
  return new Date(ziel);
}

/** "um 09:00 Uhr deutscher Zeit" */
export function ruecksetzungText(jetzt = new Date()) {
  const zeit = naechsteRuecksetzung(jetzt).toLocaleTimeString('de-DE', {
    timeZone: 'Europe/Berlin',
    hour: '2-digit',
    minute: '2-digit',
  });
  return `um Mitternacht Pazifikzeit, also ${zeit} Uhr deutscher Zeit`;
}

/** Kurzbeschreibung eines Ausgangs fuer Hinweise und Fehlermeldungen. */
function beschreibe(k) {
  const http = k?.status ? `HTTP ${k.status}` : null;
  switch (k?.art) {
    case 'ueberlastet':
      return { art: k.art, text: `ueberlastet (${http})` };
    case 'tageslimit':
      return { art: k.art, text: `Tageslimit erreicht, zurueckgesetzt ${ruecksetzungText()}` };
    case 'minutenlimit':
      return { art: k.art, text: 'Minutenlimit auch nach Wartezeit erreicht' };
    case 'grenze0':
      return { art: k.art, text: 'im kostenlosen Tarif nicht freigeschaltet (Grenze 0)' };
    case 'kontingent':
      return { art: k.art, text: 'Kontingent erschoepft (HTTP 429)' };
    case 'modell':
      return { art: k.art, text: `Modell nicht verfuegbar (${http})` };
    case 'zugriff':
      return { art: k.art, text: `Zugriff verweigert (${http}) trotz gueltigem Key` };
    case 'leer':
      return { art: k.art, text: `leere Antwort (Status "${k.status ?? 'unbekannt'}")` };
    case 'alias':
      return { art: k.art, text: `uebersprungen, anderer Name fuer ${k.ziel}` };
    default:
      return { art: k?.art ?? 'unbekannt', text: http ?? 'unbekannt' };
  }
}

function ketteErschoepft(zustand, runden, { url, quelle }) {
  const eintraege = [...zustand];
  const echte = eintraege.filter(([, k]) => k.art !== 'alias');

  // Lauter 403 bei gueltigem Key: das liegt am Video, nicht an den Modellen.
  if (echte.length && echte.every(([, k]) => k.art === 'zugriff')) {
    return videoFehler(quelle, url, fehlerText(echte.at(-1)[1].fehler), echte.at(-1)[1].fehler, true);
  }

  const liste = eintraege.map(([m, k]) => `${m}: ${beschreibe(k).text}`).join('; ');
  const teile = [`Kein Modell der Kette hat geantwortet (${runden} ${runden === 1 ? 'Runde' : 'Runden'}). ${liste}.`];
  const arten = new Set(echte.map(([, k]) => k.art));
  if (arten.has('ueberlastet')) {
    teile.push('Ueberlastung ist voruebergehend und kein Kontingentproblem, in einigen Minuten erneut versuchen.');
  }
  if (arten.has('tageslimit') || arten.has('kontingent') || arten.has('minutenlimit')) {
    teile.push(
      'Das Kontingent gilt im kostenlosen Tarif je Modell. Weitere Modelle lassen sich ueber ' +
        'GEMINI_MODEL_FALLBACKS eintragen, die aktuellen Grenzen zeigt https://aistudio.google.com/rate-limit.',
    );
  }
  return new FehlerGemini(teile.join(' '), 'kette_erschoepft');
}

function leereAntwort(antwort) {
  const fehler = Array.isArray(antwort?.errors) && antwort.errors.length
    ? ` Gemeldete Fehler: ${kurz(JSON.stringify(antwort.errors))}`
    : '';
  return new FehlerGemini(
    `Zwei Modelle haben geantwortet (zuletzt Status "${antwort?.status ?? 'unbekannt'}"), aber keinen ` +
      `auswertbaren Text geliefert.${fehler} Versuche es mit einer konkreteren Frage oder einem kuerzeren Ausschnitt.`,
    'leere_antwort',
  );
}

/**
 * Eigener undici-Agent fuer den Analyse-Aufruf, ohne headersTimeout und
 * bodyTimeout.
 *
 * Node schickt fetch ueber undici, dessen globaler Agent nach 300 Sekunden
 * ohne Antwortkopf abbricht. Ein nicht gestreamter interactions-Aufruf
 * liefert den Kopf erst mit dem fertigen Ergebnis, lange agentic-Analysen
 * scheiterten so nach fuenf Minuten mit "fetch failed". Ohne die beiden
 * Fristen bleibt timeout_ms die einzige.
 *
 * Node exportiert die Agent-Klasse nicht. Sie steckt aber im globalen
 * Dispatcher, den `new Request` beim ersten Mal anlegt, so geht es ohne
 * neue Dependency. Klappt das nicht, bleibt es beim globalen Dispatcher.
 */
function dispatcherOhneFristen() {
  if (dispatcherCache !== undefined) return dispatcherCache;
  dispatcherCache = null;
  try {
    void new Request('http://localhost/');
    const Agent = globalThis[Symbol.for('undici.globalDispatcher.1')]?.constructor;
    if (typeof Agent === 'function') dispatcherCache = new Agent({ headersTimeout: 0, bodyTimeout: 0 });
  } catch {
    // Etwa ein fremder ProxyAgent, der ohne Pflichtangaben nicht startet.
  }
  return dispatcherCache;
}

function dispatcherOption() {
  const dispatcher = dispatcherOhneFristen();
  return dispatcher ? { fetch_options: { dispatcher } } : {};
}

function statusVon(fehler) {
  const s = fehler?.status ?? fehler?.statusCode ?? fehler?.response?.status ?? null;
  return typeof s === 'number' ? s : null;
}

/** Meldung plus Fehlerkoerper, damit Textsuche beides sieht. */
function fehlerText(fehler) {
  const teile = [fehler?.message, typeof fehler?.body === 'string' ? fehler.body : null];
  return teile.filter(Boolean).join(' ') || String(fehler ?? '');
}

/** Die `details` aus dem Fehlerkoerper, egal in welcher Huelle das SDK sie liefert. */
function fehlerDetails(fehler) {
  const kandidaten = [fehler?.error?.error, fehler?.error];
  try {
    if (typeof fehler?.body === 'string') kandidaten.unshift(JSON.parse(fehler.body)?.error);
  } catch {
    // kein JSON
  }
  try {
    const json = String(fehler?.message ?? '').match(/\{[\s\S]*\}/)?.[0];
    if (json) kandidaten.push(JSON.parse(json)?.error);
  } catch {
    // kein JSON in der Meldung
  }
  for (const k of kandidaten) if (Array.isArray(k?.details)) return k.details;
  return [];
}

function istAbbruch(fehler) {
  return fehler?.name === 'APIUserAbortError' || fehler?.name === 'AbortError';
}

function istZeitueberschreitung(fehler) {
  return fehler?.name === 'APIConnectionTimeoutError' || fehler?.name === 'TimeoutError';
}

/** Sucht in der cause-Kette den ersten Fehlercode, etwa ECONNRESET oder UND_ERR_SOCKET. */
function ursachenCode(fehler) {
  for (let f = fehler, tiefe = 0; f && tiefe < 6; f = f.cause, tiefe += 1) {
    if (typeof f.code === 'string') return f.code;
  }
  return null;
}

/**
 * Liest den Antworttext aus `steps`. Der Aufbau ist eine Schrittliste
 * (processing_call, processing_result, thought, model_output, ...), deren
 * Reihenfolge und Anzahl variieren, deshalb wird gefiltert statt indiziert.
 */
export function leseAntworttext(antwort) {
  const steps = Array.isArray(antwort?.steps) ? antwort.steps : [];

  const ausSteps = textAusSteps(steps.filter((s) => s?.type === 'model_output'));
  if (ausSteps) return ausSteps;

  if (typeof antwort?.output_text === 'string' && antwort.output_text.trim()) {
    return antwort.output_text.trim();
  }

  return textAusSteps(steps.filter((s) => s?.type !== 'thought'));
}

function textAusSteps(steps) {
  return steps
    .flatMap((s) => (Array.isArray(s?.content) ? s.content : []))
    .filter((c) => c?.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text.trim())
    .filter(Boolean)
    .join('\n\n')
    .trim();
}

/**
 * Klaert bei 401/403, ob der Key ueberhaupt gueltig ist. Ein `models.list`
 * kostet ~0,1 s und keine Tokens.
 *
 * @returns {Promise<boolean|null>} true/false, oder null wenn keine Aussage moeglich.
 */
async function pruefeKey(client) {
  try {
    await client.models.list({ config: { pageSize: 1 } });
    return true;
  } catch (pruefFehler) {
    const status = statusVon(pruefFehler);
    if (status === 400 || status === 401 || status === 403) return false;
    if (/api key not valid|api_key_invalid/i.test(fehlerText(pruefFehler))) return false;
    return null;
  }
}

/**
 * Uebersetzt SDK-/HTTP-Fehler in verstaendliche deutsche Meldungen. Zuerst
 * zaehlt der Status, der Meldungstext nur bei 400 und 403, und dort nur mit
 * ganzen Woertern.
 *
 * @param {unknown} fehler
 * @param {object} [kontext]
 * @param {string} [kontext.url]
 * @param {'youtube'|'instagram'|'lokal'} [kontext.quelle]
 * @param {boolean|null} [kontext.keyGueltig]
 * @param {number|null} [kontext.sekunden]
 */
export function uebersetzeFehler(fehler, { url = '', quelle = 'youtube', keyGueltig = null, sekunden = null } = {}) {
  const status = statusVon(fehler);
  const roh = fehlerText(fehler);
  const art = klassifiziere(fehler).art;

  if (art === 'abbruch') {
    return new FehlerGemini('Die Analyse wurde abgebrochen, bevor Gemini geantwortet hat.', 'abgebrochen', fehler);
  }
  if (art === 'timeout') {
    const dauer = sekunden === null ? '' : ` (nach ${sekunden} s)`;
    return new FehlerGemini(
      `Zeitueberschreitung bei der Analyse${dauer}. Lange Videos brauchen im agentic-Modus mehrere ` +
        'Minuten. Grenze die Analyse mit "start"/"end" auf einen Ausschnitt ein oder erhoehe GEMINI_TIMEOUT_MS.',
      'timeout',
      fehler,
    );
  }
  if (keyGueltig === false) return keyFehler(fehler);

  if (status === 429) {
    return new FehlerGemini(
      `Kontingent erschoepft (HTTP 429): ${beschreibe(kontingentArt(fehler)).text}. ` +
        'Im kostenlosen Tarif gilt es je Modell, die aktuellen Grenzen zeigt https://aistudio.google.com/rate-limit.',
      'kontingent',
      fehler,
    );
  }
  if (status !== null && status >= 500) {
    return new FehlerGemini(
      `Die Gemini-API meldet einen Serverfehler (HTTP ${status}). Das ist in der Regel voruebergehend, ` +
        'bitte spaeter erneut versuchen.',
      'serverfehler',
      fehler,
    );
  }
  if (status === 404) return videoFehler(quelle, url, roh, fehler, keyGueltig === true);
  if (status === 401) return keyGueltig === true ? videoFehler(quelle, url, roh, fehler, true) : keyFehler(fehler);
  if (status === 403) {
    return keyGueltig === true || gehtUmsVideo(roh) ? videoFehler(quelle, url, roh, fehler, keyGueltig === true) : keyFehler(fehler);
  }
  if (status === 400) {
    if (/api key not valid|\bapi_key_invalid\b/i.test(roh)) return keyFehler(fehler);
    if (gehtUmsVideo(roh)) return videoFehler(quelle, url, roh, fehler, false);
    return new FehlerGemini(
      'Die API hat die Anfrage abgelehnt (HTTP 400). Haeufigste Ursachen: ungueltiger Zeitausschnitt ' +
        `oder ein fuer diesen Key nicht freigeschaltetes Modell. Originalmeldung der API: ${kurz(roh)}`,
      'ungueltige_anfrage',
      fehler,
    );
  }

  if (status === null && (ursachenCode(fehler) || /fetch failed|connection error/i.test(roh))) {
    const ursache = ursachenCode(fehler) ?? 'unbekannt';
    const dauer = sekunden === null ? '' : `, Abbruch nach ${sekunden} s`;
    return new FehlerGemini(
      `Die Verbindung zur Gemini-API ist gescheitert (Ursache ${ursache}${dauer}). ` +
        'Pruefe Netzwerkverbindung bzw. Proxy.',
      'netzwerk',
      fehler,
    );
  }

  return new FehlerGemini(
    `Die Analyse ist fehlgeschlagen${status ? ` (HTTP ${status})` : ''}: ${kurz(roh)}`,
    'unbekannt',
    fehler,
  );
}

function gehtUmsVideo(text) {
  return (
    /\b(video|youtube|uri|private|unlisted|unavailable)\b/i.test(text) ||
    /not accessible|could not be fetched|failed to fetch/i.test(text)
  );
}

function videoFehler(quelle, url, roh, fehler, keyBestaetigt) {
  const bestaetigt = keyBestaetigt ? ' Der API-Key selbst wurde geprueft und ist gueltig.' : '';
  const original = ` Originalmeldung der API: ${kurz(roh)}`;
  const text = {
    youtube:
      `Das YouTube-Video ${url} konnte nicht geladen werden. Gemini verarbeitet nur oeffentliche ` +
      'YouTube-Videos, private, nicht gelistete, geloeschte oder regional gesperrte schlagen fehl.',
    instagram:
      `Gemini konnte die hochgeladene Kopie des Instagram-Videos ${url} nicht lesen. Meist hilft ein ` +
      'zweiter Versuch, sonst ist die Datei beschaedigt oder in einem Format, das Gemini nicht annimmt.',
    lokal:
      `Gemini konnte die hochgeladene Kopie von ${url} nicht lesen. Sie ist vermutlich abgelaufen oder ` +
      'geloescht. Mit manage_local_video und action "delete", danach "upload" neu hochladen.',
  }[quelle] ?? `Das Video ${url} konnte nicht geladen werden.`;
  return new FehlerGemini(`${text}${bestaetigt}${original}`, 'video_nicht_abrufbar', fehler);
}

function keyFehler(fehler) {
  return new FehlerGemini(
    'Der Gemini-API-Key wurde abgelehnt (ungueltig, abgelaufen oder ohne Zugriff auf dieses Modell). ' +
      'Pruefe GEMINI_API_KEY in Google AI Studio (https://aistudio.google.com/apikey). Der Key wird ' +
      'hier bewusst nicht ausgegeben.',
    'key_abgelehnt',
    fehler,
  );
}

function kurz(text) {
  const eine = String(text).replace(/\s+/g, ' ').trim();
  return eine.length > 400 ? `${eine.slice(0, 400)}...` : eine;
}

function sekundenSeit(beginn) {
  return Math.round((Date.now() - beginn) / 1000);
}

function log(text) {
  process.stderr.write(`gemini-video-mcp: ${text}\n`);
}

export class FehlerGemini extends Error {
  constructor(nachricht, code, ursache) {
    super(nachricht);
    this.name = 'FehlerGemini';
    this.code = code;
    this.istNutzerfehler = true;
    if (ursache) this.cause = ursache;
  }
}
