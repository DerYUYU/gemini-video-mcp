/**
 * Plattformerkennung. Entscheidet, ob eine URL ueber den nativen YouTube-Pfad
 * laeuft (Gemini holt sich das Video selbst) oder ueber den Instagram-Pfad
 * (herunterladen, hochladen, analysieren) oder ob es ein lokaler Dateipfad ist
 * (hochladen, bei Folgefragen wiederverwenden).
 *
 * Alles andere wird abgelehnt. TikTok ist bewusst nicht dabei, obwohl yt-dlp
 * es koennte.
 */

import { pruefeYoutubeUrl, YOUTUBE_HOSTS, FehlerUrl } from './youtube.js';
import { istLokalerPfad, istRelativerPfad, absoluterPfad, pruefeLokaleDatei } from './lokal.js';
import { bereinigeEingabe } from './hilfen.js';

const INSTAGRAM_HOSTS = new Set([
  'instagram.com', 'www.instagram.com', 'm.instagram.com', 'ddinstagram.com',
  'instagr.am', 'www.instagr.am',
]);

/** Bekannter Host ohne "https://" davor, etwa "youtu.be/ID" oder "instagram.com/reel/ID". */
function ohneSchema(text) {
  const host = text.split(/[/?#]/, 1)[0].toLowerCase();
  return YOUTUBE_HOSTS.has(host) || INSTAGRAM_HOSTS.has(host);
}

/**
 * Beitragsarten, die ein Video enthalten koennen.
 *
 * Bewusst bis zum Ende verankert: der Pfad wandert als Argument an yt-dlp,
 * deshalb darf hier nichts durchrutschen, was ueber Beitragsart und Kennung
 * hinausgeht.
 */
const INSTAGRAM_PFADE =
  /^\/(?:([A-Za-z0-9._]{1,60})\/)?(reel|reels|p|tv)\/([A-Za-z0-9_-]{1,64})$/;

/**
 * Geteilte Links: /share/KENNUNG, /share/reel/KENNUNG, /share/p/KENNUNG. Die
 * Kennung ist eine Weiterleitung, nicht die Beitragskennung.
 */
const INSTAGRAM_SHARE = /^\/share\/(?:(reel|p)\/)?([A-Za-z0-9_-]{1,64})$/;

/**
 * Bestimmt Plattform und normalisierte URL.
 *
 * @param {string} eingabe
 * @returns {{plattform: 'youtube'|'instagram'|'lokal', url: string, art?: string, zeitInUrl?: string|null, datei?: object}}
 */
export function erkenneQuelle(eingabe) {
  if (typeof eingabe !== 'string' || bereinigeEingabe(eingabe) === '') {
    throw new FehlerUrl('Es wurde keine URL uebergeben.');
  }
  let roh = bereinigeEingabe(eingabe);

  // Vor dem URL-Parser: "C:\..." wuerde dort sonst als Protokoll "c:" gelesen.
  if (istLokalerPfad(roh)) {
    return { plattform: 'lokal', ...pruefeLokaleDatei(roh) };
  }
  if (ohneSchema(roh)) roh = `https://${roh}`;
  else if (istRelativerPfad(roh)) absoluterPfad(roh); // wirft mit klarer Meldung

  let u;
  try {
    u = new URL(roh);
  } catch {
    throw new FehlerUrl(`"${roh}" ist keine gueltige URL.`);
  }

  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new FehlerUrl(`Nicht unterstuetztes Protokoll "${u.protocol}". Erwartet wird http(s).`);
  }

  const host = u.hostname.toLowerCase();

  if (YOUTUBE_HOSTS.has(host)) {
    return { plattform: 'youtube', ...pruefeYoutubeUrl(roh) };
  }

  if (INSTAGRAM_HOSTS.has(host)) {
    return { plattform: 'instagram', ...pruefeInstagramUrl(u, roh) };
  }

  throw new FehlerUrl(
    `"${u.hostname}" wird nicht unterstuetzt. Dieser Server analysiert oeffentliche Videos von ` +
      'YouTube und Instagram (Reels und Video-Beitraege) sowie eigene Videodateien per ' +
      'vollstaendigem lokalem Pfad. Andere Plattformen, auch TikTok, sind bewusst nicht vorgesehen.',
  );
}

/**
 * Prueft eine Instagram-URL und gibt sie aufgeraeumt zurueck.
 *
 * Query-Parameter fliegen raus: Instagram haengt Tracking-Parameter an, die
 * yt-dlp nicht braucht. Geteilte Links (`art: 'share'`) loest
 * `loeseInstagramShareAuf` spaeter ueber die Weiterleitung auf.
 */
export function pruefeInstagramUrl(u, roh) {
  const pfad = u.pathname.replace(/\/+$/, '');

  const geteilt = pfad.match(INSTAGRAM_SHARE);
  if (geteilt) {
    const [, unterart, id] = geteilt;
    return { url: `https://www.instagram.com/share/${unterart ? `${unterart}/` : ''}${id}/`, id, art: 'share' };
  }

  const treffer = pfad.match(INSTAGRAM_PFADE);

  if (!treffer) {
    throw new FehlerUrl(
      `Aus "${roh}" laesst sich kein Instagram-Beitrag lesen. Unterstuetzt werden Reels und ` +
        'Video-Beitraege, also Links der Form /reel/..., /reels/..., /p/... oder /tv/.... ' +
        'Profilseiten, Stories und Suchergebnisse sind nicht analysierbar.',
    );
  }

  const [, , art, id] = treffer;

  // Die URL wird aus den geprueften Bestandteilen neu zusammengesetzt, statt
  // den Pfad der Eingabe zu uebernehmen. Tracking-Parameter fallen damit weg.
  return { url: `https://www.instagram.com/${art}/${id}/`, id, art };
}

/**
 * Loest einen geteilten Link (/share/...) ueber die Weiterleitung auf, ohne
 * ihr zu folgen. Das Ziel muss wieder ein Beitrag nach demselben Muster sein,
 * sonst (Login-Seite, Fehler, Zeitueberschreitung) bleibt der Link unveraendert
 * und yt-dlp versucht es selbst.
 *
 * @param {string} url  Bereits gepruefte share-URL.
 * @param {{fetchFn?: typeof fetch, timeoutMs?: number, signal?: AbortSignal}} [opt]
 * @returns {Promise<string>}
 */
export async function loeseInstagramShareAuf(url, { fetchFn = fetch, timeoutMs = 5000, signal } = {}) {
  try {
    const frist = AbortSignal.timeout(timeoutMs);
    const antwort = await fetchFn(url, {
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, frist]) : frist,
    });
    await antwort.body?.cancel?.().catch(() => {});
    const ziel = antwort.headers.get('location');
    if (antwort.status < 300 || antwort.status >= 400 || !ziel) return url;
    const u = new URL(ziel, url);
    if (!INSTAGRAM_HOSTS.has(u.hostname.toLowerCase())) return url;
    const beitrag = pruefeInstagramUrl(u, ziel);
    return beitrag.art === 'share' ? url : beitrag.url;
  } catch {
    return url;
  }
}

export { FehlerUrl };
