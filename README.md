# Palabrita

Vokabel-Lern-App für Spanisch (lateinamerikanische Variante, Mexiko und Guatemala) mit Karteikarten, Wiederholungsplan (Spaced Repetition mit „Nochmal“ und „Gewusst“, Ablauf nach dem Vorbild von Anki), Aussprache und Verbtabellen. Läuft komplett im Browser, ist als PWA installierbar und funktioniert offline.

Der Lernfortschritt liegt im Browser (IndexedDB), je Gerät getrennt.

## Lokal testen

Voraussetzung: Node.js 24 und npm (`node -v`, `npm -v`).

```powershell
npm install
npm run dev        # Entwicklung: http://localhost:5173
npm run build      # Produktions-Build nach dist/
npm run preview    # gebaute Version: http://localhost:4173
```

Service Worker, Offline-Betrieb und Installierbarkeit lassen sich nur mit `build` + `preview` prüfen. Auf `localhost` funktioniert die PWA ohne HTTPS, Chrome/Edge zeigen ein Installations-Symbol in der Adressleiste. Im selben WLAN (z. B. vom Handy) geht `npm run preview -- --host`, dort fehlt aber HTTPS, daher sind Installation und Offline-Modus meist nicht verfügbar.

Weitere Befehle:

```powershell
npm test                      # Unit-Tests (SRS, Konjugation, ...)
npm run lint                  # ESLint
npm run validate:vocab        # Vokabeldateien prüfen (Schema, IDs, Dubletten, Verbformen)
```

## Deployment (GitHub Pages)

Die App liegt als statische Dateien (`dist/`) auf GitHub Pages (HTTPS inklusive, kein eigener Server). Der Workflow `.github/workflows/ci.yml` führt auf jedem Pull Request Lint, Format-Check, Tests, Vokabelprüfung und Build aus. Der Workflow `.github/workflows/pages.yml` baut nach dem Merge auf `main` neu und veröffentlicht `dist/`.

Einmalige Einrichtung:
1. Repo auf GitHub: *Settings → Pages → Build and deployment → Source: GitHub Actions*.
2. Unter *Actions → Pages → Run workflow* den Workflow starten.
3. Eigene Domain: Beim DNS-Anbieter einen `CNAME`-Eintrag `palabrita` → `fabiankonig.github.io` anlegen (ohne abschließenden Punkt eintragen, falls der Anbieter das verlangt). Danach unter *Settings → Pages → Custom domain* `palabrita.fabiankonig.de` eintragen und *Enforce HTTPS* aktivieren, sobald GitHub das Zertifikat ausgestellt hat. Die Datei `public/CNAME` hält die Domain bei jedem Deploy fest.
   Die Domain `fabiankonig.de` ist bei GitHub verifiziert (*Settings → Pages* im Account, Domain hinzufügen). Dafür liegt ein TXT-Eintrag `_github-pages-challenge-FabianKonig.fabiankonig.de` beim DNS-Anbieter. Er muss dort bleiben.
4. Die URL steht im Deploy-Job (erwartet: `https://palabrita.fabiankonig.de/`). Die alte Adresse `https://fabiankonig.github.io/palabrita/` leitet dorthin weiter.

Aktualisieren: Jeder Push auf `main` (in der Praxis der Merge eines Pull Requests) startet den Workflow `pages.yml` und veröffentlicht die neue Version, sofern der Build gelingt. Die Tests laufen nicht erneut, sondern vorher im Pull Request (`ci.yml`). Zusätzlich lässt sich `pages.yml` unter *Actions → Pages → Run workflow* manuell starten.

Schutz von `main` (Settings → Rules → Rulesets, Ruleset `protect-main-branch`): Änderungen nur per Pull Request, nur Squash-Merge, lineare Historie, Pflicht-Check `check` (aus `ci.yml`) und „Require branches to be up to date before merging“, Bypass-Liste leer. Nur so gilt: Was auf `main` landet, wurde in genau diesem Stand geprüft. Auto-merge ist in den Repo-Einstellungen erlaubt: Gemergt (oder Auto-merge für einen PR aktiviert) wird vom Nutzer oder von einem Agenten auf dessen ausdrückliche Freigabe für den jeweiligen PR. Alle Einstellungen im Detail: `docs/SPEC.md` §16.

Der Lernfortschritt (IndexedDB) ist an die Adresse (Origin) gebunden. Eine neue Adresse startet leer.

## Installation auf dem Handy

- **Android (Chrome):** Seite öffnen, Menü ⋮ → „App installieren“ bzw. „Zum Startbildschirm hinzufügen“.
- **iPhone (Safari):** Seite in **Safari** öffnen, Teilen-Symbol → „Zum Home-Bildschirm“. Andere Browser auf dem iPhone können keine Web-Apps installieren.

## Daten und Datenschutz

- Alles läuft im Browser, es gibt kein Backend, keine Tracker und keine Konten.
- Quelle der Vokabeln: [Wiktionary](https://de.wiktionary.org) und [spanische Wiktionary](https://es.wiktionary.org), Inhalte unter CC BY-SA.

## Projektaufbau

Siehe `docs/SPEC.md` (Anforderungen und Technik, eine Datei), `docs/TASKS.md` (offene Aufgaben), `docs/VOKABELN.md` (Themen und Qualitätsregeln der Vokabeln) und `docs/ABNAHME.md` (Abnahmeprotokoll). Hinweise für KI-Agenten: `AGENTS.md`. Vokabeln liegen als JSON je Thema in `public/vocab/`, Verbformen werden aus `tags` und `overrides` generiert (`src/domain/conjugation`).

## Lizenz und Quellen

- **Code und eigene Inhalte:** © 2026 Fabian König. Alle Rechte vorbehalten (siehe `LICENSE`). Der Quellcode steht ohne Lizenz im Repository. Er ist einsehbar, darf aber ohne ausdrückliche schriftliche Erlaubnis nicht genutzt, kopiert, verändert, weiterverbreitet oder zum Training von KI-Modellen verwendet werden (ausgenommen das Ansehen und Forken innerhalb von GitHub laut GitHub-Nutzungsbedingungen). Ein Nutzungsvorbehalt für Text- und Data-Mining nach § 44b Abs. 3 UrhG ist erklärt.
- **Vokabeln und Testdaten:** Die Vokabellisten in `public/vocab/` stammen aus bzw. beruhen auf [Wiktionary](https://de.wiktionary.org) und [Wiktionary (spanisch)](https://es.wiktionary.org). Die Inhalte stehen unter [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/deed.de). Urheber sind die jeweiligen Wiktionary-Mitwirkenden (Versionsgeschichte der einzelnen Seiten). Die Inhalte wurden ausgewählt, gekürzt, ergänzt und umstrukturiert. Für diese Dateien gilt weiterhin CC BY-SA 4.0 (Weitergabe unter gleichen Bedingungen), die Code-Regelung oben gilt für sie nicht. Siehe auch `public/vocab/NOTICE.md`.
