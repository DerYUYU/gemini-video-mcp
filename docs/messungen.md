# Messungen

Stand 5. Dezember 2026, Server 0.2.0, `@google/genai` 2.32, kostenloser Tarif.
Alle Werte stammen aus echten Aufrufen über `scripts/messen.mjs`. Das Skript
startet den Server wie ein MCP-Client und erzwingt je Fall ein Modell ohne
Ausweichen. Jede Zeile ist ein einzelner Aufruf. Die Werte schwanken von Lauf
zu Lauf, sie zeigen Größenordnungen, keine Mittelwerte.

Wiederholen:

```
node scripts/messen.mjs faelle.json ergebnisse.jsonl
```

`faelle.json` ist eine Liste wie
`[{"name": "zoo", "modell": "gemini-3.6-flash", "args": {"url": "...", "prompt": "..."}}]`.
Jeder Fall zählt gegen das Tageskontingent des Modells.

## Prompt-Arten

- **Beobachtungen:** „Gib eine kurze Zusammenfassung (höchstens 120 Wörter).
  Danach 6 bis 8 konkrete Beobachtungen mit Zeitstempel: wer zu sehen ist, was
  gesagt oder gesungen wird (wörtlich, soweit verständlich), welche Orte,
  Kleidung und Gegenstände vorkommen.“
- **Refrain:** „Nenne mit Zeitstempel jede Stelle in diesem Abschnitt, an der
  der Refrain ‚Never gonna give you up‘ beginnt, und beschreibe in einem Satz
  die Szene dort. Nenne außerdem die erste gesungene Zeile des Abschnitts mit
  Zeitstempel.“
- **Kurzfrage:** „Wie viele Elefanten sind zu sehen? Ein Satz.“

Qualität `schnell` mit thinking_level `low` und max_output_tokens 16384,
sofern nicht anders angegeben. Das war der Stand bis zum Abschnitt
„Denktiefe low sieht lange Videos nicht an“ unten, seitdem nutzt `schnell`
`medium`.

## Agentic, ganzes Video

| Video | Länge | Modell | Tokens gesamt | Eingabe | Denken | Werkzeug (davon Video) | Ausgabe | Dauer |
|---|---|---|---|---|---|---|---|---|
| Me at the zoo (`jNQXAC9IVRw`) | 0:19 | 3.6-flash | 3.428 | 247 | 790 | 1.796 (1.197) | 595 | 17 s |
| Me at the zoo | 0:19 | 3.8-flash | 2.673 | 166 | 84 | 1.647 (1.197) | 776 | 16 s |
| Never Gonna Give You Up (`dQw4w9WgXcQ`) | 3:33 | 3.6-flash | 4.413 | 195 | 1.502 | 1.881 (1.386) | 835 | 16 s |
| Never Gonna Give You Up | 3:33 | 3.8-flash | 9.831 | 166 | 1.053 | 7.527 (7.062) | 1.085 | 19 s |
| Gangnam Style (`9bZkp7q19f0`) | 4:12 | 3.6-flash | 8.084 | 283 | 2.505 | 3.962 (3.300) | 1.334 | 44 s |
| Gangnam Style | 4:12 | 3.8-flash | 11.060 | 166 | 1.023 | 8.717 (8.250) | 1.154 | 21 s |

Prompt: Beobachtungen. Bei Gangnam Style mit 3.8-flash kam zuerst ein 503,
die zweite Runde hat geantwortet. Gesamtdauer des Aufrufs deshalb 44 s, die
Gemini-Antwort selbst 21 s.

Im agentic-Modus wächst der Verbrauch kaum mit der Länge: Gemini sieht sich
nur Stellen an. 3.8-flash sieht sich bei längeren Videos deutlich mehr an
(Video-Tokens 7.062 statt 1.386) und trifft die Zeitstempel dadurch besser,
siehe Blindvergleich.

## Static, kurzer Clip und Ausschnitt

| Video | Bereich | Modell | Bildrate | Tokens gesamt | Video | Denken | Ausgabe | Dauer |
|---|---|---|---|---|---|---|---|---|
| Me at the zoo | ganz (0:19) | 3.6-flash | 1 | 2.299 | 1.676 | 0 | 457 | 5 s |
| Never Gonna Give You Up | 1:00 bis 2:00 | 3.6-flash | 1 | 5.842 | 5.461 | 0 | 172 | 3 s |
| Never Gonna Give You Up | 1:00 bis 2:00 | 3.6-flash | 0,25 | 2.852 | 2.491 | 0 | 152 | 3 s |
| Never Gonna Give You Up, `detail: "mittel"` | 1:00 bis 2:00 | 3.6-flash | 1 | 5.838 | 5.461 | 0 | 168 | 5 s |

Prompts: Beobachtungen beim Zoo-Clip, Refrain beim Ausschnitt. Auflösung `low`,
außer in der letzten Zeile (`medium`).

- **Auflösung medium (Punkt 40):** Bei Video kostet `medium` genau so viel
  wie `low` (5.461 Video-Tokens für eine Minute) und liefert dieselbe Antwort.
  `detail: "mittel"` bringt derzeit also nichts. `high` kostete in einer
  früheren Messung am selben Ausschnittstyp etwa das Dreifache von `low`
  (35.922 statt 11.293 Tokens für 2 Minuten).

- **Kurzclip (Punkt 27):** Für 19 s kostet static weniger als agentic
  (2.299 statt 3.428 Tokens) und antwortet dreimal so schnell (5 s statt
  17 s). Inhaltlich gleich gut, beide nennen Ort, Kleidung und den
  gesprochenen Text richtig. Eine Minute static kostet etwa 5.800 Tokens.
  Agentic dürfte bei einer Minute nach den Werten oben bei 3.500 bis 4.500
  liegen, ist aber mehrfach langsamer. Deshalb nimmt `auto` für ganze
  Instagram-Videos und lokale Dateien bis 60 s den statischen Modus, sofern die
  Dauer bekannt ist (yt-dlp bzw. Metadaten der Files API). Bei YouTube ist die
  Dauer vorher unbekannt, dort bleibt agentic.
- **Bildrate (Punkt 28):** Die API nimmt `fps` im statischen Modus an. 0,25
  statt 1 Bild pro Sekunde halbiert die Tokens (2.852 statt 5.842) bei
  gleicher Antwort auf die Refrain-Frage. Ein Feld für „nur Ton“, „nur Bild“
  oder „nur Transkript“ gibt es im Interactions-Endpoint nicht
  (`StaticMediaProcessing` kennt nur `start_offset`, `end_offset`, `fps`).
  Deshalb gibt es keinen Parameter `ebenen`.
- **Zeitstempel im Ausschnitt (Punkt 36):** Bei 1:00 bis 2:00 nennt das Modell
  absolute Zeiten im Video: erste Zeile „We've known each other for so long“
  bei 1:01, Refrain bei 1:25 und 1:42/1:43. Das passt zum bekannten Ablauf
  des Lieds, bei beiden Bildraten.

## Denktiefe (Punkt 35)

| Aufruf | thinking_level | Tokens gesamt | Denken | Dauer |
|---|---|---|---|---|
| Me at the zoo, Kurzfrage, 3.6-flash (Stand Etappe 2) | Standard des Modells | 2.125 | 501 | 9 s |
| Me at the zoo, Kurzfrage, 3.6-flash | `low` | 1.890 | 284 | 6 s |

Beide Antworten: „zwei Elefanten“, richtig. `low` spart hier etwa 40 % der
Denk-Tokens. Im statischen Modus fiel das Denken bei `low` ganz weg (0 Tokens),
ohne erkennbaren Qualitätsverlust. `gruendlich` nutzt `high`.

### Denktiefe low sieht lange Videos nicht an

Messung des Orchestrators und Gegenmessung, Video `arj7oStGLkU` (TED-Talk,
14 min), Standardprompt (volle Analyse), 3.6-flash:

| thinking_level | Tokens gesamt | Werkzeug nach Art | Denken | Dauer |
|---|---|---|---|---|
| Standard des Modells (Stand vor Etappe 4) | 33.235 | mit Video | | |
| `low` | 3.816 | nur Text 417, **kein Video** | | 20 s |
| `medium` | 23.973 | Video 11.616, Text 2.016 | 7.379 | 45 s |
| 3.8-flash, `high` (`gruendlich`, Messung des Orchestrators) | 123.676 | Video rund 107.000 | | 74 s |

Mit `low` hat das Modell das Video gar nicht angesehen und trotzdem
35 Zeitstempel geliefert, aus Titel und Beschreibung. Bei den kurzen Videos
oben fiel das nicht auf, weil 3.6-flash dort wenigstens kurz hinsah
(1.197 bis 3.300 Video-Tokens). Deshalb gilt für `schnell` jetzt `medium`.
Zusätzlich prüft der Server jede agentic-Antwort: ohne einen einzigen
Video-Token fragt er dasselbe Modell einmal mit `high` und der Anweisung, das
Video anzusehen, und warnt, wenn auch das nichts bringt.

## Folgefragen (Punkt 30)

| Aufruf | Modell | Tokens gesamt | Eingabe | Werkzeug | Dauer |
|---|---|---|---|---|---|
| Kurzfrage mit `fuer_folgefragen: true` | 3.6-flash | 1.890 | 153 | 1.394 | 6 s |
| Folgefrage „Welche Farben hat seine Jacke?“ mit `folgefrage_zu` | 3.8-flash (3.6 war mit 503 überlastet) | 1.922 | 1.698 | 0 | 6 s |

Die Folgefrage schickt nur den Text. Die Eingabe enthält den gespeicherten
Verlauf (1.698 Tokens), eine neue Videoverarbeitung findet nicht statt. Die
Antwort war richtig (rot, grau, schwarz). Eine Folgefrage funktioniert auch,
wenn ein anderes Modell der Kette antwortet als bei der ersten Frage.

## Blindvergleich 3.6-flash gegen 3.8-flash (Punkt 29b)

Drei Videos, Prompt Beobachtungen, gleiche Einstellung (`schnell`) für
beide Modelle. Ein Prüfer (Claude Sonnet) bekam die Antworten je Video als A
und B in zufälliger Reihenfolge, ohne Modellnamen, mit bekannten Fakten zu den
Videos, und zählte belegbar richtige, belegbar falsche und nicht prüfbare
Aussagen.

| Video | 3.6-flash richtig / falsch | 3.8-flash richtig / falsch | Urteil |
|---|---|---|---|
| Me at the zoo | 6 / 0 | 7 / 0 | gleichwertig |
| Never Gonna Give You Up | 8 / 4 | 9 / 0 | 3.8 besser |
| Gangnam Style | 9 / 0 | 9 / 0 | gleichwertig |

Die vier Fehler von 3.6-flash sind Liedzeilen an falschen Zeitstempeln (Gesang
bei 0:04, wo noch das Intro läuft; Refrain bei 0:22, der erst bei etwa 0:43
beginnt). 3.8-flash sieht sich längere Videos genauer an und trifft die
Zeitstempel. Für Szenen, Personen und Kleidung waren beide gleich gut.

Folgerung, nur berichtet: `schnell` (3.6-flash zuerst) reicht für Überblick
und Inhaltsfragen. Wer genaue Zeitstempel in Musikvideos oder langen Videos
braucht, nimmt `gruendlich` oder einen Ausschnitt mit `start` und `end`
(static trifft die Zeiten, siehe oben). Drei Videos sind eine kleine
Stichprobe.
