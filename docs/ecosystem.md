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
| status.hofstad.net (Status) | status, mappa `worker/` | Den felles statussiden, med «Avansert» for eieren | Worker `hofstadnet-status` | D1 `hofstadnet-status` |
| hofstadnet.github.io/status/ | status | Reservesiden (Upptime), som virker uten Cloudflare | GitHub Pages | Historikken i repoet |

Repoene uten egen side: operations (innstillingene i GitHub, revisjon, sertifikater, utløp), guidelines (felles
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

## Hvem eier hva

| Det delte | Eies av | Hvor |
|---|---|---|
| Sonen hofstad.net: DNS, CAA, DNSSEC, WAF, videresending | hofstadnet-web | `infra/hofstad.net/` |
| Google-innloggingen i Access | flights | `infra/` (Google-klienten lages for hånd). Øktvarigheten for hele teamet er standard (24 timer) og står ikke i koden |
| Access-appene for `/api/` | hvert repo | `infra/` i flights og wx, `worker/infra/` i status |
| Domenet til hver Worker | hvert repo | `wrangler.jsonc` eller repovariabelen for adressen |
| Innstillingene i GitHub | operations | `github.json` |
| Sertifikater og utløpsdatoer | operations | `certificates.json`, `expiry.json` |
| Toppfeltet og temaet (mørk standard) | wx | Kopieres til status og de andre sidene og holdes like |

## Felles regler

- Alle endringer går via pull request med grønne sjekker, og Cloudflare endres bare i koden.
- Logger har aldri IP, nettleserinfo, spørrestrenger eller innhold fra forespørselen.
- Streng Content-Security-Policy og Trusted Types på alle sidene.
- Adressen, kontoen og innloggingen står som variabler (guidelines, `infrastructure.md`).
