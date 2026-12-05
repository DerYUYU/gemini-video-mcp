import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile, chmod, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as warte } from 'node:timers/promises';

import { rufeYtdlp, uebersetzeYtdlpFehler, ytdlpVersion, raeumeTempAuf, TEMP_PRAEFIX } from '../src/ytdlp.js';

const WINDOWS = process.platform === 'win32';
let ordner;

/**
 * Legt eine yt-dlp-Attrappe an. Unter Windows eine .cmd-Datei, damit der Weg
 * ueber cmd.exe mitgeprueft wird. Das Node-Skript bekommt alle Argumente.
 */
async function attrappe(name, skript) {
  const js = join(ordner, `${name}.mjs`);
  await writeFile(js, skript);
  const pfad = join(ordner, WINDOWS ? `${name}.cmd` : `${name}.sh`);
  const inhalt = WINDOWS
    ? `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`;
  await writeFile(pfad, inhalt);
  if (!WINDOWS) await chmod(pfad, 0o755);
  return pfad;
}

before(async () => {
  ordner = await mkdtemp(join(tmpdir(), 'ytdlp-test-'));
});

after(async () => {
  delete process.env.YTDLP_PATH;
  await rm(ordner, { recursive: true, force: true });
});

test('Argumente mit Leerzeichen und URL kommen unveraendert an', async () => {
  process.env.YTDLP_PATH = await attrappe('echo', 'console.log(JSON.stringify(process.argv.slice(2)));');
  const argumente = ['-o', join(ordner, 'Pfad mit Leerzeichen', 'video.mp4'), 'https://www.instagram.com/reel/ABC_123/'];
  const { code, stdout } = await rufeYtdlp(argumente);
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout), argumente);
});

test('Zeichen, die cmd.exe auswerten wuerde, werden abgelehnt', { skip: !WINDOWS }, async () => {
  process.env.YTDLP_PATH = await attrappe('echo2', 'console.log(1);');
  await assert.rejects(rufeYtdlp(['%PATH%']), { code: 'ytdlp_start' });
});

test('Abbruch beendet yt-dlp samt Unterprozessen', async () => {
  const pidDatei = join(ordner, 'pid.txt');
  process.env.YTDLP_PATH = await attrappe(
    'schlaeft',
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(pidDatei)}, String(process.pid));\nsetTimeout(() => {}, 60000);`,
  );
  const steuerung = new AbortController();
  const lauf = rufeYtdlp(['--version'], { signal: steuerung.signal, timeoutMs: 30000 });
  for (let i = 0; i < 100 && !(await readFile(pidDatei, 'utf8').catch(() => '')); i += 1) await warte(50);
  const pid = Number(await readFile(pidDatei, 'utf8'));
  steuerung.abort();
  await assert.rejects(lauf, { code: 'abgebrochen' });
  let lebt = true;
  for (let i = 0; i < 40 && lebt; i += 1) {
    await warte(100);
    try {
      process.kill(pid, 0);
    } catch {
      lebt = false;
    }
  }
  assert.equal(lebt, false, 'der Enkelprozess laeuft noch');
});

test('Version und Alter aus dem Datum der Version', async () => {
  process.env.YTDLP_PATH = await attrappe('version', 'console.log("2025.01.01");');
  const v = await ytdlpVersion();
  assert.equal(v.version, '2025.01.01');
  assert.ok(v.alterTage > 300);
});

test('yt-dlp-Meldungen werden richtig eingeordnet', () => {
  const fall = (stderr) => uebersetzeYtdlpFehler(`ERROR: [Instagram] ABC: ${stderr}`, 'u').code;
  assert.equal(fall('Requested content is not available, rate-limit reached or login required'), 'gedrosselt_oder_login');
  assert.equal(fall('This content is only available for registered users who follow this account'), 'privat');
  assert.equal(fall('Main webpage is locked behind the login page'), 'nicht_oeffentlich');
  assert.equal(fall('Unsupported URL: https://www.instagram.com/x'), 'url_unbekannt');
  assert.equal(fall('There is no video in this post'), 'kein_video');
  assert.equal(fall('Requested format is not available'), 'kein_mp4');
  assert.equal(fall('HTTP Error 429: Too Many Requests'), 'gedrosselt');
  assert.equal(fall('Unable to generate separate thing'), 'download_fehlgeschlagen');
});

test('beim Start: alte Temp-Ordner weg, junge bleiben', async () => {
  const basis = join(ordner, 'temp');
  await mkdir(join(basis, `${TEMP_PRAEFIX}alt`), { recursive: true });
  await mkdir(join(basis, `${TEMP_PRAEFIX}neu`), { recursive: true });
  await mkdir(join(basis, 'fremd'), { recursive: true });
  const vorZweiStunden = new Date(Date.now() - 2 * 60 * 60 * 1000);
  await utimes(join(basis, `${TEMP_PRAEFIX}alt`), vorZweiStunden, vorZweiStunden);
  await utimes(join(basis, 'fremd'), vorZweiStunden, vorZweiStunden);
  assert.equal(await raeumeTempAuf({ basis }), 1);
  assert.deepEqual((await readdir(basis)).sort(), ['fremd', `${TEMP_PRAEFIX}neu`]);
});
