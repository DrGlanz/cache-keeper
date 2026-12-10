# Cache-Keeper

Ein Plugin (Mod) für Claude Code. Es zeigt in jeder Sitzung eine Zeile über dem Eingabefeld:

```
●  Cache 47:12  ·  Sitzung 3,84 $  ·  Auffrischen ≈ 0,03 $  ·  Neuaufbau ≈ 1,08 $      [Details]
```

- **Cache**: wie lange der Prompt-Cache der Unterhaltung noch hält. Der Punkt ist grün, unter 10 Minuten gelb, abgelaufen rot.
- **Sitzung**: was die Sitzung bisher gekostet hätte, gerechnet mit den **API-Listenpreisen** von Anthropic. Hauptchat und alle Subagenten sind eingerechnet.
- **Auffrischen**: was eine kurze Nachricht jetzt kostet, die den Cache warm hält.
- **Neuaufbau**: was es kostet, den Cache neu zu schreiben, wenn er abgelaufen ist.

Ist das Fenster schmal, wird die Zeile hinten abgeschnitten; der Knopf **Details** bleibt immer rechts sichtbar.
**Details** (oder der Befehl `/cache`) öffnet ein Seitenfenster mit Ring-Countdown, Aufschlüsselung der Kosten und dem Schalter fürs Warmhalten.

## Warmhalten

Im Seitenfenster unter **Warmhalten** auf **An** klicken (oder `/cache warm an` eingeben).
Dann schickt das Plugin kurz vor Ablauf des Caches (beim 1-Stunden-Cache 5 Minuten vorher, beim 5-Minuten-Cache 1 Minute vorher) eine kurze, gekennzeichnete Nachricht in den Chat, zum Beispiel:

> ⟳ Warmhalten 2/8 (automatisch): Ich überlege noch. Keine Aktion nötig, antworte in einem Satz.

Claude antwortet in einem Satz, und der Cache hält wieder seine volle Laufzeit.

- Höchstens **8 Nachrichten** hintereinander. Schreibst du selbst etwas, beginnt die Zählung von vorn.
- Arbeitet Claude gerade, wartet das Plugin, bis es fertig ist.
- Ausschalten: **Aus** im Seitenfenster oder `/cache warm aus`.
- Schläft der Rechner oder ist die App geschlossen, wird nichts gesendet.

## Gut zu wissen

- Die Summe folgt der Zahl, die Claude Code selbst führt (wie `/cost`): mit Zusammenfassungen des Verlaufs, Hintergrundanfragen und bei fortgesetzten oder abgespaltenen Sitzungen auch den Kosten der Vorgänger-Sitzung. Ergeben die Protokolle mehr, gilt dieser höhere Wert. Die Aufschlüsselung (Hauptchat, Warmhalten, Subagenten) kommt aus den Protokollen; was dort fehlt, steht als eigene Zeile darunter. Nach `/clear` zählt die Summe weiter, die Kosten davor stehen als „Vor /clear“.
- Alle Beträge sind **Schätzungen** zu Listenpreisen, keine Rechnung. Bei einem Abo ist es das API-Gegenstück, nicht das, was du zahlst.
- Bekannt sind alle aktuellen Claude-Modelle (Fable, Mythos, Opus, Sonnet, Haiku) samt Schnellmodus und Haiku-Aufpreis über 100.000 Tokens. Ein neues, noch unbekanntes Modell wird wie Opus 5.5 gerechnet; die Zeile zeigt dann ein ⚠, das Seitenfenster nennt das Modell.
- Die Desktop-App beendet ruhende Sitzungen gelegentlich und startet sie neu (z. B. bei einem Update). Bis zur nächsten Antwort meldet sie dann keinen Cache-Stand. Das Plugin schätzt die Restzeit in dieser Zeit aus der letzten Antwort im Protokoll; im Seitenfenster steht dann „aus Protokoll geschätzt“. Warmhalten und Zähler bleiben über den Neustart erhalten. Solange eine Sitzung nicht läuft, kann das Plugin aber weder etwas anzeigen noch Nachrichten senden.
- Beim ersten Start in einem großen Chat liest das Plugin dessen Protokolle einmal gedrosselt im Hintergrund; die Summe steht sofort, die Aufschlüsselung im Seitenfenster folgt. Danach merkt es sich den Lesestand und liest nur noch Neues.
- Das Plugin liest nur die Protokolldateien der laufenden Sitzung. Es sendet nichts ins Netz außer den Warmhalte-Nachrichten in deinen eigenen Chat.

## Installieren

Voraussetzung: ein aktuelles Claude Code (getestet mit 2.1.341).

**In der Desktop-App:** neben dem Eingabefeld auf **+** klicken, dann **Plugins** → **Add marketplace** und `DrGlanz/cache-keeper` eingeben, danach **Add plugin** und **cache-keeper** wählen.

**Im Terminal** (in einer Claude-Code-Sitzung):

```
/plugin install cache-keeper --marketplace DrGlanz/cache-keeper
```

Die Rückfrage „Add marketplace?“ mit `y` bestätigen, dann den vorgeschlagenen Bereich (User) mit Enter übernehmen. Das Plugin läuft sofort, in dieser und allen neuen Sitzungen.

Claude Code zeigt vor der Installation einen Hinweis, dass ein Plugin eigenen Code auf deinem Rechner ausführt. Den gesamten Code findest du hier im Ordner `claude-code`.

**Aktualisieren:** `/plugin marketplace update cache-keeper`, oder im Plugin-Menü der App. Eine neue Version gilt erst in neu geöffneten bzw. neu gestarteten Chats.
**Entfernen:** `/plugin uninstall cache-keeper`, oder im Plugin-Menü der App.

### Ohne Marketplace (von Hand)

1. Den Ordner `claude-code` aus diesem Repository an einen festen Ort legen, z. B. `C:\Tools\cache-keeper`.
2. In `C:\Users\<Name>\.claude\settings.json` (Mac/Linux: `~/.claude/settings.json`) im Block `"env"` ergänzen:

   ```json
   { "env": { "CLAUDE_CODE_PLUGIN_DIRS": "C:/Tools/cache-keeper" } }
   ```

   Mehrere Plugin-Ordner trennt man unter Windows mit `;`, auf Mac/Linux mit `:`.
3. Eine neue Sitzung starten.

## Aufbau

- `claude-code/`: das Plugin für Claude Code (Hooks, Preise, Tests).
- `.claude-plugin/marketplace.json`: der Katalog, über den Claude Code das Plugin findet.

## Lizenz

MIT, siehe `LICENSE`.
