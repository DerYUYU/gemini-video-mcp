/**
 * Zeitangaben-Parsing fuer Video-Ausschnitte.
 *
 * Akzeptiert vom Nutzer bewusst mehrere Schreibweisen. Die Gemini-API selbst
 * erwartet in `processing.start_offset` / `end_offset` ausschliesslich einen
 * String in Sekunden mit `s`-Suffix (z. B. "750s") -- rohe Millisekunden-Zahlen
 * quittiert sie mit 400 "Invalid input at 'input[0].processing'".
 * Deshalb wird hier alles auf Sekunden normalisiert.
 */

/** Maximal plausible Videolaenge in Sekunden (24 h) -- Schutz vor Tippfehlern. */
const MAX_SEKUNDEN = 24 * 60 * 60;

/**
 * Wandelt eine Zeitangabe in Sekunden um.
 *
 * Unterstuetzte Formate:
 *   - Zahl oder Ziffern-String          -> Sekunden    (750, "750", "12.5")
 *   - "90s" / "1.5s"                    -> Sekunden
 *   - "1m30s", "2h", "1h2m3s"           -> Stunden, Minuten, Sekunden
 *   - "mm:ss" oder "hh:mm:ss"           -> Zeitcode    ("12:30", "100:00", "1:02:30")
 *
 * Eine Zahl ohne Einheit galt frueher als Millisekunden. Seit Version 0.2.0
 * ist sie Sekunden, weil "90" als 0,09 s niemand meint (Entscheidung E2).
 *
 * @param {number|string|null|undefined} wert
 * @param {string} feldname Fuer die Fehlermeldung.
 * @returns {number|null} Sekunden, oder null wenn nichts angegeben war.
 */
export function parseZeit(wert, feldname) {
  if (wert === null || wert === undefined || wert === '') return null;

  let sekunden = null;

  if (typeof wert === 'number') {
    sekunden = wert;
  } else if (typeof wert === 'string') {
    sekunden = ausText(wert.trim());
  }

  if (sekunden === null || !Number.isFinite(sekunden) || sekunden < 0 || sekunden > MAX_SEKUNDEN) {
    throw new FehlerZeit(feldname, wert);
  }
  return Math.round(sekunden * 1000) / 1000;
}

const ZAHL = /^\d+(?:\.\d+)?$/;
const EINHEITEN = /^(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+(?:\.\d+)?)\s*s)?$/i;
const ZEITCODE = /^(?:(\d+):)?(\d+):(\d{1,2}(?:\.\d+)?)$/;

/** Text -> Sekunden, oder null wenn das Format nicht passt. */
function ausText(text) {
  if (ZAHL.test(text)) return Number(text);

  const einheit = text.match(EINHEITEN);
  if (einheit && (einheit[1] || einheit[2] || einheit[3])) {
    const [, h = 0, m = 0, s = 0] = einheit;
    return Number(h) * 3600 + Number(m) * 60 + Number(s);
  }

  const code = text.match(ZEITCODE);
  if (code) {
    const [, h, m, s] = code;
    // Sekunden immer unter 60; Minuten nur unter 60, wenn Stunden davor stehen.
    if (Number(s) >= 60 || (h !== undefined && Number(m) >= 60)) return null;
    return Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s);
  }

  return null;
}

/** Formatiert Sekunden fuer die Gemini-API: 750 -> "750s". */
export function alsOffset(sekunden) {
  return `${sekunden}s`;
}

/** Formatiert Sekunden menschenlesbar: 750 -> "12:30". */
export function alsZeitcode(sekunden) {
  const gesamt = Math.floor(sekunden);
  const h = Math.floor(gesamt / 3600);
  const m = Math.floor((gesamt % 3600) / 60);
  const s = gesamt % 60;
  const zz = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${zz(m)}:${zz(s)}` : `${m}:${zz(s)}`;
}

class FehlerZeit extends Error {
  constructor(feldname, wert) {
    super(
      `Ungueltige Zeitangabe fuer "${feldname}": ${JSON.stringify(wert)}. ` +
        'Erlaubt sind "12:30", "1:02:30", "100:00", "1m30s", "750s" oder Sekunden als Zahl (750).',
    );
    this.name = 'FehlerZeit';
    this.istNutzerfehler = true;
  }
}
