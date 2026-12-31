# Øvelse i gjenoppretting

En sikkerhetskopi er bare verdt noe hvis den kan leses inn igjen. Øvelsen viser at kopiene av Flylogg, Konto, Været og Kunnskap
kan hentes tilbake til egne testdatabaser (og Luftrom og Status fra 1.1.2027), hvor lang tid det tar, og hvor gamle data som mistes. Den rører aldri
databasene, bøttene eller hemmelighetene i drift: den leser kopiene og leser fra driften for å sammenligne, og skriver bare
i testdatabaser som lages for øvelsen og slettes etterpå.

Øvelsen gjøres etter hver endring i hvordan kopiene lages, og ellers én gang i kvartalet.

## Hvor gamle data som mistes, og hvor lang tid det tar

| Data | Kopi | Mister høyst | Tid å lese inn (28.12.2026) |
|---|---|---|---|
| Flylogg, brukertabellene (`flights-backup` `db/`) | Hver natt kl. 00:17 UTC | Ett døgn. For feil i drift er tidsreisen i D1 bedre (30 dager tilbake, på minuttet): `wrangler d1 time-travel restore` | 5 s (853 turer) |
| Flylogg, klubbdataene (`flights-backup` `ext/`) | Hver uke | En uke. Det som mangler, hentes inn igjen fra kilden | Ca. 17 min (759 244 turer) |
| Flylogg, spor og bilder (`t/`, `img/`, `x/`, `raw/`) | Fortløpende | Det som kom etter siste kjøring. `raw/` var ikke kopiert før 31.12.2026 (rettet i flights #182) | 44 filer til en testbøtte på under 1 min (31.12.2026) |
| Konto (`account-backup`) | Hver natt kl. 03:17 UTC | Ett døgn | 6 s |
| Værets oppsett (`wx-backup` `daily/`) | Hver natt fra kl. 02 UTC (fra 1.1.2027) | Ett døgn | Ikke øvd ennå: samme innlesing som ukekopien, ca. 2 500 rader |
| Luftrom (`airspace-backup`) | Oppsettet og NOTAM hver natt fra kl. 02 UTC, sonene én gang i uka (fra 1.1.2027) | Ett døgn for oppsettet. Sonene hentes også på nytt fra kilden | Ikke øvd ennå |
| Status (`status-backup`) | Hver natt fra kl. 02 UTC (fra 1.1.2027) | Ett døgn | Ikke øvd ennå |
| Kunnskap (`knowledge-backup`) | Hver natt kl. 03:23 UTC, med alle versjonene av innholdet | Ett døgn. Innholdet står ikke i Git | 41 s gjennom API-et (44 + 77 rader) |
| Været (`wx-backup`) | Hver uke. Kopien tar rundt ett og et halvt døgn å lage (29.–31.12.2026) | En uke av målingene, pluss tiden kopien tar. Målingene fra de åpne kildene kan hentes inn igjen | Kontroll av alle delene 4 min. Innlesing ca. 1 300 rader/s gjennom API-et: oppsettet og stasjonene 2 min, alle 12,7 mill. rader anslått 2,5–3 timer |
| Kopien utenfor Cloudflare | Hver natt fra kl. 04:17 UTC, nye forsøk annenhver time | Det samme som over, pluss tiden fram til kopieringen. Går ingen kjøring, blir kopien eldre uten varsel (se resultatene 29.12.) | Ca. 1 min for alt unntatt sporene (ca. 45 MB) |

## Mål for hvor mye som kan mistes og hvor lenge det kan ta

Målene under er utgangspunktet fra gjennomgangen 31.12.2026, sammenlignet med det som er målt. «Mister høyst» (RPO) er
hvor gamle data man kan ende med. «Tilbake innen» (RTO) er tiden fra beslutningen om å gjenopprette til tjenesten virker
igjen, med testdatabase, innlesing og kontroll. Målene kan endres når kostnad eller bruk tilsier det.

| Tjeneste | Mister høyst, mål | Målt | Tilbake innen, mål | Målt | Holder? |
|---|---|---|---|---|---|
| Konto | 24 t | Ett døgn | 1 t | 6 s innlesing | Ja |
| Flylogg, brukertabellene | 24 t | Ett døgn (tidsreise i D1 på minuttet) | 2 t | 5 s innlesing | Ja |
| Flylogg, spor og bilder | 24 t | Det som kom etter siste kjøring | 2 t | 44 filer byte-like med driften, kan leses som spor | Ja, for `t/`, `img/` og `x/`. `raw/` fra flights #182 |
| Værets oppsett (stasjoner, kilder, kameraer) | 24 t | Ett døgn (dagskopien fra 1.1.2027, wx #164) | 1 t | 2 min innlesing | Ja, når dagskopien går |
| Værets målinger | 7 døgn | En uke pluss halvannet døgn | 6 t | 2,5–3 t anslått | Nesten: kopien tar for lang tid å lage |
| Kunnskap | 24 t | Ett døgn | 2 t | 41 s innlesing | Ja |
| Luftrom | 24 t for oppsettet | Ett døgn (airspace #34, fra 1.1.2027) | 2 t | Ikke øvd | Øves når første kopi finnes |
| Status | 24 t | Ett døgn (status #99, fra 1.1.2027) | 2 t | Ikke øvd | Øves når første kopi finnes |

Det som ikke holder, er notert under «Gjenstår» nederst.

## Del 1: kopien i Cloudflare til testdatabaser

For hver database:

1. Lag en tom testdatabase, for eksempel `restore-drill-flights`. Bruk aldri navnet på en database i drift.
2. Les den nyeste hele kopien med skriptet i repoet til tjenesten, og kjør SQL-en mot testdatabasen:
   - Flylogg: `node scripts/restore.mjs <dag>.json.gz > drill.sql` (brukertabellene) og `--plan` for klubbdataene
     (`docs/funksjoner.md` i flights). Indeksene er med i kopien.
   - Konto: `node scripts/restore.mjs <mappe> drill.sql --behold-tokener --med-tilganger` (README i account). Tabellene
     lages med skjemaet i `src/store.js` først, fordi kopien ikke har det.
   - Været: `restore()` i `src/backup.js` i wx, mot en testbase.
   - Kunnskap: `node scripts/restore.mjs` i knowledge (README der), mot en testbase.
   - Luftrom og Status: `node scripts/restore.mjs <mappe> drill.sql` i airspace og i `worker/` i status. Skjemaet og
     indeksene er med i manifestet, så SQL-en kan kjøres rett mot en tom testbase.
   - Værets oppsett: `restore()` med `daily: true`.
3. Kontroller testdatabasen (`PRAGMA quick_check`), tell radene per tabell, og sammenlign rad for rad med driften:
   SHA-256 av hver rad i begge, så ingen innhold trenger å vises. Rader som er endret etter at kopien ble laget, er
   ventet. Alt annet er en feil.
4. Slett testdatabasene.

Rapporten fra øvelsen har bare antall, tider og kolonnenavn, aldri innhold.

## Del 3: tjenesten selv på den gjenopprettede kopien

Del 1 og 2 viser at radene og bytene kommer tilbake. Del 3 viser at tjenesten virker på dem: koden i repoet kjøres
lokalt (Miniflare, `wrangler dev`) mot en egen lokal database med kopien. Ingenting i drift brukes. Gjøres av eieren
med mappa fra del 2 (`--behold`), som slettes etterpå.

Kunnskap (prøvd 31.12.2026 med oppdiktet innhold: kopien leses inn i en tom database, forsiden og leksjonene vises, og
det som var slettet, er fortsatt slettet):

```powershell
cd D:\git\hofstadnet\knowledge
git switch main
git pull
$dag = (Get-ChildItem D:\gjenoppretting-ovelse\knowledge\backup | Sort-Object Name | Select-Object -Last 1).FullName
node scripts\restore.mjs $dag D:\gjenoppretting-ovelse\kunnskap.sql
npx.cmd wrangler d1 execute hofstadnet-knowledge --local --persist-to .state-ovelse --file D:\gjenoppretting-ovelse\kunnskap.sql
npx.cmd wrangler dev --persist-to .state-ovelse
```

Åpne http://localhost:4346/ og se at fagene, en leksjon med tegning og en eksempeldag vises. Stopp med Ctrl+C, og
slett `.state-ovelse` og mappa:

```powershell
cd D:\git\hofstadnet\knowledge
Remove-Item -Recurse -Force .state-ovelse
Remove-Item -Recurse -Force D:\gjenoppretting-ovelse
```

Konto og Flylogg gjøres på samme måte med skriptet `scripts/restore.mjs` i hvert repo (README der) og
`--persist-to .state-ovelse`. Konto trenger skjemaet først (se del 1). Været er for stort til å leses inn lokalt på kort
tid: der er del 1 kontrollen.

Del 2 kontrollerer også koblingene mellom tabellene (`RELATIONS` i `scripts/restore-drill.mjs`): at hver tilgang og hvert
token hører til en person i kopien, hver tur til en bruker, hver måling, strøm og hvert kamera til en stasjon, og hver
gjeldende versjon i Kunnskap til en lagret versjon. Kopien av Været tas over halvannet døgn, så en stasjon som er lagt
til mens kopien ble laget, kan gi et brudd. Det er da ekte: kopien er ikke ett øyeblikksbilde. De samme koblingene ble
kontrollert i drift 31.12.2026 uten brudd (felles strømmer i Været har stasjonen `*` og peker ikke på én stasjon).

## Del 2: kopien utenfor Cloudflare

Gjøres av eieren, fordi bare eieren har den private nøkkelen. Skriptet henter den nyeste hele kopien av Konto,
brukertabellene og klubbdataene i Flylogg, Været og dagskopien av oppsettet, Kunnskap, Luftrom og Status, dekrypterer den til en mappe, kontrollerer hver del mot manifestet,
teller radene og skriver et fingeravtrykk per sett. Mappa slettes til slutt. Med hovednøkkelen hos Backblaze lager
skriptet selv en lesenøkkel bare for bøtta, som gjelder i én time og slettes etterpå.

I `D:\git\hofstadnet\operations` (oppdatert fra `main`), i Windows PowerShell:

```powershell
cd D:\git\hofstadnet\operations
git switch main
git pull
$hemmelig = { param($tekst) [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR((Read-Host $tekst -AsSecureString))) }
$env:B2_KEY_ID = Read-Host "keyID for hovednøkkelen i Backblaze"
$env:B2_KEY = & $hemmelig "applicationKey for hovednøkkelen"
$env:OFFSITE_PRIVATE_KEY = & $hemmelig "hn1priv fra passordbehandleren"
node scripts/restore-drill.mjs D:\gjenoppretting-ovelse
Remove-Item Env:B2_KEY_ID, Env:B2_KEY, Env:OFFSITE_PRIVATE_KEY
```

Uten hovednøkkelen: lag en nøkkel under Application Keys med «Read Only», bare for bøtta `hofstadnet-offsite`, sett
`OFFSITE_ACCESS_KEY_ID` og `OFFSITE_SECRET_ACCESS_KEY` i stedet for `B2_KEY_ID` og `B2_KEY`, og slett nøkkelen etterpå.

Fingeravtrykket er SHA-256 over lista `<nøkkel i kilden> <sha256 av fila>`, sortert, uten `manifest.json` (det er
kontrollert mot delene, og API-et til R2 gir det ikke alltid tilbake byte for byte). Det samme regnes ut på filene i R2.
Er de like, gir kopien utenfor Cloudflare de samme bytene tilbake som kopien som er lest inn i del 1, og da virker
gjenopprettingen fra den på samme måte.

Sporene og bildene er for store til å hentes hver gang. Skriptet henter et fast utvalg fra den nyeste hele kopien av
filene: nøklene der SHA-256 av nøkkelen begynner med `00`, omtrent én av 256 (rundt 180 filer i desember 2026).
Størrelsen kontrolleres mot manifestet, og fingeravtrykket for utvalget regnes ut på samme måte i R2. Utskriften har bare datoer, tabellnavn, antall og sjekksummer, så den kan limes
inn i en sak eller i chatten.

## Resultater

### 28.12.2026

Del 1, kopien i Cloudflare (testdatabasene er slettet):

- **Flylogg, brukertabellene** (kopien fra 00:20 UTC): 8 tabeller, 863 rader og 5 indekser lest inn på 5 s,
  `quick_check` i orden. Mot driften kl. 23 UTC: alle rader finnes, og alle er like unntatt de som er endret etter
  kopien (5 turer, 4 innstillinger og sist sett for brukeren). `app_kv` var ikke med i denne kopien; den er med fra
  29.12. (flights #58).
- **Konto** (kopien fra 03:17 UTC): alle fem delene stemte med sjekksummen i manifestet, lest inn på 6 s. Mot driften:
  bare sist sett er endret. `prefs` (2 rader i drift) var ikke med i denne kopien; den er med fra 29.12.
- **Klubbdataene og Været**: øvd samme dag kl. 13 UTC med de samme kopiene (25.12.), alt stemte. Kopien av Været fra 25.12.
  mangler oppsettet (`sources`, `auth_keys`, `cameras`, `app_kv`, `places`); den neste hele kopien har det.
- Ikke i noen kopi, med vilje: økter, API-nøkler, koblinger, målinger og tall som regnes ut på nytt. Konkurransene og
  tekstene om startstedene hentes inn igjen fra kildene.

### 29.12.2026, del 2: kopien utenfor Cloudflare

Kjørt av eieren kl. 09:53 UTC med en lesenøkkel som ble slettet etterpå:

- **Flylogg, brukertabellene**: kopien fra 27.12., 1 fil på 1,4 s, 863 rader. Fingeravtrykket er likt det i R2: samme
  bytes som kopien som ble lest inn i del 1.
- **Klubbdataene**: kopien fra 25.12., 38 filer på 17 s, alle 759 244 turer, stemmer med manifestet (størrelse og antall
  rader; denne kopien har ikke sjekksum per del).
- **Været**: kopien fra 25.12., 41 filer på 15 s, alle radene, fingeravtrykket likt det i R2.
- **Konto**: ingen hel kopi i målet.

Funnet: jobben hadde ikke gått siden 27.12. kl. 08:56 UTC. GitHub startet ingen av de planlagte kjøringene 28. og 29.12.
(også Samspill, som skal gå hver time, gikk bare fire ganger på 32 timer). Konto kom med i jobben 28.12. og var derfor
aldri kopiert, og dagskopiene av Flylogg fra 28. og 29.12. manglet. Kontrollen av alder (`max_age_days`) går bare når
jobben går, så ingenting varslet. Rettet ved å prøve annenhver time. En manuell kjøring 29.12. kl. 09:53 UTC tok igjen alt på 13 min: Konto 28. og 29.12., dagskopiene
av Flylogg og 11 968 nye spor og bilder. Varselet utenfra kom samme dag: Status henter de siste kjøringene hver time og
sender e-post når jobben ikke har lykkes på 30 timer (`src/schedules.js` i hofstadnet/status, under Avhengigheter i
Avansert).

### 31.12.2026: Været

Ukekopien fra 29.12. (`backup/2026-12-29/`, ferdig 31.12. om morgenen, 15 tabeller, 12,7 millioner rader). Testdatabasen
`restore-drill-wx` er slettet.

- Alle 2 552 deler (182 MB) stemte med sjekksummen og antall rader i manifestet. Det tok 4 min å lese og kontrollere dem.
- Lest inn: alle tabellene unntatt målingene (132 000 rader, også oppsettet `sources`, `auth_keys`, `cameras`, `app_kv` og
  `places`, som manglet i kopien fra 25.12.), og en prøve på 100 000 timer (`obs_hour`) og 50 000 målinger (`obs`). Det
  gikk med ca. 1 300 rader i sekundet, så alt tar 2,5–3 timer. Hele innlesingen ble ikke gjort, fordi den skriver
  12,7 millioner rader og bruker en fjerdedel av det som er med i planen for en måned. Skjemaet ble tatt fra driften.
- Mot driften: alle radene i oppsettet er like. Stasjonene, strømmene og kameraene har de samme radene; det som er
  endret, er felt som oppdateres hele tiden (varsel, batteri, neste henting, siste bilde). `app_kv` har 19 av 44 rader:
  tilstanden til jobbene er ikke med, med vilje. `model_days` har 59 808 av 63 419: varslene som er hentet etter kopien.
  For de samme stasjonene og tidene som prøven har driften 2 % flere timer og 12 % flere målinger, alt kommet etter at
  kopien av den stasjonen ble tatt.
- Merk: tabellene er kopiert til ulik tid over rundt halvannet døgn, så kopien er ikke ett øyeblikksbilde. Det er greit for
  målingene, som bare legges til, men oppsettet kan være opptil to døgn eldre enn målingene.

### 31.12.2026: Kunnskap

Del 1, kopien fra 03:23 UTC (`knowledge-backup` `backup/2026-12-31/`). Testdatabasen `restore-drill-knowledge` er slettet.

- Begge delene (`items`, `versions`) stemte med sjekksummen og antall rader i manifestet.
- Lest inn rad for rad gjennom API-et på 41 s, `quick_check` i orden.
- Mot driften med SHA-256 per rad: alle 44 rader i `items` og alle 77 versjoner er like, ingen mangler og ingen er endret.
- Kunnskap kommer med i kopien utenfor Cloudflare fra denne endringen. Del 2 øves når den første hele kopien ligger der.

### 31.12.2026: Spor og bilder i Flylogg

Del 1 med kopien i Cloudflare (`flights-backup`). Testbøtta `restore-drill-files` er slettet.

- Alle 458 spor (`t/`) og 2 bilder (`img/`) i driften finnes i kopien med samme størrelse.
- 44 tilfeldige filer (spor, klubbspor, bilder) ble hentet fra kopien: 26 sammenlignet direkte, 18 skrevet til en egen
  testbøtte, lest tilbake og sammenlignet. Alle var byte-like med driften (SHA-256). Sporene kunne leses: IGC med
  B-linjer, KML med punkter, klubbsporene pakket med gzip.
- Klubbsporene (`x/`) var kopiert til 43 349 filer (2,5 GB) av en første gjennomgang som ikke er ferdig.
- **Funn:** rådataene fra kilden (`raw/`, 1 968 filer) var ikke kopiert i det hele tatt. Prefiksene kopieres i rekkefølge,
  og `x/` hadde brukt opp alle kjøringene siden 24.12. Rettet i flights #182: `raw/` kopieres før `x/`.
- Del 2 (utvalget fra kopien utenfor Cloudflare) kjøres av eieren med `restore-drill.mjs` neste gang.

## Gjenstår

- **Værets oppsett, Luftrom og Status** har dagskopi fra 1.1.2027. Øves med del 1 og del 2 når de første kopiene finnes.
- **Værets målinger**: kopien tar halvannet døgn å lage og er ikke ett øyeblikksbilde. Hele innlesingen (12,7 mill. rader)
  er ikke øvd, fordi den skriver like mye som en fjerdedel av månedens plan. Del 1 kontrollerer alle delene.
- **Spor og bilder i Flylogg**: del 1 er øvd 31.12.2026. Del 2 (utvalget) kjøres neste gang eieren kjører skriptet.
  Første kopi av klubbsporene er ikke ferdig, og `raw/` kommer med etter flights #182.
