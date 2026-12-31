# Kopi utenfor Cloudflare

Sikkerhetskopiene til Flylogg, Været, Konto, Kunnskap, Luftrom og Status ligger i R2 på samme Cloudflare-konto som dataene (flights beslutning 0011, wx
beslutning 0007). De tåler feil i koden og feilslettinger, men ikke at kontoen blir borte, låst eller overtatt. Derfor
kopieres de hver natt, kryptert, til en bøtte hos en annen leverandør ([beslutning 0003](decisions/0003-kopi-utenfor-cloudflare.md)).

## Hva som kopieres

Oppsettet står i [`offsite.json`](../offsite.json). I målet heter hver fil `<side>/<nøkkel i kilden>.hn1`.

| Kilde | Hva | Hvor ofte | I målet |
|---|---|---|---|
| `flights-backup` `db/` | Brukertabellene, én fil per dag | Hver natt, filene som er nye | `flights/db/` |
| `flights-backup` `ext/` | Klubbdataene, én hel kopi per uke | Når kopien er hel (har `manifest.json`) | `flights/ext/<dag>/` |
| `flights-backup` `t/`, `img/`, `x/`, `raw/` | Sporene, bildene, klubbsporene og rådataene | En hel kopi hver 28. dag, uten filer som er slettet på siden (merket i `gone/`). Hver natt fylles den siste hele kopien på med nye filer | `flights/files/<dag>/` |
| `wx-backup` `backup/` | Alle tabellene i Været, én hel kopi per uke | Når kopien er hel | `wx/backup/<dag>/` |
| `account-backup` `backup/` | Alle tabellene i Konto, én hel kopi per natt | Når kopien er hel | `account/backup/<dag>/` |
| `knowledge-backup` `backup/` | Innholdet i Kunnskap med alle versjonene (`items`, `versions`), én hel kopi per natt kl. 03:23 UTC | Når kopien er hel | `knowledge/backup/<dag>/` |
| `wx-backup` `daily/` | Oppsettet i Været (kilder, nøkkelnavn, stasjoner, strømmer, områder, kameraer, `app_kv`), én hel kopi per natt fra kl. 02 UTC | Når kopien er hel | `wx/daily/<dag>/` |
| `airspace-backup` `backup/` | Luftromstjenesten: oppsettet og AIP (`app_kv`) og NOTAM hver natt fra kl. 02 UTC, sonene én gang i uka | Når kopien er hel | `airspace/backup/<dag>/` |
| `status-backup` `backup/` | Status: lista over det som utløper (`expiry`), `app_kv`, rapportene og sjekkene, hver natt fra kl. 02 UTC | Når kopien er hel | `status/backup/<dag>/` |

Jobben går første gang kl. 04:17 UTC, etter dagskopien i Flylogg (00:17) og i Konto (03:17), så kopien av Konto er fra samme
natt, og prøver deretter annenhver time til 22:17. GitHub dropper mange planlagte kjøringer (28. og 29.12.2026 gikk
ingen), og en kjøring uten noe nytt å kopiere er ferdig på under ett minutt.
De små settene (`db/`, `ext/` og ukekopiene) tas for alle kildene først, og den store kopien av filene i Flylogg sist,
så en lang kopi av filene ikke bruker opp tiden (`max_minutes`) for Været, Konto og Kunnskap. En kilde som ikke kan leses
(et token uten tilgang til bøtta, en feil hos R2), gjør kjøringen `failed` med feilen i loggen, men stopper ikke de andre.

For en ukekopi (`complete`) leses manifestet i kilden først. Hver del det lister, må finnes i kilden med samme størrelse
og sjekksum (når manifestet har dem), og komme fram til målet med riktig størrelse, før manifestet skrives i målet. Ellers
blir settet ikke merket hel, og neste natt prøver igjen. Målet kan bare listes, ikke leses, så versjonen av kilden hver del
ble kopiert fra, står i navnet på en tom fil ved siden av den: `<del>.sha256-<sum>` når manifestet har sjekksummen, ellers
`<del>.etag-<etag>` med ETag fra listingen av kilden (klubbdataene i Flylogg). Merket skrives etter delen og gjelder bare
når det er nyere enn delen i målet. Er delen endret i kilden siden den ble kopiert, ble kjøringen avbrutt mellom delen og
merket, eller har kilden gått tilbake til en eldre versjon som har et gammelt merke, kopieres delen på nytt før settet
merkes hel. Bøtta har versjoner (kravet for lås), så den nye kopien blir den gjeldende, og den gamle slettes med resten.

Hvert sett har en største alder (`max_age_days`) for den nyeste hele kopien i målet: 2 dager for Konto, Kunnskap, Luftrom, Status og dagskopien av oppsettet i Været, 3 for dagskopiene
i Flylogg, 10 for ukekopiene og 40 for kopien av filene. Over grensen er kjøringen `failed`, og loggen viser alderen per sett.

Rådataene i `wx-raw` og varselarkivet i Været er ikke med ennå. Det er en linje i `offsite.json` når de skal med.

## Sikkerhet

- **Kryptert før det sendes.** Hver fil krypteres for en offentlig nøkkel (X25519, HKDF-SHA256 og AES-256-GCM, formatet står
  i `scripts/offsite-crypto.mjs`). Den private nøkkelen finnes bare i eierens passordbehandler. Verken leverandøren,
  GitHub eller jobben kan lese kopien. Navnet på fila er med i krypteringen, så en fil kan ikke flyttes til et annet
  navn uten at det oppdages.
- **Jobben kan bare liste og skrive.** Tokenet mot R2 kan bare lese bøttene med kopier, ikke dataene. Nøkkelen hos
  leverandøren kan liste og skrive i én bøtte, men ikke lese eller slette.
- **Låst i 30 dager.** Bøtta låser hver fil i 30 dager i samsvarsmodus (compliance): ingen kan slette den før det, heller
  ikke eieren eller noen som har tatt over kontoen hos leverandøren. Siden filene kopieres helt på nytt hver 28. dag, er
  den nyeste hele kopien alltid låst.
- **Slettes etter 40 dager** av regelen i bøtta. Det som slettes på Flylogg, er derfor borte fra kopien utenfor
  Cloudflare etter høyst ti uker (30 dager med merket i `gone/` og 40 dager i kopien). Det står på personvernsiden.
- **Loggen er offentlig**, så den har bare antall og størrelser, aldri filnavn.

## Sette opp (én gang, eieren)

Med Backblaze B2. En annen leverandør med S3 og objektlås virker på samme måte; da lages bøtta og nøkkelen for hånd med
de samme reglene.

1. Lag en konto på backblaze.com og velg regionen **EU Central** når kontoen lages (den kan ikke byttes etterpå).
2. Under Application Keys: lag hovednøkkelen (Master Application Key). Den brukes bare i neste steg.
3. I Cloudflare under R2 → Manage API tokens: lag `hofstadnet-offsite-read` med «Object Read only», bare for bøttene
   `flights-backup`, `wx-backup`, `account-backup` og `knowledge-backup`. Ha verdiene klare til steg 5.
   (`scripts/setup.ps1 -Backup` i hofstadnet/account og `scripts/setup.ps1` i hofstadnet/knowledge legger bøtta si til et
   lesetoken som alt finnes.)
4. I `D:\git\hofstadnet\operations` (oppdatert fra `main`):

   ```powershell
   $env:B2_KEY_ID = Read-Host "keyID"
   $env:B2_KEY = Read-Host "applicationKey"
   node scripts/offsite-setup-b2.mjs hofstadnet-offsite
   Remove-Item Env:B2_KEY_ID, Env:B2_KEY
   ```

   Skriptet lager miljøet `offsite` i GitHub hvis det mangler, bøtta, nøkkelen for jobben (legges i miljøet) og
   nøkkelparet. Det kan kjøres på nytt: bøtta brukes igjen, og en gammel nøkkel for jobben slettes. Nøkkelparet lages bare
   når `public_key` mangler i `offsite.json`, eller med `--new-key`, så en reparasjon ikke bytter nøkkel midt i kopiene.
   Etter et bytte trengs den gamle private nøkkelen til kopiene fra før byttet er slettet (`keep_days`). Lagre den private nøkkelen i
   passordbehandleren med en gang. Slett deretter hovednøkkelen i B2, eller la den ligge bare i passordbehandleren.
5. Legg inn R2-tokenet fra steg 3:

   ```powershell
   gh secret set R2_ACCESS_KEY_ID --repo hofstadnet/operations --env offsite
   gh secret set R2_SECRET_ACCESS_KEY --repo hofstadnet/operations --env offsite
   ```

6. Blokken skriptet skriver ut (adressen, regionen, bøtta og den offentlige nøkkelen), legges i `offsite.json`, og
   `OFFSITE_ENABLED` settes til `"true"` i `github.json`, i én pull request. Kjør `node scripts/apply-settings.mjs --apply`
   eller `gh variable set OFFSITE_ENABLED --repo hofstadnet/operations --body true`.
7. Kjør «Kopi utenfor Cloudflare» med Run workflow. Første kjøring tar med alle filene (rundt 10 GB i desember 2026).

### Ny kilde

En ny bøtte med kopier legges inn som en kilde i `offsite.json`, i samme pull request som tjenesten begynner å skrive
kopien. Bøtta må finnes før tjenesten publiseres med bindingen, og lesetokenet `hofstadnet-offsite-read` må kunne lese
den, ellers blir kjøringen `failed` med `LIST mot <bøtte>: HTTP 403`. Begge deler gjøres av
`scripts/backup-buckets.mjs`, som leser bøttene fra `offsite.json`. Lag først et oppstartstoken i Cloudflare
(Manage Account → Account API Tokens → Create Token → Custom token, utløp 1 dag, med Account: Workers R2 Storage Edit
og Account: Account API Tokens Edit), og kjør i Windows PowerShell:

```powershell
cd D:\git\hofstadnet\operations
git switch main
git pull
$env:CLOUDFLARE_API_TOKEN = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR((Read-Host "Oppstartstokenet" -AsSecureString)))
node scripts/backup-buckets.mjs
node scripts/backup-buckets.mjs --apply
Remove-Item Env:CLOUDFLARE_API_TOKEN
```

Første kommando viser bare planen. Slett oppstartstokenet i Cloudflare etterpå. Nøklene til lesetokenet endres ikke.

## Hente kopien tilbake

Lag en nøkkel som kan lese (Read Only, bare bøtta) hos leverandøren, og slett den etterpå:

```powershell
$env:OFFSITE_ACCESS_KEY_ID = Read-Host "keyID"
$env:OFFSITE_SECRET_ACCESS_KEY = Read-Host "applicationKey"
$env:OFFSITE_PRIVATE_KEY = Read-Host "hn1priv"
node scripts/offsite.mjs --restore flights/db/ D:\gjenoppretting
```

Filene får de samme navnene som i R2-bøttene, under `<side>/`. Til slutt avstemmes de mot hvert `manifest.json` som ble
hentet (sporene og bildene, ukekopiene i Været og klubbdataene). Mangler en fil, har den feil størrelse eller en annen
sjekksum enn manifestet sier (Konto, Været og klubbdataene fra 28.12.2026), sier skriptet hvor mange og avslutter med feil:
da er kopien ikke klar til bruk. Det samme gjelder når prefikset ikke gir noen filer eller ingen manifester, så en
skrivefeil i prefikset eller feil nøkkel ikke ser ut som en vellykket uthenting. Derfra går gjenopprettingen som i flights
(`scripts/restore.mjs`, `docs/funksjoner.md`) og wx (`restore()` i `src/backup.js`). For en hel kopi av filene: velg
den nyeste `flights/files/<dag>/` som har `manifest.json`.

For å øve uten å lese inn noe: `scripts/restore-drill.mjs` henter de nyeste hele kopiene, kontrollerer dem og sletter
mappa etterpå ([restore-drill.md](restore-drill.md)).

## Når jobben feiler

Hver kjøring ender i én av tre tilstander:

| Tilstand | Betyr | Saken |
|---|---|---|
| `complete` | Alt er kopiert, og hver del er kontrollert i målet (finnes, riktig størrelse) før merket ble skrevet | Lukkes |
| `partial` | Tiden gikk ut. Resten tas neste natt, og ingen kopi er merket hel uten alle delene | Blir stående |
| `failed` | En del mangler, eller har feil størrelse eller sjekksum. Ukekopien eller kopien av filene merkes ikke hel, og neste kjøring prøver igjen. Også når den nyeste hele kopien av et sett er eldre enn `max_age_days` | Åpnes |

Saken «Kopien utenfor Cloudflare feilet» åpnes ved `failed` og lukkes av seg selv først når en kjøring er `complete`.
Steget kjører i `bash` med `pipefail`, så en feil i kopieringen ikke skjules av `tee`.

| Feil | Hva |
|---|---|
| `LIST mot flights-backup: HTTP 403` | R2-tokenet er utløpt eller mangler tilgang til bøtta |
| `PUT mot <bøtta>: HTTP 401` eller `403` | Nøkkelen hos leverandøren er slettet eller mangler `writeFiles` |
| `PUT … HTTP 400 InvalidRequest` | Bøtta krever noe nytt for låste filer. Sjekk dokumentasjonen til leverandøren |
| Tiden gikk ut | Ikke en feil (`partial`): resten tas neste natt, og en hel kopi skrives først når alt er med |
| `… filer mangler eller stemmer ikke med manifestet, kopien er ikke merket hel` | En del manifestet lister, mangler i kilden, har feil størrelse eller sjekksum, eller kom ikke fram. Neste kjøring prøver igjen. Mangler delen i kilden, må kopien lages på nytt der |
| `… den nyeste hele kopien i målet er N dager gammel, over grensen` | Kilden har ikke laget en hel kopi, eller den er ikke kommet med på flere netter. Se jobben i siden, og om tiden går ut |
