/**
 * Download von Instagram-Videos ueber yt-dlp.
 *
 * Gemini kann sich Instagram-Videos nicht selbst holen, anders als YouTube,
 * wo die URI direkt uebergeben wird. Deshalb der Umweg ueber eine lokale
 * Datei.
 *
 * Bewusst ohne jedes Cookie-, Session- oder Login-Handling: nur oeffentlich
 * abrufbare Beitraege. Private Accounts und Stories sind kein Fehler, sondern
 * ausserhalb des Funktionsumfangs.
 *
 * Wichtig fuer das Verstaendnis des Ablaufs: yt-dlp liefert fuer Instagram
 * regelmaessig "NA" statt Dauer, Aufloesung und Dateigroesse. Deshalb wird
 * hier nichts anhand der Metadaten entschieden, massgeblich ist allein, was
 * nach dem Download tatsaechlich auf der Platte liegt.
 */

import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { zahlAusUmgebung } from './hilfen.js';

/** Obergrenze fuer die heruntergeladene Datei. Ein Reel liegt bei 5-30 MB. */
export const MAX_MB = 250;

/** Zeitrahmen fuer den Download. Instagram liefert sonst haengende Prozesse. */
export const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;

/** Praefix der temporaeren Verzeichnisse, auch fuer das Aufraeumen beim Start. */
export const TEMP_PRAEFIX = 'gemini-video-';

/** Ab diesem Alter gilt eine yt-dlp-Version als veraltet. Instagram bricht sie oft. */
export const VERSION_ALT_TAGE = 60;

/** Liefert den yt-dlp-Aufruf: YTDLP_PATH, sonst der Name aus dem PATH. */
export function ytdlpPfad() {
  return process.env.YTDLP_PATH?.trim() || 'yt-dlp';
}

/**
 * Laedt das Video eines Instagram-Beitrags in ein temporaeres Verzeichnis.
 *
 * Nur mp4: Gemini nimmt mkv nicht an, und mp4 ist bei Reels das Format, das
 * Instagram fertig mit Ton anbietet.
 *
 * @param {string} url
 * @param {object} [opt]
 * @param {number} [opt.maxMb]
 * @param {AbortSignal} [opt.signal]  Beendet yt-dlp samt Unterprozessen.
 * @returns {Promise<{pfad: string, verzeichnis: string, groesseMb: number, mimeTyp: string}>}
 */
export async function ladeInstagramVideo(url, { maxMb = zahlAusUmgebung('MAX_VIDEO_MB', MAX_MB), signal } = {}) {
  const verzeichnis = await mkdtemp(join(tmpdir(), TEMP_PRAEFIX));

  try {
    const { pfad, dauerS } = await fuehreDownloadAus(url, verzeichnis, maxMb, signal);

    const { size } = await stat(pfad);
    if (size === 0) {
      throw new FehlerDownload(
        `yt-dlp hat zu ${url} eine leere Datei geliefert. Der Beitrag ist moeglicherweise nicht ` +
          'oeffentlich abrufbar.',
        'leer',
      );
    }

    const groesseMb = size / (1024 * 1024);
    if (groesseMb > maxMb) {
      throw new FehlerDownload(
        `Das heruntergeladene Video ist ${groesseMb.toFixed(1)} MB gross und ueberschreitet die ` +
          `Grenze von ${maxMb} MB. Sie laesst sich ueber MAX_VIDEO_MB anheben.`,
        'zu_gross',
      );
    }

    return { pfad, verzeichnis, groesseMb, mimeTyp: 'video/mp4', dauerS };
  } catch (fehler) {
    await entferneVerzeichnis(verzeichnis);
    throw fehler;
  }
}

/** Raeumt das temporaere Verzeichnis samt Inhalt weg. Wirft nie. */
export async function entferneVerzeichnis(verzeichnis) {
  if (!verzeichnis) return;
  try {
    await rm(verzeichnis, { recursive: true, force: true });
  } catch {
    // Aufraeumen darf den eigentlichen Fehler nie ueberdecken.
  }
}

/**
 * Entfernt beim Start temporaere Verzeichnisse, die ein abgestuerzter Lauf
 * hinterlassen hat. Nur aeltere als `alterMs`, damit ein parallel laufender
 * Server seine laufenden Downloads behaelt. Wirft nie.
 *
 * @returns {Promise<number>} Anzahl entfernter Verzeichnisse.
 */
export async function raeumeTempAuf({ alterMs = 60 * 60 * 1000, basis = tmpdir() } = {}) {
  let entfernt = 0;
  try {
    for (const eintrag of await readdir(basis, { withFileTypes: true })) {
      if (!eintrag.isDirectory() || !eintrag.name.startsWith(TEMP_PRAEFIX)) continue;
      const pfad = join(basis, eintrag.name);
      const { mtimeMs } = await stat(pfad).catch(() => ({ mtimeMs: Date.now() }));
      if (Date.now() - mtimeMs < alterMs) continue;
      await entferneVerzeichnis(pfad);
      entfernt += 1;
    }
  } catch {
    // Temp-Ordner nicht lesbar: nichts zu tun.
  }
  return entfernt;
}

/**
 * Fuehrt den Download aus.
 *
 * `-f best[ext=mp4]` waehlt ein fertiges mp4 mit Ton statt getrennter Spuren,
 * damit braucht es kein ffmpeg. Der feste Dateiname `video.mp4` kommt ohne
 * `%`-Platzhalter aus, die cmd.exe sonst als Variablen lesen koennte.
 *
 * `--max-filesize` bricht bereits den Download ab, statt erst hinterher eine
 * zu grosse Datei zu verwerfen. `--no-playlist` haelt den Aufruf strikt beim
 * einzelnen Beitrag.
 */
async function fuehreDownloadAus(url, verzeichnis, maxMb, signal) {
  const ziel = join(verzeichnis, 'video.mp4');
  const { code, stdout, stderr } = await rufeYtdlp(
    [
      '-f', 'best[ext=mp4]',
      '--no-playlist',
      '--no-warnings',
      '--no-part',
      '--retries', '3',
      '--max-filesize', `${Math.round(maxMb)}M`,
      // Dauer nach dem Download als eigene Zeile auf stdout, fuer die
      // Moduswahl bei Kurzclips. Feldname statt Vorlage: "%" ginge ueber
      // cmd.exe nicht sicher durch.
      '--print', 'after_move:duration',
      '-o', ziel,
      url,
    ],
    { timeoutMs: zahlAusUmgebung('YTDLP_TIMEOUT_MS', DOWNLOAD_TIMEOUT_MS), signal },
  );

  if (code !== 0) throw await mitVersionshinweis(uebersetzeYtdlpFehler(stderr, url));

  const dateien = await readdir(verzeichnis);
  if (!dateien.includes('video.mp4')) {
    // Greift auch, wenn --max-filesize den Download verhindert hat.
    if (/larger than|max-filesize/i.test(String(stderr))) {
      throw new FehlerDownload(
        `Das Video unter ${url} ueberschreitet die Grenze von ${maxMb} MB und wurde nicht geladen. ` +
          'Sie laesst sich ueber MAX_VIDEO_MB anheben.',
        'zu_gross',
      );
    }
    throw new FehlerDownload(
      `yt-dlp meldete Erfolg, hat zu ${url} aber kein mp4-Video abgelegt. Moeglicherweise enthaelt ` +
        'der Beitrag kein Video.',
      'kein_video',
    );
  }

  const dauer = Number(String(stdout).match(/^\s*(\d+(?:\.\d+)?)\s*$/m)?.[1]);
  return { pfad: ziel, dauerS: Number.isFinite(dauer) && dauer > 0 ? dauer : null };
}

/**
 * Startet yt-dlp und sammelt die Ausgabe ein. Bei Zeitueberschreitung oder
 * Abbruch wird der ganze Prozessbaum beendet.
 *
 * @param {string[]} argumente
 * @param {{timeoutMs?: number, signal?: AbortSignal}} [opt]
 * @returns {Promise<{code: number, stdout: string, stderr: string}>}
 */
export function rufeYtdlp(argumente, { timeoutMs = DOWNLOAD_TIMEOUT_MS, signal } = {}) {
  return new Promise((aufloesen, ablehnen) => {
    if (signal?.aborted) {
      ablehnen(abgebrochen());
      return;
    }
    const befehl = ytdlpPfad();

    let prozess;
    try {
      prozess = starte(befehl, argumente);
    } catch (fehler) {
      ablehnen(fehler instanceof FehlerDownload ? fehler : startFehler(fehler, befehl));
      return;
    }

    let stdout = '';
    let stderr = '';
    let grund = null;

    const beende = (warum) => {
      if (grund) return;
      grund = warum;
      beendeBaum(prozess);
    };
    const uhr = setTimeout(() => beende('timeout'), timeoutMs);
    const ab = () => beende('abbruch');
    signal?.addEventListener('abort', ab, { once: true });
    const aufraeumen = () => {
      clearTimeout(uhr);
      signal?.removeEventListener('abort', ab);
    };

    prozess.stdout.on('data', (d) => { stdout += d; });
    prozess.stderr.on('data', (d) => { stderr += d; });

    prozess.on('error', (fehler) => {
      aufraeumen();
      ablehnen(startFehler(fehler, befehl));
    });

    prozess.on('close', (code) => {
      aufraeumen();
      if (grund === 'abbruch') {
        ablehnen(abgebrochen());
        return;
      }
      if (grund === 'timeout') {
        ablehnen(
          new FehlerDownload(
            `Der Download ueber yt-dlp hat laenger als ${Math.round(timeoutMs / 1000)} Sekunden ` +
              'gebraucht und wurde abgebrochen. Vermutlich drosselt oder blockt Instagram den ' +
              'Abruf gerade. Spaeter erneut versuchen oder mit "yt-dlp -U" aktualisieren.',
            'timeout',
          ),
        );
        return;
      }
      aufloesen({ code, stdout, stderr });
    });
  });
}

/**
 * Unter Windows wird yt-dlp haeufig als .cmd-Shim installiert (scoop, npm).
 * Node startet eine Batchdatei nicht direkt, sondern quittiert sie mit
 * EINVAL. Deshalb laeuft sie ueber cmd.exe, so wie Node es bei `shell: true`
 * selbst macht: `/d` ohne AutoRun, `/s /c` mit der ganzen Zeile in einer
 * Gesamtklammer, jedes Argument einzeln in Anfuehrungszeichen.
 */
function starte(befehl, argumente) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(befehl)) {
    const zeile = [befehl, ...argumente].map(cmdArgument).join(' ');
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${zeile}"`], {
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
  }
  return spawn(befehl, argumente, { windowsHide: true });
}

/**
 * Ein Argument fuer cmd.exe. In Anfuehrungszeichen sind & | < > harmlos,
 * nicht aber Anfuehrungszeichen selbst, % (Variablen) und Zeilenumbrueche.
 * Die URL ist an dieser Stelle schon auf Beitragsart und Kennung geprueft.
 */
function cmdArgument(wert) {
  if (/["%\r\n]/.test(wert)) {
    throw new FehlerDownload(
      `Ein Argument fuer yt-dlp enthaelt Zeichen, die sich ueber cmd.exe nicht sicher uebergeben lassen: ${wert}`,
      'ytdlp_start',
    );
  }
  return `"${wert}"`;
}

/** Beendet einen Prozess samt Unterprozessen. Unter Windows reicht kill() dafuer nicht. */
function beendeBaum(prozess) {
  if (process.platform === 'win32' && prozess.pid) {
    spawn('taskkill', ['/PID', String(prozess.pid), '/T', '/F'], { windowsHide: true }).on('error', () => {
      prozess.kill('SIGKILL');
    });
    return;
  }
  prozess.kill('SIGKILL');
}

/** yt-dlp liess sich gar nicht erst starten. */
function startFehler(fehler, befehl) {
  if (fehler?.code === 'ENOENT') {
    return new FehlerDownload(
      `yt-dlp wurde nicht gefunden (gesucht als "${befehl}"). Instagram-Videos muessen ` +
        'heruntergeladen werden, dafuer wird yt-dlp gebraucht. Installation: "pipx install yt-dlp", ' +
        '"brew install yt-dlp", "winget install yt-dlp" oder von github.com/yt-dlp/yt-dlp. ' +
        'Liegt es ausserhalb des PATH, den vollstaendigen Pfad in YTDLP_PATH eintragen. ' +
        'Der YouTube-Pfad funktioniert ohne yt-dlp.',
      'ytdlp_fehlt',
    );
  }
  return new FehlerDownload(
    `yt-dlp liess sich nicht starten: ${String(fehler?.message ?? fehler)}`,
    'ytdlp_start',
  );
}

function abgebrochen() {
  return new FehlerDownload('Der Download wurde abgebrochen, yt-dlp ist beendet.', 'abgebrochen');
}

/** Uebersetzt die stderr-Ausgabe von yt-dlp in Klartext. */
export function uebersetzeYtdlpFehler(stderr, url) {
  const roh = String(stderr ?? '').trim();

  // Zuerst, weil der Text auch "login required" enthaelt: Instagram laesst
  // ohne Anmeldung gerade nichts durch, das ist meist voruebergehend.
  if (/rate-limit reached or login required/i.test(roh)) {
    return new FehlerDownload(
      `Instagram laesst ${url} gerade nicht ohne Anmeldung abrufen: entweder werden Abrufe gedrosselt ` +
        'oder der Beitrag verlangt einen Login. Meist hilft es, spaeter erneut zu versuchen. ' +
        'Anmeldedaten haelt dieser Server bewusst nicht vor.',
      'gedrosselt_oder_login',
    );
  }

  if (/registered users who follow/i.test(roh)) {
    return new FehlerDownload(
      `Der Beitrag unter ${url} gehoert zu einem privaten Konto und ist nur fuer dessen Follower ` +
        'sichtbar. Solche Beitraege werden bewusst nicht unterstuetzt.',
      'privat',
    );
  }

  if (
    /locked behind the login page|login required|\blog ?in\b|\bprivate\b|requested content is not available|restricted video/i.test(
      roh,
    )
  ) {
    return new FehlerDownload(
      `Der Beitrag unter ${url} ist nicht oeffentlich abrufbar. Private Accounts, Stories und alles, ` +
        'was einen Login braucht, werden bewusst nicht unterstuetzt, der Server haelt keinerlei ' +
        'Zugangsdaten vor.',
      'nicht_oeffentlich',
    );
  }

  if (/unsupported url/i.test(roh)) {
    return new FehlerDownload(
      `yt-dlp erkennt ${url} nicht als Instagram-Beitrag. Bitte den Link zum Reel oder ` +
        'Video-Beitrag nehmen (Teilen, Link kopieren).',
      'url_unbekannt',
    );
  }

  if (/no video formats found|there is no video|\bno video\b/i.test(roh)) {
    return new FehlerDownload(
      `Unter ${url} findet yt-dlp kein Video. Reine Bild-Beitraege und Bild-Karussells lassen sich ` +
        'nicht analysieren.',
      'kein_video',
    );
  }

  if (/requested format is not available/i.test(roh)) {
    return new FehlerDownload(
      `Instagram bietet fuer ${url} kein fertiges mp4-Video an. Unterstuetzt wird nur mp4, wie bei ` +
        'Reels und Video-Beitraegen ueblich; reine Bild-Beitraege haben gar kein Video.',
      'kein_mp4',
    );
  }

  if (/larger than|max-filesize/i.test(roh)) {
    return new FehlerDownload(
      `Das Video unter ${url} ueberschreitet die eingestellte Groessengrenze und wurde nicht ` +
        'geladen. Sie laesst sich ueber MAX_VIDEO_MB anheben.',
      'zu_gross',
    );
  }

  if (/\b404\b|not found|does not exist|\bremoved\b|\bunavailable\b/i.test(roh)) {
    return new FehlerDownload(`Der Beitrag unter ${url} existiert nicht oder wurde geloescht.`, 'nicht_gefunden');
  }

  if (/\b429\b|too many requests|temporarily blocked|rate.?limit/i.test(roh)) {
    return new FehlerDownload(
      `Instagram drosselt die Abrufe gerade und hat den Download von ${url} abgelehnt. ` +
        'Spaeter erneut versuchen.',
      'gedrosselt',
    );
  }

  if (/\bffmpeg\b|\bffprobe\b/i.test(roh)) {
    return new FehlerDownload(
      'Fuer diesen Beitrag muesste yt-dlp getrennte Video- und Audiospuren zusammenfuegen, dafuer ' +
        'fehlt ffmpeg. Bei Reels ist das normalerweise nicht noetig.',
      'ffmpeg_fehlt',
    );
  }

  return new FehlerDownload(
    `yt-dlp konnte ${url} nicht herunterladen. Das liegt haeufig an Instagram selbst: die Seite ` +
      'aendert ihre Abrufwege regelmaessig und arbeitet aktiv gegen Downloader, weshalb der ' +
      'Instagram-Support von yt-dlp zeitweise brechen kann. Ein Update mit "yt-dlp -U" behebt das ' +
      'oft. Meldung von yt-dlp: ' +
      (roh ? kuerze(roh) : '(keine Ausgabe)'),
    'download_fehlgeschlagen',
  );
}

let versionCache = null;

/**
 * Version und Alter von yt-dlp, etwa {version: "2026.09.01", alterTage: 95}.
 * Die Version ist ein Datum. null, wenn yt-dlp fehlt oder nicht antwortet.
 */
export function ytdlpVersion({ neu = false } = {}) {
  if (neu) versionCache = null;
  versionCache ??= rufeYtdlp(['--version'], { timeoutMs: 15 * 1000 })
    .then(({ code, stdout }) => {
      const version = stdout.trim().split(/\s+/)[0];
      const datum = version.match(/^(\d{4})\.(\d{1,2})\.(\d{1,2})/);
      if (code !== 0 || !datum) return null;
      const tag = Date.UTC(Number(datum[1]), Number(datum[2]) - 1, Number(datum[3]));
      return { version, alterTage: Math.floor((Date.now() - tag) / 86400000) };
    })
    .catch(() => null);
  return versionCache;
}

/** Haengt an einen Downloadfehler die yt-dlp-Version, wenn sie veraltet ist. */
async function mitVersionshinweis(fehler) {
  if (['zu_gross', 'abgebrochen', 'privat', 'nicht_oeffentlich'].includes(fehler.code)) return fehler;
  const v = await ytdlpVersion();
  if (v && v.alterTage > VERSION_ALT_TAGE) {
    fehler.message +=
      ` Die installierte yt-dlp-Version ${v.version} ist ${v.alterTage} Tage alt; Instagram-Abrufe ` +
      'brechen mit alten Versionen oft, "yt-dlp -U" aktualisiert sie.';
  }
  return fehler;
}

function kuerze(text) {
  const zeilen = text.split('\n').filter((z) => z.trim()).slice(-3).join(' | ');
  return zeilen.length > 400 ? `${zeilen.slice(0, 400)}...` : zeilen;
}

export class FehlerDownload extends Error {
  constructor(nachricht, code) {
    super(nachricht);
    this.name = 'FehlerDownload';
    this.code = code;
    this.istNutzerfehler = true;
  }
}
