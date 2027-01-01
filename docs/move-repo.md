# Flytte et repo til et nytt repo

`scripts/move-repo.mjs` lager et nytt repo med samme navn og bare én commit med innholdet i `main`, når historikken
ikke skal følge med. Gamle commits, pull requests, saker og grener blir igjen i det gamle repoet til det slettes.
Det er laget for repoene som har miljøet `flytting` og arbeidsflyten Flytting (`.github/workflows/flytting.yml` og
`scripts/flytting/`), nå wx og flights. Beslutningen står i [0004](decisions/0004-flytte-repo-uten-historikk.md).

Skriptet kjøres lokalt av en eier, med `gh` innlogget, fra mappen til operations:

```powershell
gh auth refresh -h github.com -s repo,workflow,read:org,delete_repo
node scripts/move-repo.mjs wx flights --terms <ordlista>          # planen, endrer ingenting
node scripts/move-repo.mjs wx flights --terms <ordlista> --move   # flytter, publiserer og kontrollerer
node scripts/move-repo.mjs wx flights --verify                    # kontrollen igjen, når som helst
node scripts/move-repo.mjs wx flights --delete                    # sletter de gamle, se under
```

`--terms` er ordlista med navn som ikke skal stå i repoet (samme som hemmeligheten `SOURCE_TERMS`), én per linje
eller kommadelt. Lagre den som UTF-8 (`Set-Content -Encoding UTF8`): skriptet leser også UTF-16 fra `>` i Windows
PowerShell, men stopper ved annet. Ordene og hemmelighetene skrives aldri ut. Kopiene og tilstanden legges i `--backup` (standard `../flytting`, ved siden av
operations). Skriptet kan kjøres på nytt: hvert steg ser hva som alt er gjort, og det stopper ved første feil.

## Hva `--move` gjør

1. Stopper hvis det gamle repoet har åpne pull requests, mangler Flytting på `main`, eller hvis et ord fra ordlista
   står i filene i `main` (også filnavn). Lockfila `package-lock.json` sjekkes ikke, som i `check-sources`.
2. `apply-settings --repo <navn> --apply`, så miljøet `flytting` finnes i det gamle.
3. Tar en full kopi: `git clone --mirror` (alle grener og PR-er), en `git bundle`, og alle saker og PR-er med
   kommentarer og kommentarer i koden som JSON. Vurderinger (godkjent, endringer ønsket) og Actions-logger er ikke med.
4. Gir det gamle navnet `<navn>-gammel` og stopper arbeidsflytene der, unntatt Flytting, så ingenting publiseres
   eller varsles to ganger. Hvilke som ble stoppet, står i tilstandsfila.
5. Lager det nye repoet fra `repo-template`, med synligheten i `github.json`, stopper Actions der og pusher én commit
   med treet fra `main` (samme tre-SHA). Stopper hvis en fil fra malen mangler.
6. `apply-settings --repo <navn> --apply`: innstillinger, regelsett, miljøer, variabler og sikkerhetsoppsett.
   Actions slås på igjen her.
7. Hemmelighetene: skriptet henter de offentlige nøklene til miljøene i det nye repoet og starter Flytting i det
   gamle. Én jobb per miljø får bare hemmelighetene som står for miljøet i `github.json` (listet i
   `flytting.yml`, og holdes like), krypterer dem med nøkkelen (sealed box, som `gh secret set`), og skriptet
   legger de krypterte verdiene inn i det nye og sletter artefakten. Klartekst forlater aldri Actions. Mangler det
   gamle et navn fra `github.json`, stopper skriptet med `gh secret set`-kommandoen for det gamle repoet (eller
   `--allow-missing`). `SOURCE_TERMS` legges inn fra `--terms`.
8. Starter Infrastruktur og Build på `main` i det nye. Vil infra endre noe, venter kjøringen på godkjenning i miljøet
   `cloudflare`, og kontrollen er rød til planen er lest.
   Fram til testpilotene er med har `cloudflare` ingen godkjennere ([0006](decisions/0006-cloudflare-uten-godkjenning.md)), så
   apply kjører med en gang.
9. Kontrollen (samme som `--verify`).

Godkjenningene i `flytting` og `cloudflare` (for Flytting) gjør skriptet selv med tokenet til den som kjører det.

## Hemmeligheter i eldre form (`--fill`)

Mangler det gamle repoet hemmeligheter fra `github.json` fordi det har dem i en eldre form (for eksempel nøkler som egne
hemmeligheter i stedet for samlet), kan `--fill` lage dem før `--move`. Det kjører Flytting i repoet selv, med bare de
manglende navnene og repoets egne nøkler, og legger resultatet inn i samme repo. Hvordan de lages, står i
`seal.mjs` i repoet, og må fjernes fra repoet igjen før `--move` hvis det nevner navn som ikke skal være med.
`--fill` nekter når flyttingen alt er startet.

## Kontrollen

Grønn når den første commiten i det nye repoet er den fra flyttingen, med samme tre som `main` i det gamle (så lenge det finnes; nye PR-er etter flyttingen er greit), `apply-settings --check` ikke finner avvik
(også navnene på hemmelighetene), og siste Build og Infrastruktur på `main` er grønne, med jobben `deploy`.

## Hva følger med, og hva ikke

| | |
|---|---|
| Følger med (samme navn) | Lenker og kopier av kontraktene (`crosscheck.json`), statussiden, Samspill, appene med tilgang til alle repoene, `github.json` |
| Uendret i Cloudflare | Workerne, D1, R2, Access, tokenene, state for OpenTofu: alt er knyttet til kontoen, ikke repoet. Workeren går hele tiden, også innsamlingen |
| Lages på nytt | Miljøer, regelsett, variabler og sikkerhetsoppsett (`github.json`), hemmelighetene (kopiert) |
| Følger ikke med | Commits før flyttingen, pull requests, saker, grener, Actions-historikk, utgivelser og varsler. De ligger i kopien |
| For hånd | Prosjekter og verktøy utenfor GitHub som kobler til repoet etter id, ikke navn, må kanskje kobles til på nytt |

Numrene på pull requests og saker starter på 1 igjen i det nye repoet, så «PR 113» i notater og
beslutningsnotater fra før peker på det gamle (kopien). Skriv repo og dato når det er tvetydig.

Lokale kloner peker på samme adresse, men historikken er ny: klon på nytt, eller `git fetch` og
`git reset --hard origin/main` i en ren klon. Grener fra før flyttingen kan ikke slås sammen i det nye.

## Tilbake

Til `--delete` er kjørt, går `node scripts/move-repo.mjs <navn> --rollback` tilbake: det sletter det nye repoet
(bare hvis det er laget fra malen og har høyst to commits, og etter at navnet er skrevet inn), gir det gamle navnet
tilbake og slår på arbeidsflytene som ble stoppet. Hemmeligheter og miljøer har hele tiden vært i det gamle. Kjør så
Build på `main` der for å publisere fra det igjen.

## Slette det gamle

`--delete` kjører kontrollen og nekter når den ikke er grønn, når kopien mangler eller ikke kan leses
(`git bundle verify`), eller når det gamle har åpne pull requests eller saker (`--allow-open` overstyrer de to siste).
Så må `<org>/<navn>-gammel` skrives inn. Slettingen kan ikke angres hos GitHub. Kopien i backup-mappa er da det
eneste som finnes av historikken: legg den der den tas vare på, ikke i et repo.
