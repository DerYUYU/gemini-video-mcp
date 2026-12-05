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
import { kurz } from './hilfen.js';

/**
 * Hoechstdauer eines einzelnen Versuchs. Die laengste erfolgreiche Antwort im
 * Ende-zu-Ende-Test vom 05.12.2026 brauchte 351 s (3.8-flash, Instagram-Reel
 * bei Ueberlast). 7 Minuten lassen dafuer Luft; mit 10 Minuten verbrauchte ein
 * haengender Versuch zwei Drittel der Gesamtfrist.
 */
export const DEFAULT_TIMEOUT_MS = 7 * 60 * 1000;

/**
 * Ausweichketten je Qualitaetsstufe (Stand 05.12.2026, gemessen im kostenlosen
 * Tarif). "gruendlich" (Standard) nimmt 3.8-flash zuerst: es sieht sich lange
 * Videos genauer an und trifft die Zeitstempel. "schnell" beginnt mit
 * 3.6-flash: fuer ein 14-Minuten-Video 45 s statt 74 s, aber ungenauer. Das Lite-Modell steht immer am Ende, weil es Einzelheiten im Bild
 * erfindet; antwortet es, steht eine Warnung oben in der Antwort.
 */
export const KETTEN = Object.freeze({
  schnell: Object.freeze(['gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-3.5-flash-lite']),
  gruendlich: Object.freeze(['gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-3.6-flash', 'gemini-3.5-flash-lite']),
});
export const QUALITAETEN = Object.freeze(Object.keys(KETTEN));

/**
 * Qualitaet ohne Angabe. Yilcay, 05.12.2026: "Hauptsache er funktioniert. Die
 * Dauer ist egal." Deshalb gruendlich, schnell bleibt waehlbar.
 */
export const STANDARD_QUALITAET = 'gruendlich';

/**
 * generation_config je Qualitaet. Gemessen in docs/messungen.md: "low" sah
 * sich ein 14-Minuten-Video gar nicht an (keine Video-Tokens, Antwort aus Titel
 * und Beschreibung), "medium" schon. Deshalb "medium" fuer "schnell". max_output_tokens zaehlt bei
 * Gemini die Denk-Tokens mit, deshalb grosszuegig, sonst wird eine lange
 * Analyse abgeschnitten (Status "incomplete").
 */
export const QUALITAETS_EINSTELLUNG = Object.freeze({
  schnell: Object.freeze({ thinking_level: 'medium', max_output_tokens: 16384 }),
  gruendlich: Object.freeze({ thinking_level: 'high', max_output_tokens: 32768 }),
});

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
const ENDGUELTIG = new Set(['tageslimit', 'grenze0', 'kontingent', 'minutenlimit', 'modell', 'zugriff', 'leer', 'gesperrt']);

/** Fehlerarten, bei denen das naechste Modell eine echte Chance hat. */
const WEITER = new Set(['ueberlastet', 'tageslimit', 'grenze0', 'kontingent', 'minutenlimit', 'modell', 'zugriff']);

/**
 * Nach einer Zeitueberschreitung wird einmal dieses Modell gefragt, weil es
 * gemessen am schnellsten antwortet (14-Minuten-Video: 36 s statt 150 s).
 */
export const SCHNELLSTES_MODELL = 'gemini-3.6-flash';

/** Gesamtfrist je Aufruf ueber alle Modelle, Runden und Pausen. */
export const DEFAULT_GESAMT_MS = 15 * 60 * 1000;

/** Unter dieser Restzeit lohnt kein neuer Versuch mehr. */
const MIN_VERSUCH_MS = 10 * 1000;

/** Hoechstens so viele Gemini-Anfragen laufen gleichzeitig in diesem Prozess. */
export const MAX_PARALLEL = 2;

/** So lange wird ein ueberlastetes Modell in neuen Aufrufen zuerst uebersprungen. */
export const SPERRE_UEBERLASTET_MS = 3 * 60 * 1000;

let clientCache = null;

/**
 * Begrenzt gleichzeitige Anfragen. Wer keinen Platz bekommt, wartet in der
 * Reihenfolge des Eintreffens; ein Abbruch nimmt ihn aus der Schlange.
 */
class Begrenzer {
  constructor(max) {
    this.max = max;
    this.aktiv = 0;
    this.wartend = [];
  }

  get voll() {
    return this.aktiv >= this.max;
  }

  belege(signal) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.aktiv < this.max) {
      this.aktiv += 1;
      return Promise.resolve();
    }
    return new Promise((weiter, abbrechen) => {
      const eintrag = {
        weiter: () => {
          signal?.removeEventListener('abort', ab);
          weiter();
        },
      };
      const ab = () => {
        this.wartend.splice(this.wartend.indexOf(eintrag), 1);
        abbrechen(signal.reason);
      };
      signal?.addEventListener('abort', ab, { once: true });
      this.wartend.push(eintrag);
    });
  }

  gib() {
    const naechster = this.wartend.shift();
    if (naechster) naechster.weiter();
    else this.aktiv -= 1;
  }
}

const begrenzer = new Begrenzer(MAX_PARALLEL);

/**
 * Prozessweite Sperrliste: ein Modell, das gerade nicht kann, wird in neuen
 * Aufrufen uebersprungen, statt es jedes Mal erst zu fragen. Ueberlastung
 * fuer wenige Minuten, Tageslimit bis zur Ruecksetzung, Grenze 0 und ein
 * abgeschaltetes Modell bis zum Neustart des Servers.
 */
const sperren = new Map();

function sperre(modell, art) {
  const bis =
    art === 'ueberlastet'
      ? Date.now() + SPERRE_UEBERLASTET_MS
      : art === 'tageslimit'
      ? naechsteRuecksetzung().getTime()
      : art === 'grenze0' || art === 'modell'
      ? Infinity
      : null;
  if (bis) sperren.set(modell, { art, bis });
}

function sperreVon(modell) {
  const s = sperren.get(modell);
  if (!s) return null;
  if (s.bis <= Date.now()) {
    sperren.delete(modell);
    return null;
  }
  return s;
}

/** Aktuell gesperrte Modelle, fuer die Diagnose. */
export function gesperrteModelle() {
  return [...sperren.keys()]
    .map((m) => [m, sperreVon(m)])
    .filter(([, s]) => s)
    .map(([modell, s]) => ({ modell, art: s.art, bis: Number.isFinite(s.bis) ? new Date(s.bis) : null }));
}

/** Nur fuer Tests. */
export function hebeSperrenAuf() {
  sperren.clear();
}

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
 * @param {object} [p.einstellung]  Ersetzt QUALITAETS_EINSTELLUNG (nur fuer Messungen).
 * @param {boolean} [p.speichern]  store: true, damit Folgefragen moeglich sind.
 * @param {string} [p.vorherige]  Kennung der Interaktion, an die die Frage anschliesst.
 * @param {'youtube'|'instagram'|'lokal'} [p.quelle]  Fuer passende Fehlermeldungen.
 * @param {number} [p.timeoutMs]  Hoechstdauer eines Versuchs.
 * @param {number} [p.gesamtMs]   Hoechstdauer des ganzen Aufrufs.
 * @param {number} [p.fristBis]   Zeitpunkt (ms), bis zu dem alles fertig sein muss; geht gesamtMs vor.
 * @param {AbortSignal} [p.signal]  Abbruch durch den MCP-Client.
 * @param {(text: string) => void} [p.melde]  Kettenereignisse fuer den Fortschritt.
 * @param {object} [p.pausen]   Nur fuer Tests kuerzer als PAUSEN_MS.
 * @param {object} [p.client]   Gemini-Client, sonst holeClient().
 */
export async function frageVideo(p) {
  const fristBis = p.fristBis ?? Date.now() + (p.gesamtMs ?? DEFAULT_GESAMT_MS);
  // Ein Protokoll fuer beide Durchlaeufe, damit der Kopf jeden Versuch zeigt.
  const protokoll = [];
  const erst = await frageKette({ ...p, fristBis, protokoll });
  if (p.vorherige || p.processing !== 'agentic' || videoTokens(erst.usage) !== 0) return erst;

  // Agentic ohne einen einzigen Video-Token: das Modell hat nur Titel oder
  // Beschreibung gelesen. Eine solche Antwort sieht aus wie eine Analyse, ist
  // aber ausgedacht. Grosse Modelle bekommen einen zweiten Versuch mit mehr
  // Denken und der Pflicht zum Ansehen; das Lite-Modell sah im Test auch dann
  // nicht hin, dort gleich ein klarer Fehler.
  const qualitaet = p.qualitaet ?? STANDARD_QUALITAET;
  const nachgeholt = { ersteTokens: erst.tokens, ersteSekunden: erst.sekunden, modell: erst.modellAngefragt };
  if (/lite/i.test(erst.modellAngefragt) || fristBis - Date.now() < MIN_VERSUCH_MS) {
    throw nichtAngesehen({ qualitaet, letzte: erst, protokoll, versuche: 1 });
  }
  (p.melde ?? (() => {}))('Das Modell hat das Video nicht angesehen, frage erneut mit Pflicht zum Ansehen.');
  log(`${erst.modellAngefragt}: keine Video-Tokens im agentic-Modus, wiederhole mit thinking_level high.`);
  protokoll.push({ art: 'marke', text: 'kein Video angesehen, zweiter Durchlauf mit Pflicht zum Ansehen' });
  const einstellung = { ...(p.einstellung ?? QUALITAETS_EINSTELLUNG[qualitaet]), thinking_level: 'high' };
  const zweit = await frageKette({
    ...p,
    fristBis,
    protokoll,
    modell: erst.modellAngefragt,
    einstellung,
    prompt: `${p.prompt}\n\n${PFLICHT_ZUM_ANSEHEN}`,
  });
  if (videoTokens(zweit.usage) === 0) throw nichtAngesehen({ qualitaet, letzte: zweit, protokoll, versuche: 2 });
  return { ...zweit, nachgeholt: { ...nachgeholt, versucht: true } };
}

/**
 * Fehler statt ausgedachter Analyse. Der Rat haengt davon ab, ob schon
 * "gruendlich" lief und ob das Ausweichen auf ein kleines Modell schuld war.
 */
function nichtAngesehen({ qualitaet, letzte, protokoll, versuche }) {
  const modell = letzte.modellAngefragt;
  const ausgewichen = (letzte.uebersprungen ?? []).length > 0 || /lite/i.test(modell);
  const teile = [
    `Gemini hat das Video nicht angesehen: ${modell} lieferte ${versuche === 2 ? 'auch im zweiten Versuch ' : ''}` +
      'keinen einzigen Video-Token, die Antwort waere aus Titel, Beschreibung oder Vorwissen ausgedacht. ' +
      'Deshalb keine Analyse.',
  ];
  if (ausgewichen) {
    teile.push(
      'Die groesseren Modelle waren gerade nicht verfuegbar (siehe Versuche). In einigen Minuten erneut fragen; ' +
        'ueberlastete Modelle sind meist nach wenigen Minuten wieder frei.',
    );
  }
  teile.push(
    qualitaet === 'gruendlich'
      ? 'Alternativ einen Ausschnitt mit "start" und "end" (bis 5 Minuten) waehlen: der statische Modus sieht jedes Bild.'
      : 'Alternativ mit qualitaet "gruendlich" fragen oder einen Ausschnitt mit "start" und "end" (bis 5 Minuten) waehlen.',
  );
  const liste = beschreibeVersuche(protokoll);
  if (liste) teile.push(`Versuche: ${liste}.`);
  return new FehlerGemini(teile.join(' '), 'video_nicht_angesehen');
}

/** Gruende fuer Pausen im Protokoll. */
const PAUSE_GRUND = {
  runde: 'vor der naechsten Runde',
  minute: 'Minutenlimit',
  netz: 'nach Verbindungsabbruch',
  zugriff: 'nach Zugriffsfehler',
};

/**
 * Macht aus dem Protokoll eine Zeile: jeder Versuch mit Ausgang und Dauer,
 * jede Pause, jedes Warten auf einen freien Platz. Leer, wenn es nur einen
 * Versuch ohne Wartezeit gab.
 */
export function beschreibeVersuche(protokoll = []) {
  const versuche = protokoll.filter((e) => e.art === 'versuch');
  if (versuche.length <= 1 && protokoll.length === versuche.length) return '';
  return protokoll
    .map((e) => {
      if (e.art === 'pause') return `Pause ${e.sekunden} s (${PAUSE_GRUND[e.grund] ?? e.grund})`;
      if (e.art === 'platz') return `${e.sekunden} s auf einen freien Platz gewartet`;
      if (e.art === 'marke') return e.text;
      if (e.ergebnis === 'antwort') return `${e.modell} Antwort nach ${e.sekunden} s`;
      if (e.ergebnis === 'timeout') return `${e.modell} keine Antwort, Frist nach ${e.sekunden} s`;
      return `${e.modell} ${e.text} nach ${e.sekunden} s`;
    })
    .join('; ');
}

/** Zusatz fuer den zweiten Versuch, wenn das Video nicht angesehen wurde. */
export const PFLICHT_ZUM_ANSEHEN =
  'Sieh dir das Video selbst an, bevor du antwortest. Titel, Beschreibung oder Vorwissen reichen nicht.';

/**
 * Video-Tokens aus der Werkzeugnutzung. null, wenn die API keine Aufteilung
 * nach Art liefert: dann laesst sich nichts schliessen.
 */
export function videoTokens(usage) {
  const liste = usage?.tool_use_tokens_by_modality;
  if (!Array.isArray(liste)) return null;
  return liste.filter((e) => e?.modality === 'video').reduce((n, e) => n + Number(e.tokens ?? 0), 0);
}

async function frageKette({
  url,
  prompt,
  processing,
  resolution,
  mimeTyp,
  systemAnweisung,
  qualitaet = STANDARD_QUALITAET,
  modell,
  einstellung = QUALITAETS_EINSTELLUNG[qualitaet],
  speichern = false,
  vorherige,
  quelle = 'youtube',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  gesamtMs = DEFAULT_GESAMT_MS,
  fristBis,
  protokoll = [],
  signal,
  melde = () => {},
  pausen = PAUSEN_MS,
  client = holeClient(),
}) {
  const kette = modellKette({ qualitaet, modell });

  const video = { type: 'video', uri: url, processing };
  if (resolution) video.resolution = resolution;
  if (mimeTyp) video.mime_type = mimeTyp;

  // store nur, wenn Folgefragen gewollt sind: sonst muss Google Frage und
  // Antwort nicht aufheben (Entscheidung E3). Eine Folgefrage schickt nur den
  // Text, das Video steckt schon in der gespeicherten Interaktion.
  const anfrage = vorherige
    ? { input: [{ type: 'text', text: prompt }], previous_interaction_id: vorherige, store: true }
    : { input: [video, { type: 'text', text: prompt }], store: Boolean(speichern) };
  if (systemAnweisung) anfrage.system_instruction = systemAnweisung;
  if (einstellung && Object.keys(einstellung).length) anfrage.generation_config = { ...einstellung };

  const ereignis = (text) => {
    log(text);
    melde(text);
  };
  const kontext = {
    url,
    quelle,
    client,
    keyGueltig: undefined,
    signal,
    ereignis,
    timeoutMs,
    pausen,
    frist: fristBis ?? Date.now() + gesamtMs,
    protokoll,
  };

  /** Letzter Ausgang je Modell, in der Reihenfolge des Scheiterns. */
  const zustand = new Map();
  vermerkeSperren(kette, zustand);
  let leerGesehen = false;
  let nachTimeout = false;

  for (let runde = 1; ; runde += 1) {
    const gescheitert = new Set();
    const offen = kette.filter((m) => !ENDGUELTIG.has(zustand.get(m)?.art));

    for (const modellName of offen) {
      const ziel = aliasZiel(modellName);
      if (ziel !== modellName && gescheitert.has(ziel)) {
        zustand.set(modellName, { art: 'alias', ziel });
        continue;
      }

      const versuch = await versucheModell(modellName, anfrage, kontext);

      if (versuch.antwort) {
        const fertig = auswerten(versuch, modellName, zustand, runde, leerGesehen);
        if (fertig) return fertig;
        leerGesehen = true;
        gescheitert.add(modellName).add(aliasZiel(modellName));
        continue;
      }

      const k = versuch.klasse;
      if (k.art === 'timeout' && !nachTimeout) {
        // Ein Versuch lief in die Frist: einmal das schnellste Modell, solange
        // die Gesamtfrist dafuer noch reicht.
        nachTimeout = true;
        zustand.set(modellName, k);
        const schnell = SCHNELLSTES_MODELL;
        if (schnell !== modellName && !ENDGUELTIG.has(zustand.get(schnell)?.art) && restMs(kontext) > MIN_VERSUCH_MS) {
          ereignis(`${modellName} hat nach ${k.sekunden} s nicht geantwortet, versuche ${schnell}.`);
          const zweiter = await versucheModell(schnell, anfrage, kontext);
          if (zweiter.antwort) {
            const fertig = auswerten(zweiter, schnell, zustand, runde, true);
            if (fertig) return fertig;
          } else if (zweiter.klasse.art !== 'timeout') {
            zustand.set(schnell, zweiter.klasse);
          }
        }
      }
      if (!k.weiter) {
        throw uebersetzeFehler(k.fehler, { ...kontext, sekunden: k.sekunden, art: k.art, gesamtfrist: k.gesamtfrist });
      }
      zustand.set(modellName, k);
      sperre(modellName, k.art);
      gescheitert.add(modellName).add(aliasZiel(modellName));
      ereignis(`${modellName}: ${beschreibe(k).text}.`);
    }

    const ueberlastet = offen.filter((m) => zustand.get(m)?.art === 'ueberlastet');
    const pause = pausen.runden[runde - 1];
    if (!ueberlastet.length || runde > pausen.runden.length) {
      throw ketteErschoepft(zustand, runde, kontext);
    }
    if (restMs(kontext) < pause + MIN_VERSUCH_MS) {
      throw ketteErschoepft(zustand, runde, kontext, 'Die Gesamtfrist reicht fuer keine weitere Runde.');
    }

    ereignis(
      `Runde ${runde} ohne Antwort, ueberlastet: ${ueberlastet.join(', ')}. ` +
        `Naechste Runde in ${Math.round(pause / 1000)} s.`,
    );
    protokoll.push({ art: 'pause', grund: 'runde', sekunden: Math.round(pause / 1000) });
    try {
      await warte(pause, undefined, { signal });
    } catch {
      throw abgebrochen();
    }
  }

  /**
   * Prueft eine Antwort. Liefert das Ergebnis, oder null bei der ersten leeren
   * Antwort (dann kommt das naechste Modell dran); die zweite wirft.
   */
  function auswerten({ antwort, sekunden }, modellName, zustandJetzt, runde, leerSchon) {
    merkeAlias(modellName, antwort.model);
    sperren.delete(modellName);
    const text = leseAntworttext(antwort);
    if (!text) {
      if (leerSchon) throw leereAntwort(antwort);
      zustandJetzt.set(modellName, { art: 'leer', status: antwort.status, fehler: antwort.errors });
      ereignis(`${modellName} hat eine leere Antwort geliefert, versuche das naechste Modell.`);
      return null;
    }
    return ergebnis({
      antwort,
      text,
      modellName,
      sekunden,
      zustand: zustandJetzt,
      runde,
      gespeichert: anfrage.store,
      versuche: protokoll,
    });
  }
}

/**
 * Traegt prozessweit gesperrte Modelle als uebersprungen ein. Sind alle
 * gesperrt, bekommen die nur ueberlasteten trotzdem eine Chance: besser ein
 * Versuch als gar keiner.
 */
function vermerkeSperren(kette, zustand) {
  const aktiv = kette.map((m) => [m, sperreVon(m)]).filter(([, s]) => s);
  const alle = aktiv.length === kette.length;
  for (const [m, s] of aktiv) {
    if (alle && s.art === 'ueberlastet') continue;
    zustand.set(m, { art: 'gesperrt', grund: s.art, bis: s.bis });
  }
}

/**
 * Fragt ein Modell. Wiederholt selbst nur in drei Faellen: kurzer
 * Netzabbruch (einmal), Minutenlimit (einmal nach der von Google genannten
 * Wartezeit) und 401/403 bei nachweislich gueltigem Key (einmal). Wirft nur
 * bei Abbruch, sonst liefert es Antwort oder Fehlerklasse samt Laufzeit.
 */
async function versucheModell(modellName, anfrage, kontext) {
  const { client, signal, pausen, ereignis, protokoll } = kontext;
  const schon = new Set();
  for (;;) {
    const rest = restMs(kontext);
    if (rest < MIN_VERSUCH_MS) {
      return { klasse: { art: 'timeout', weiter: false, sekunden: 0, gesamtfrist: true } };
    }
    const frist = AbortSignal.timeout(Math.min(kontext.timeoutMs, rest));
    const versuchSignal = signal ? AbortSignal.any([signal, frist]) : frist;

    const beginn = Date.now();
    try {
      if (begrenzer.voll) ereignis(`Wartet auf einen freien Platz, ${MAX_PARALLEL} Gemini-Anfragen laufen schon.`);
      await begrenzer.belege(versuchSignal);
    } catch {
      if (signal?.aborted) throw abgebrochen();
      return { klasse: { art: 'timeout', weiter: false, sekunden: sekundenSeit(beginn) } };
    }
    const platz = sekundenSeit(beginn);
    if (platz >= 1) protokoll.push({ art: 'platz', sekunden: platz });
    const anfrageBeginn = Date.now();

    let antwort;
    let fehler;
    try {
      ereignis(`Frage ${modellName}.`);
      antwort = await client.interactions.create(
        { model: modellName, ...anfrage },
        {
          // Ein eigenes Signal schaltet timeout_ms im SDK ab, die Frist
          // steckt deshalb im Signal selbst.
          signal: versuchSignal,
          // Die SDK-eigenen Wiederholungen muessen aus: sie fragen dasselbe
          // Modell mehrfach, bevor die Kette ueberhaupt weiterschaltet.
          retries: { strategy: 'none' },
        },
      );
    } catch (f) {
      fehler = f;
    } finally {
      // Vor jeder Wartezeit freigeben, damit andere Aufrufe nicht blockieren.
      begrenzer.gib();
    }
    if (antwort) {
      protokoll.push({ art: 'versuch', modell: modellName, ergebnis: 'antwort', sekunden: sekundenSeit(anfrageBeginn) });
      return { antwort, sekunden: sekundenSeit(beginn) };
    }

    if (signal?.aborted) throw abgebrochen();
    const sekunden = sekundenSeit(beginn);
    const k = frist.aborted
      ? { art: 'timeout', status: null, fehler, sekunden }
      : { ...klassifiziere(fehler), fehler, sekunden };
    protokoll.push({
      art: 'versuch',
      modell: modellName,
      ergebnis: k.art,
      text: beschreibe(k).text,
      sekunden: sekundenSeit(anfrageBeginn),
    });

    if (k.art === 'netz') {
      const text = `${modellName}: Verbindung nach ${sekunden} s abgebrochen (${ursachenCode(fehler)}), neuer Versuch.`;
      if (await wiederholeNach('netz', pausen.netz, text)) continue;
    }
    if (k.art === 'minutenlimit') {
      const ms = Math.min(k.warteMs ?? pausen.minuteMax, pausen.minuteMax);
      const text = `${modellName}: Minutenlimit erreicht, neuer Versuch in ${Math.round(ms / 1000)} s.`;
      if (await wiederholeNach('minute', ms, text)) continue;
    }
    if (k.art === 'zugriff') {
      if (kontext.keyGueltig === undefined) kontext.keyGueltig = await pruefeKey(client);
      if (kontext.keyGueltig !== true) return { klasse: { ...k, weiter: false } };
      if (await wiederholeNach('zugriff', pausen.zugriff)) continue;
    }
    return { klasse: { ...k, weiter: WEITER.has(k.art) } };
  }

  /** Wartet einmal je Art und meldet true, wenn ein neuer Versuch lohnt. */
  async function wiederholeNach(art, ms, text) {
    if (schon.has(art) || restMs(kontext) < ms + MIN_VERSUCH_MS) return false;
    schon.add(art);
    if (text) ereignis(text);
    protokoll.push({ art: 'pause', grund: art, sekunden: Math.round(ms / 1000) });
    try {
      await warte(ms, undefined, { signal });
    } catch {
      throw abgebrochen();
    }
    return true;
  }
}

function restMs(kontext) {
  return kontext.frist - Date.now();
}

function abgebrochen() {
  return new FehlerGemini('Die Analyse wurde abgebrochen, bevor Gemini geantwortet hat.', 'abgebrochen');
}

function ergebnis({ antwort, text, modellName, sekunden, zustand, runde, gespeichert = false, versuche = [] }) {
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
    // Alles, was in diesem Aufruf vor der Antwort nicht geklappt hat.
    uebersprungen: [...zustand]
      .filter(([m]) => m !== modellName)
      .map(([m, k]) => ({ modell: m, ...beschreibe(k) })),
    runden: runde,
    versuche,
    // Nur gespeicherte Interaktionen lassen sich fuer Folgefragen nutzen.
    interaktionId: gespeichert && typeof antwort.id === 'string' ? antwort.id : null,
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
export function modellKette({ qualitaet = STANDARD_QUALITAET, modell } = {}) {
  const basis = KETTEN[qualitaet] ?? KETTEN[STANDARD_QUALITAET];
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

/** Bekannte und in diesem Prozess erkannte Aliasse, getrennt. */
export function alleAliasse() {
  return { bekannt: { ...BEKANNTE_ALIASSE }, erkannt: Object.fromEntries(erkannteAliasse) };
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
    return { art: /\b(files?|video|uri|interactions?)\b/i.test(text) ? 'abgelehnt' : 'modell', status };
  }
  if (status === 400 && /\bmodels?\b/i.test(text) && !/\b(video|files?|uri|offset|processing|interactions?)\b/i.test(text)) {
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
    case 'timeout':
      return { art: k.art, text: `keine Antwort nach ${k.sekunden ?? '?'} s` };
    case 'gesperrt': {
      const bis = Number.isFinite(k.bis)
        ? `bis ${new Date(k.bis).toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' })} Uhr`
        : 'bis zum Neustart des Servers';
      return { art: k.art, text: `${beschreibe({ art: k.grund }).text}, in diesem Server gesperrt ${bis}` };
    }
    default:
      return { art: k?.art ?? 'unbekannt', text: http ?? 'unbekannt' };
  }
}

function ketteErschoepft(zustand, runden, { url, quelle, protokoll }, zusatz) {
  const eintraege = [...zustand];
  const echte = eintraege.filter(([, k]) => k.art !== 'alias');

  // Lauter 403 bei gueltigem Key: das liegt am Video, nicht an den Modellen.
  if (echte.length && echte.every(([, k]) => k.art === 'zugriff')) {
    return videoFehler(quelle, url, fehlerText(echte.at(-1)[1].fehler), echte.at(-1)[1].fehler, true);
  }

  const liste = eintraege.map(([m, k]) => `${m}: ${beschreibe(k).text}`).join('; ');
  const teile = [`Kein Modell der Kette hat geantwortet (${runden} ${runden === 1 ? 'Runde' : 'Runden'}). ${liste}.`];
  if (zusatz) teile.push(zusatz);
  const versuche = beschreibeVersuche(protokoll);
  if (versuche) teile.push(`Versuche: ${versuche}.`);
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
  // output_text bildet das SDK aus dem Text nach dem letzten Verarbeitungs-
  // schritt. Zwischentexte des Modells vor einem processing_call ("ich sehe
  // mir 0:30 an") gehoeren nicht zur Antwort.
  if (typeof antwort?.output_text === 'string' && antwort.output_text.trim()) {
    return antwort.output_text.trim();
  }

  const steps = Array.isArray(antwort?.steps) ? antwort.steps : [];
  const letzterSchritt = steps.findLastIndex((s) => s?.type && s.type !== 'model_output' && s.type !== 'thought');
  const nachLetztem = textAusSteps(steps.slice(letzterSchritt + 1).filter((s) => s?.type === 'model_output'));
  if (nachLetztem) return nachLetztem;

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
export function uebersetzeFehler(
  fehler,
  { url = '', quelle = 'youtube', keyGueltig = null, sekunden = null, art: vorgabe, gesamtfrist = false } = {},
) {
  const status = statusVon(fehler);
  const roh = fehlerText(fehler);
  const art = vorgabe ?? klassifiziere(fehler).art;

  if (art === 'abbruch') {
    return new FehlerGemini('Die Analyse wurde abgebrochen, bevor Gemini geantwortet hat.', 'abgebrochen', fehler);
  }
  if (art === 'timeout' && gesamtfrist) {
    return new FehlerGemini(
      'Die Gesamtfrist fuer diesen Aufruf ist abgelaufen (GEMINI_GESAMT_TIMEOUT_MS, Standard 15 Minuten). ' +
        'Grenze die Analyse mit "start"/"end" auf einen Ausschnitt ein oder versuche es spaeter erneut.',
      'timeout',
      fehler,
    );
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
