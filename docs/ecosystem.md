# Økosystemet

Alle sidene i hofstadnet på ett sted: hva de gjør, hvor koden ligger, hva de deler og hvem som eier hva. Detaljene står
i hvert repo. Gjenoppbyggingen står i [rebuild.md](rebuild.md).

## Sidene

| Side | Repo | Hva | Kjører på | Data |
|---|---|---|---|---|
| hofstad.net | hofstadnet-web | Hjemmesiden, statisk (Astro) | Worker `hofstadnet-web` (Workers Builds) | Ingen |
| flights.hofstad.net (Flylogg) | flights | Flyloggen: turer, spor, klubbdata, tilgangslista | Worker `flights` | D1 `flights` og `flights-ext`, R2 `flights-tracks` og `flights-backup` |
| wx.hofstad.net (Været) | wx | Værmålinger, kart, API og MCP | Worker `wx` | D1 `wx`, R2 `wx-raw` og `wx-backup` |
| (ingen adresse) | wx, mappa `fc/` | Varslene fra værmodellene og treffsikkerheten | Worker `wx-fc` | D1 `wx-fc` |
| (ingen adresse) | airspace | Det felles luftrommet for Flylogg og Været, hentet én gang i døgnet | Worker `hofstadnet-airspace` | D1 `hofstadnet-airspace`, R2 `airspace-backup` |
| (ingen adresse, vises som `/konto/` på sidene) | account | Felles konto: nivåer, tilgang per side og tokener for Flylogg, Været og Status. Tas i bruk side for side | Worker `hofstadnet-account` | D1 `hofstadnet-account`, R2 `account-backup` |
| (ingen adresse, vises som `/kunnskap/` på app.hofstad.net) | knowledge | Kunnskap: kurs og guider for piloter, bak innlogging. Innholdet står i databasen, ikke i repoet | Worker `hofstadnet-knowledge` | D1 `hofstadnet-knowledge`, R2 `knowledge-backup` |
| (ingen adresse, egen Cloudflare-konto) | token-rotator | Fornyer Cloudflare-tokenene til Actions hver natt og melder til Status | Worker `hofstadnet-token-rotator` | KV `token-rotator-state` |
| app.hofstad.net (prøve) | app | Den samlede siden: Flylogg, Været og Status under `/flylogg/`, `/vaeret/` og `/status/`, et tynt skall over service binding | Worker `hofstadnet-app` | Ingen |
| status.hofstad.net (Status) | status, mappa `worker/` | Den felles statussiden, med «Avansert» for eieren | Worker `hofstadnet-status` | D1 `hofstadnet-status`, R2 `status-backup` |
| hofstadnet.github.io/status/ | status | Reservesiden (Upptime), som virker uten Cloudflare | GitHub Pages | Historikken i repoet |

Sikkerhetskopiene i `flights-backup`, `wx-backup`, `account-backup`, `knowledge-backup`, `airspace-backup` og `status-backup` kopieres hver natt kryptert til en bøtte utenfor Cloudflare av
operations ([offsite.md](offsite.md)).

Repoene uten egen side: operations (innstillingene i GitHub, revisjon, sårbare npm-pakker, sertifikater, utløp, kopien utenfor Cloudflare), guidelines (felles
retningslinjer), repo-template (malen for nye repoer) og `.github` (felles filer for organisasjonen).

## Slik henger det sammen

```mermaid
flowchart LR
  user["Nettleseren"] -->|"/api/ bak Access"| flights["flights"]
  user -->|"/api/ bak Access"| wx["wx"]
  user -->|"Avansert bak Access"| status["hofstadnet-status"]
  user --> web["hofstadnet-web"]
  flights -->|"WxApi"| wx
  wx -->|"FlightsAccess"| flights
  wx -->|"FcApi"| fc["wx-fc"]
  fc -->|"WxApi"| wx
  flights -->|"AirspaceApi"| airspace["hofstadnet-airspace"]
  wx -->|"AirspaceApi"| airspace
  flights -->|"StatusIngest hvert 5. min"| status
  wx -->|"StatusIngest hvert 5. min"| status
  upptime["Upptime i GitHub Actions"] -->|"sjekker utenfra"| web
  upptime --> flights
  upptime --> wx
  status -->|"leser resultatene"| upptime
```

- **Innlogging:** ett Access-team og én Google-innlogging for flights, wx og status. Access står bare foran `/api/`, og
  hver Worker sjekker JWT-en selv. Etter innlogging på én side kommer man inn på de andre uten å trykke (hintet
  `hn_innlogget` på domenet, beslutning 0028 i flights). «Logg ut» logger ut overalt.
- **Tilgang:** tilgangslista eies av Flylogg. wx spør Flylogg over `FlightsAccess`. Status slipper bare inn eieren.
- **Bindingene** går begge veier mellom flights og wx, og mellom wx og wx-fc. Publiseres en Worker som en annen binder
  til, må den finnes først. Ny Worker publiseres derfor før bindingen legges inn hos de andre.
- **Status:** flights og wx sender driftsstatus til status (kontrakten `hofstadnet-status/1`). En tjeneste som ikke
  har sendt på 15 minutter, vises som stille. Upptime sjekker sidene utenfra og er reserve.

## Kontrakter og samspill

Det én Worker sender til en annen, har en kontrakt som eies av ett repo. De andre har en kopi, og testene i hvert repo
sjekker koden mot sin kopi. Slik stopper en test et kall til en metode som ikke finnes, eller en rapport statussiden ikke
tar imot, før det kommer i drift.

| Kontrakt | Eies av | Kopier | Testene |
|---|---|---|---|
| Rapportene til statussiden (`hofstadnet-status/1`) | wx, `schema/status/v1.json` | flights `contracts/status/`, status `worker/contracts/status/`, airspace `contracts/status/` | Sammendraget i wx, flights og airspace følger skjemaet. Eksemplene i skjemaet tas imot av statussiden uten at noe går tapt |
| RPC `WxApi` | wx, `schema/rpc/WxApi.json` | flights `contracts/rpc/` | Klassen har nøyaktig metodene. Flights kaller bare metoder som står der |
| RPC `FlightsAccess` | flights, `contracts/rpc/FlightsAccess.json` | wx `schema/rpc/` | Som over |
| RPC `StatusIngest` | status, `worker/contracts/rpc/StatusIngest.json` | flights, wx | Som over |
| RPC `FcApi` | wx, `schema/rpc/FcApi.json` | (bare i wx) | Som over |
| RPC `AirspaceApi` | airspace, `contracts/rpc/AirspaceApi.json` | flights `contracts/rpc/`, wx `schema/rpc/` | Som over |

Endres en kontrakt, endres den hos eieren først, og kopiene i de andre repoene i egne pull requests. «Samspill» i dette
repoet (`crosscheck.json`) sjekker hver time at kopiene er like eieren (`$comment` teller ikke), og utenfra, uten
innlogging og uten nøkler:

- forsidene til hofstad.net, flights, wx, status og app.hofstad.net (med `/flylogg/`, `/vaeret/` og `/status/`) svarer
  200 med HTML,
- `/api/` er lukket (401, 403 eller videresending til innloggingen), også under delene på app.hofstad.net,
- stiene som bare brukes på tjenestenes egne adresser (MCP, token, mottak) gir 404 på app.hofstad.net, også skrevet med
  dobbel skråstrek, punktum eller store bokstaver (`smoke.blocked`),
- helsesjekkene i flights og wx svarer (også 503, som vises på statussiden),
- statussiden har en fersk rapport fra flights og wx (ikke «stille»),
- lenkene mellom sidene på forsidene virker.

Hver sjekk prøves tre ganger før den regnes som feil. Den samme sjekken (`--smoke`) kjøres etter hver publisering i
flights, wx og status.

Samspillet er en kontroll av at sidene er tilgjengelige og virker sammen, ikke av en publisering: det godtar 503 fra
helsesjekken med vilje, og det setter ikke noe tilbake. Kontrollen av selve publiseringen gjøres i jobben som publiserer,
i hvert repo: versjonen som kjørte før, lagres, og feiler kontrollen etterpå, settes Workeren tilbake til den.

| Repo | Kontroll etter publisering | Tilbake ved feil |
|---|---|---|
| flights | Røyktest | Ja, bare til en versjon som virker mot skjemaet (`scripts/rollback-check.mjs`) |
| wx | Røyktest, ny versjon kjører, helsesjekken ikke verre enn før (200 før gir krav om 200 etter) | Ja, wx og varselmodulen |
| app | Ny versjon kjører, røyktest for hver del (`scripts/smoke.mjs`) | Ja |
| account | Røyktest gjennom den samlede siden | Ja |
| knowledge | Røyktest | Ja |
| status | Røyktest | Nei |
| airspace | Ingen: Workeren har ingen adresse, bare service binding | Nei |

Tilbake ved feil er trygt fordi skjemaene bare utvides (`addColumn`): den forrige versjonen virker mot databasen. Flylogg
sjekker det i tillegg, fordi noen steg der sletter.

### Når samspillet feiler

Saken «Samspillet mellom sidene feiler» viser hvilke sjekker som feilet. Kopi ulik eieren: oppdater kopien i repoet som
står i saken. Forside eller lenke: se statussiden og loggen for Workeren. `/api/` ikke lukket eller en stoppet sti
slipper gjennom: gå tilbake til forrige versjon med en gang og finn årsaken. Ingen fersk rapport: se jobben `report` i Avansert hos tjenesten. Saken lukkes av
seg selv når kontrollen går igjen.

## Hvem eier hva

| Det delte | Eies av | Hvor |
|---|---|---|
| Sonen hofstad.net: DNS, CAA, DNSSEC, WAF, videresending | hofstadnet-web | `infra/hofstad.net/` |
| Google-innloggingen i Access | flights | `infra/` (Google-klienten lages for hånd). Øktvarigheten for hele teamet er standard (24 timer) og står ikke i koden |
| Access-appene for `/api/` | hvert repo | `infra/` i flights og wx, `worker/infra/` i status |
| Domenet til hver Worker | hvert repo | `wrangler.jsonc` eller repovariabelen for adressen |
| Innstillingene i GitHub | operations | `github.json` |
| Sertifikater | operations | `certificates.json` |
| Utløpsdatoer | status | Tabellen `expiry`, Avansert › Avhengigheter |
| Toppfeltet og temaet (mørk standard) | wx | Kopieres til status og de andre sidene og holdes like |

## Felles regler

- Alle endringer går via pull request med grønne sjekker, og Cloudflare endres bare i koden.
- Logger har aldri IP, nettleserinfo, spørrestrenger eller innhold fra forespørselen.
- Streng Content-Security-Policy og Trusted Types på alle sidene.
- Adressen, kontoen og innloggingen står som variabler (guidelines, `infrastructure.md`).
