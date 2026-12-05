/** Validierung von YouTube-URLs. Gemini akzeptiert nur oeffentliche Videos. */

export const YOUTUBE_HOSTS = new Set([
  'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
  'youtu.be', 'www.youtu.be', 'youtube-nocookie.com', 'www.youtube-nocookie.com',
]);

/**
 * Prueft die URL und gibt eine normalisierte watch-URL zurueck. Eine
 * Zeitmarke (t= oder start=) wird nicht uebernommen, sondern als
 * `zeitInUrl` gemeldet, damit der Aufrufer darauf hinweisen kann.
 * @param {string} eingabe
 * @returns {{url: string, zeitInUrl: string|null}}
 */
export function pruefeYoutubeUrl(eingabe) {
  if (typeof eingabe !== 'string' || eingabe.trim() === '') {
    throw new FehlerUrl('Es wurde keine URL uebergeben.');
  }
  const roh = eingabe.trim();

  let u;
  try {
    u = new URL(roh);
  } catch {
    throw new FehlerUrl(`"${roh}" ist keine gueltige URL.`);
  }

  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new FehlerUrl(`Nicht unterstuetztes Protokoll "${u.protocol}". Erwartet wird http(s).`);
  }
  if (!YOUTUBE_HOSTS.has(u.hostname.toLowerCase())) {
    throw new FehlerUrl(
      `"${u.hostname}" ist kein YouTube-Host. Dieser Server analysiert ausschliesslich oeffentliche YouTube-Videos.`,
    );
  }
  if (/^\/clip\//.test(u.pathname)) {
    throw new FehlerUrl(
      'YouTube-Clips haben eine eigene Kennung, aus der sich das Video nicht ablesen laesst. Bitte ' +
        'die URL des ganzen Videos nehmen und den Ausschnitt mit "start" und "end" angeben.',
    );
  }

  const id = videoId(u);
  if (!id) {
    throw new FehlerUrl(
      `Aus "${roh}" laesst sich keine Video-ID lesen. Erwartet wird z. B. https://www.youtube.com/watch?v=VIDEOID`,
    );
  }

  const zeitInUrl = u.searchParams.get('t') ?? u.searchParams.get('start');
  return { url: `https://www.youtube.com/watch?v=${id}`, zeitInUrl: zeitInUrl?.trim() || null };
}

function videoId(u) {
  const gueltig = (v) => (typeof v === 'string' && /^[A-Za-z0-9_-]{11}$/.test(v) ? v : null);

  if (u.hostname.toLowerCase().endsWith('youtu.be')) {
    return gueltig(u.pathname.slice(1).split('/')[0]);
  }
  const pfad = u.pathname.replace(/\/+$/, '');
  if (pfad === '/watch') return gueltig(u.searchParams.get('v'));

  const treffer = pfad.match(/^\/(shorts|live|embed|v)\/([^/]+)/);
  if (treffer) return gueltig(treffer[2]);

  return null;
}

/**
 * Holt den Videotitel ueber oEmbed, ohne Key und ohne Kontingent. Best effort
 * mit kurzer Frist: liefert null statt zu werfen.
 *
 * @param {string} url  Normalisierte watch-URL.
 * @param {{timeoutMs?: number}} [opt]
 * @returns {Promise<string|null>}
 */
export async function holeYoutubeTitel(url, { timeoutMs = 3000 } = {}) {
  try {
    const antwort = await fetch(
      `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`,
      { signal: AbortSignal.timeout(timeoutMs) },
    );
    if (!antwort.ok) return null;
    const titel = (await antwort.json())?.title;
    if (typeof titel !== 'string') return null;
    const sauber = titel.replace(/\s+/g, ' ').trim();
    return sauber ? sauber.slice(0, 200) : null;
  } catch {
    return null;
  }
}

export class FehlerUrl extends Error {
  constructor(nachricht) {
    super(nachricht);
    this.name = 'FehlerUrl';
    this.istNutzerfehler = true;
  }
}
