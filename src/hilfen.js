/**
 * Kleine Helfer, die mehrere Module brauchen. Bewusst ohne Abhaengigkeiten.
 */

/**
 * Liest eine positive Zahl aus einer Umgebungsvariable, sonst der Standard.
 *
 * @param {string} name
 * @param {number} standard
 */
export function zahlAusUmgebung(name, standard) {
  const wert = Number(process.env[name]?.trim());
  return Number.isFinite(wert) && wert > 0 ? wert : standard;
}

/**
 * Entfernt Leerraum und umschliessende Zeichen, die beim Kopieren mitkommen:
 * "...", '...', <...> und `...`. "Als Pfad kopieren" im Explorer setzt zum
 * Beispiel doppelte Anfuehrungszeichen.
 *
 * @param {unknown} eingabe
 */
export function bereinigeEingabe(eingabe) {
  let text = String(eingabe ?? '').trim();
  for (;;) {
    const treffer = text.match(/^"(.*)"$|^'(.*)'$|^<(.*)>$|^`(.*)`$/s);
    if (!treffer) return text;
    text = (treffer[1] ?? treffer[2] ?? treffer[3] ?? treffer[4]).trim();
  }
}

/**
 * Text oder Fehler einzeilig und auf `max` Zeichen gekuerzt, fuer Meldungen.
 *
 * @param {unknown} wert
 * @param {number} [max]
 */
export function kurz(wert, max = 400) {
  const text = String(wert instanceof Error ? wert.message : wert ?? 'unbekannter Fehler').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}...` : text;
}
