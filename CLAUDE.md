# gemini-video-mcp

MCP-Server, der Videos ueber die Google-Gemini-API auswertet. Drei Quellen:
oeffentliche YouTube-Videos, Instagram-Reels und Video-Beitraege sowie eigene
Videodateien per lokalem Pfad. Drei Tools: `analyze_video` fuer alle drei
Quellen, `manage_local_video` fuer Upload und Loeschen der Kopien bei Google
(zerstoerend markiert), `video_status` fuer Status, Liste und Diagnose (nur
lesend). Transport stdio.

## Stack

- Node 22 oder neuer, ESM (`"type": "module"`). Kein Build, kein TypeScript.
- Dependencies: `@google/genai` (2.x), `@modelcontextprotocol/sdk`, `zod` (3.x,
  bewusst nicht auf 4). Mehr nicht.
- Tests mit `node:test`, Aufruf `npm test`. Sie laufen gegen einen lokalen
  Gemini-Nachbau (`test/hilfe/testserver.js`), kosten also kein Kontingent.
  Kein Linter, kein Formatter. Start: `npm start`.
- Externes Programm nur fuer Instagram: `yt-dlp` (kein npm-Paket).

## Harte Regeln

1. **stdout gehoert dem MCP-Protokoll.** Jede Diagnoseausgabe geht nach stderr
   (`process.stderr.write`). Ein `console.log` zerschiesst den JSON-RPC-Stream.
2. **`.env` niemals lesen, ausgeben oder committen.** Dort liegt der echte
   `GEMINI_API_KEY`. Struktur und Defaults stehen in `.env.example`. Echte
   Aufrufe laufen ueber den Server selbst (`scripts/messen.mjs` startet ihn),
   der seine `.env` allein laedt.
3. **Keine neue Dependency ohne Begruendung**, warum Standardbibliothek und die
   drei vorhandenen Pakete nicht reichen.
4. **Sprache im Code ist Deutsch in ASCII**, also `oe`, `ue`, `ae`, `ss`. Das
   gilt fuer Bezeichner, Kommentare, Fehlertexte und die Tool-Beschreibungen.
   README und LICENSE bleiben Englisch, weil das Repo oeffentlich ist.
5. **Eingaben an der Systemgrenze pruefen.** Dafuer gibt es die Fehlerklassen
   `FehlerEingabe`, `FehlerUrl`, `FehlerZeit`, `FehlerDownload`, `FehlerDatei`
   und `FehlerGemini`.

## Aufbau

| Datei | Rolle |
|---|---|
| `src/index.js` | MCP-Schicht: Tool-Registrierung, zod-Schema, Fortschritt, stdio-Transport, Aufraeumen beim Start. Sonst nichts. |
| `src/analyze.js` | Fachlogik. Bewusst ohne MCP-Abhaengigkeit, damit sie per Node-Skript direkt aufrufbar bleibt. Moduswahl, Instagram- und lokaler Weg, Folgefragen, Kopf der Antwort. |
| `src/gemini.js` | Wrapper um den Interactions-Endpoint: Modellketten, Ausweichen, Sperrliste, hoechstens zwei parallele Anfragen, Fristen, Uebersetzung der Fehlerursachen. |
| `src/quelle.js` | Quellenerkennung: YouTube, Instagram (auch `/share/`), lokaler Pfad, sonst Ablehnung. |
| `src/ytdlp.js` | Instagram-Download per yt-dlp, Prozessbaum beenden, Temp-Ordner aufraeumen. |
| `src/files.js` | Gemini Files API: hochladen, auf `ACTIVE` warten, auflisten, loeschen. Gemeinsam fuer Instagram und lokale Dateien. |
| `src/lokal.js` | Lokale Dateien: pruefen, einmal hochladen, wiederverwenden, Status, loeschen. |
| `src/diagnose.js` | Diagnose fuer `video_status`, nur `models.list` und lokale Pruefungen. |
| `src/prompt.js`, `src/time.js`, `src/youtube.js`, `src/hilfen.js` | Systemanweisung und Default-Prompt, Zeitparser, URL-Pruefung und Titel, kleine Helfer. |
| `scripts/messen.mjs` | Wiederholbare Messungen ueber den echten Server, Ergebnisse in `docs/messungen.md`. |

Die Trennung ist der Grund, warum sich die Fachlogik ohne MCP testen laesst.
Fachlogik nicht in `index.js` ziehen. Jede Funktion, die Gemini anspricht,
nimmt einen `client` als Option, damit Tests den Nachbau einsetzen koennen.

## Drei Quellen, drei Wege

- **YouTube:** Gemini holt das Video selbst ueber die URL, nichts wird hochgeladen.
- **Instagram:** `/share/`-Links werden ueber die Weiterleitung aufgeloest,
  yt-dlp laedt das mp4 herunter, Upload zur Files API als
  `instagram-<Beitragskennung>-<Zeit>`, Analyse, die temporaere Datei wird im
  `finally` geloescht. Die Kopie bei Google bleibt etwa eine Stunde fuer weitere
  Fragen und Folgefragen zum selben Beitrag liegen (Wiederverwendung bis
  50 Minuten), danach loescht sie das Aufraeumen beim Start und alle
  15 Minuten. Eine unfertige Kopie wird sofort geloescht.
- **Lokal:** Upload zur Files API, die Kopie bleibt fuer Folgefragen liegen.
  Wiedererkennung ueber den Anzeigenamen `lokal-<Pfad-Hash>-<Versions-Hash>`
  (Pfad, Groesse, Aenderungszeit), also ohne lokale Zustandsdatei. Kopien mit
  weniger als einer Stunde Restlaufzeit werden neu hochgeladen, die Files API
  haelt Dateien 48 Stunden. Limit 2 GB pro Datei laut Files-API-Doku. Relative
  Pfade werden abgelehnt.

Aenderungen an einem Weg duerfen die anderen beiden nicht veraendern.

## Gemini-Besonderheit

Der Server spricht durchgehend `POST /v1beta/interactions`, nicht
`models:generateContent`. Das Feld `processing`, das den Modus waehlt,
existiert auf `generateContent` gar nicht und quittiert dort mit
`400 INVALID_ARGUMENT`. Messwerte stehen in `docs/messungen.md`.

- `mode: "auto"` nimmt static bei einem Ausschnitt mit Anfang und Ende bis
  300 Sekunden und bei ganzen Instagram-Videos oder lokalen Dateien bis
  60 Sekunden (`KURZCLIP_MAX_S`, Dauer aus den Metadaten der Files API, yt-dlp
  meldet bei Instagram meist "NA"), sonst agentic. `detail: "mittel"` und `"hoch"` sind immer eine
  bewusste Entscheidung.
- `qualitaet` waehlt die Modellkette und `thinking_level`, Standard ist
  `gruendlich` (Yilcay, 05.12.2026: Zuverlaessigkeit vor Dauer). `GEMINI_MODEL` gilt
  nur fuer die Kette `schnell`, `GEMINI_MODEL_FALLBACKS=none` schaltet das
  Ausweichen ab.
- Gespeichert (`store: true`) wird nur mit `fuer_folgefragen: true` und bei
  einer Folgefrage (`folgefrage_zu`), sonst `store: false`.

## Projekt-Hooks

`.claude/hooks/guard.mjs`, verdrahtet in `.claude/settings.json`:

- **env-guard** (PreToolUse fuer Read, Edit, Write, MultiEdit, NotebookEdit,
  Grep, Bash und PowerShell) blockt Zugriffe auf die Key-Datei: ueber Pfad und
  Glob bei den Datei-Werkzeugen und Grep, ueber den Befehlstext bei Bash und
  PowerShell. Dort reicht schon der Dateiname als Literal, auch innerhalb von
  `process.env.X` in einem Heredoc. Solche Inhalte mit Edit oder Write
  schreiben; wenn eine Commit-Message den Namen nennt, hilft
  `git commit -F <datei>`. `.env.example` ist ausdruecklich erlaubt.
- **syntax-check** (PostToolUse) laesst `node --check` ueber jede geaenderte
  `src/*.js` und blockt bei einem Syntaxfehler.

## Aenderungen pruefen

Zuerst `npm test`. Danach zaehlt der echte Aufruf: `scripts/messen.mjs` mit
einer Fallliste oder ein MCP-Client gegen den gestarteten Server, etwa
`analyze_video` gegen ein kurzes oeffentliches Video (`jNQXAC9IVRw`). Jede
Antwort weist den Tokenverbrauch aus, Ausreisser dort sind das erste
Warnsignal. Echte Aufrufe zaehlen gegen das Tageskontingent je Modell, also
sparsam. `video_status` mit `action: "diagnose"` kostet kein Kontingent.

Fuer den lokalen Weg nur selbst erzeugte Testvideos ohne persoenliche Inhalte
hochladen (z. B. per ffmpeg aus `testsrc` und `sine`), niemals private Videos
des Nutzers ohne seine ausdrueckliche Entscheidung. Nach dem Test mit
`manage_local_video` und `action: "delete"` aufraeumen, `video_status` mit
`action: "list"` zeigt, ob noch etwas liegt.
