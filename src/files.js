/**
 * Gemini Files API: hochladen, auf die Verarbeitung warten, wieder loeschen.
 *
 * Noetig fuer den Instagram-Pfad und fuer lokale Dateien. YouTube-Videos holt
 * sich Gemini selbst ueber die URI, dort wird nichts hochgeladen.
 */

import { setTimeout as warte } from 'node:timers/promises';
import { holeClient, FehlerGemini } from './gemini.js';

/** Wie lange auf den Zustand ACTIVE gewartet wird. */
export const VERARBEITUNG_TIMEOUT_MS = 5 * 60 * 1000;

/** Abstand zwischen zwei Zustandsabfragen. */
const ABFRAGE_ABSTAND_MS = 2000;

/** So oft wird eine gescheiterte Zustandsabfrage versucht, bevor sie zaehlt. */
const ABFRAGE_VERSUCHE = 3;

/**
 * Laedt eine lokale Videodatei hoch und wartet, bis Gemini sie verarbeitet hat.
 *
 * Das Warten ist nicht optional: direkt nach dem Upload steht die Datei auf
 * PROCESSING, und eine Analyse in diesem Zustand schlaegt fehl.
 *
 * @param {string} pfad
 * @param {string} mimeTyp
 * @param {string} [anzeigename]
 * @param {object} [opt]
 * @param {number} [opt.timeoutMs]  Wartezeit auf ACTIVE, sonst UPLOAD_TIMEOUT_MS bzw. 5 Minuten.
 * @param {object} [opt.client]     Gemini-Client, sonst holeClient().
 * @param {AbortSignal} [opt.signal]  Bricht Upload und Warten ab.
 * @param {(name: string) => void} [opt.nachUpload]  Bekommt den Dateinamen sofort nach dem
 *   Upload, damit der Aufrufer auch dann aufraeumen kann, wenn das Warten scheitert.
 * @returns {Promise<{name: string, uri: string, mimeTyp: string}>}
 */
export async function ladeHoch(
  pfad,
  mimeTyp,
  anzeigename,
  { timeoutMs = verarbeitungTimeout(), client = holeClient(), signal, nachUpload } = {},
) {
  let datei;
  try {
    datei = await client.files.upload({
      file: pfad,
      config: { mimeType: mimeTyp, displayName: anzeigename, ...(signal && { abortSignal: signal }) },
    });
  } catch (fehler) {
    if (signal?.aborted) throw abgebrochen();
    throw new FehlerGemini(
      'Der Upload des Videos zur Gemini Files API ist fehlgeschlagen: ' +
        `${kurz(fehler)}. Bei grossen Dateien oder wackeliger Verbindung lohnt ein zweiter Versuch.`,
      'upload_fehlgeschlagen',
      fehler,
    );
  }

  if (!datei?.name) {
    throw new FehlerGemini(
      'Die Files API hat den Upload bestaetigt, aber keinen Dateinamen zurueckgegeben.',
      'upload_unvollstaendig',
    );
  }
  nachUpload?.(datei.name);

  const fertig = await warteAufAktiv(client, datei, timeoutMs, { signal });

  if (!fertig.uri) {
    // Die Datei existiert bei Google, ist aber unbrauchbar, weg damit.
    await loescheDatei(fertig.name, client);
    throw new FehlerGemini(
      'Die hochgeladene Datei hat keine URI erhalten und laesst sich nicht analysieren.',
      'upload_unvollstaendig',
    );
  }

  return { name: fertig.name, uri: fertig.uri, mimeTyp: fertig.mimeType || mimeTyp };
}

/**
 * Fragt den Zustand ab, bis die Datei ACTIVE ist. Eine einzelne gescheiterte
 * Abfrage bricht nicht ab, erst drei in Folge.
 *
 * @param {object} client
 * @param {object} datei
 * @param {number} [timeoutMs]
 * @param {{signal?: AbortSignal, loeschenBeiFehler?: boolean, abstandMs?: number}} [opt]
 *   `loeschenBeiFehler: false`, wenn die Datei womoeglich ein anderer Prozess hochlaedt: dann
 *   wird nur gewartet. `abstandMs` nur fuer Tests.
 */
export async function warteAufAktiv(
  client,
  datei,
  timeoutMs = verarbeitungTimeout(),
  { signal, loeschenBeiFehler = true, abstandMs = ABFRAGE_ABSTAND_MS } = {},
) {
  const bis = Date.now() + timeoutMs;
  let aktuell = datei;
  const aufraeumen = () => (loeschenBeiFehler ? loescheDatei(aktuell.name, client) : Promise.resolve(false));

  while (aktuell?.state === 'PROCESSING' || aktuell?.state === 'STATE_UNSPECIFIED') {
    if (Date.now() > bis) {
      await aufraeumen();
      throw new FehlerGemini(
        `Gemini hat das Video nicht innerhalb von ${Math.round(timeoutMs / 1000)} ` +
          'Sekunden verarbeitet. Bei langen Videos kann das vorkommen, erneut versuchen oder ' +
          'ein kuerzeres Video waehlen.',
        'verarbeitung_timeout',
      );
    }

    aktuell = await frageZustand(client, aktuell.name, signal, abstandMs);
  }

  if (aktuell?.state === 'FAILED') {
    const grund = aktuell?.error?.message ? ` Meldung: ${aktuell.error.message}` : '';
    await aufraeumen();
    throw new FehlerGemini(
      `Gemini konnte das hochgeladene Video nicht verarbeiten.${grund} Moeglicherweise ist die ` +
        'Datei beschaedigt oder das Format wird nicht unterstuetzt.',
      'verarbeitung_fehlgeschlagen',
    );
  }

  return aktuell;
}

async function frageZustand(client, name, signal, abstandMs) {
  for (let versuch = 1; ; versuch += 1) {
    try {
      await warte(abstandMs, undefined, { signal });
    } catch {
      throw abgebrochen();
    }
    try {
      return await client.files.get({ name });
    } catch (fehler) {
      if (versuch >= ABFRAGE_VERSUCHE) {
        throw new FehlerGemini(
          `Der Verarbeitungszustand des Videos liess sich nicht abfragen: ${kurz(fehler)}`,
          'zustand_unbekannt',
          fehler,
        );
      }
    }
  }
}

/**
 * Loescht eine hochgeladene Datei bei Google. Wirft nie.
 *
 * Aufraeumen darf den eigentlichen Fehler nicht ueberdecken, und eine
 * vergessene Datei verfaellt ohnehin nach 48 Stunden.
 *
 * @returns {Promise<boolean>} true, wenn geloescht wurde.
 */
export async function loescheDatei(name, client) {
  if (!name) return false;
  try {
    await (client ?? holeClient()).files.delete({ name });
    return true;
  } catch {
    return false;
  }
}

/**
 * Loescht Kopien mit diesem Anzeigenamen-Praefix, die aelter als `alterMs`
 * sind. Fuer das Aufraeumen beim Start: ein abgestuerzter Lauf hinterlaesst
 * Instagram-Kopien, die sonst 48 Stunden liegen bleiben. Wirft nie.
 *
 * @returns {Promise<number>} Anzahl geloeschter Dateien.
 */
export async function loescheAlteKopien({ praefix = 'instagram-', alterMs = 60 * 60 * 1000, client } = {}) {
  let geloescht = 0;
  try {
    client ??= holeClient();
    for await (const f of await client.files.list({ config: { pageSize: 100 } })) {
      if (!f?.displayName?.startsWith(praefix)) continue;
      const erstellt = Date.parse(f.createTime ?? '');
      if (!Number.isFinite(erstellt) || Date.now() - erstellt < alterMs) continue;
      if (await loescheDatei(f.name, client)) geloescht += 1;
    }
  } catch {
    // Kein Key oder Liste nicht abrufbar: beim naechsten Start erneut.
  }
  return geloescht;
}

/** Nur fuer Tests: prueft, ob eine Datei bei Google noch existiert. */
export async function existiertDatei(name, client) {
  try {
    const d = await (client ?? holeClient()).files.get({ name });
    return Boolean(d?.name);
  } catch {
    return false;
  }
}

function abgebrochen() {
  return new FehlerGemini('Der Upload wurde abgebrochen.', 'abgebrochen');
}

function verarbeitungTimeout() {
  const wert = Number(process.env.UPLOAD_TIMEOUT_MS?.trim());
  return Number.isFinite(wert) && wert > 0 ? wert : VERARBEITUNG_TIMEOUT_MS;
}

function kurz(fehler) {
  const text = String(fehler?.message ?? fehler ?? 'unbekannter Fehler').replace(/\s+/g, ' ').trim();
  return text.length > 300 ? `${text.slice(0, 300)}...` : text;
}
