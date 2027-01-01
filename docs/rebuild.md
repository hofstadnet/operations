# Bygge opp alt på nytt

Rekkefølgen for å sette opp hofstadnet, Cloudflare og tjenestene rundt fra bunnen, for eksempel etter at en konto er
tapt. Det meste er kode og settes av arbeidsflyter og skript. Det som må gjøres for hånd, er merket **manuelt**, med
grunnen.

| Del | Kode | Settes med |
|---|---|---|
| GitHub: organisasjon, team, repoer, regelsett, miljøer, variabler | `github.json` | `node scripts/apply-settings.mjs --apply` |
| Cloudflare: DNS, CAA, DNSSEC, soneinnstillinger, WAF, rate limiting, videresending fra www, roboter, varsler | `infra/hofstad.net/` i hofstadnet-web | «Infrastruktur» (`infra.yml`) i hofstadnet-web, apply etter merge (uten godkjenning fram til testpilotene er med, [0006](decisions/0006-cloudflare-uten-godkjenning.md)) |
| Workeren `hofstadnet-web` og domenene hofstad.net og www.hofstad.net | `wrangler.jsonc` i hofstadnet-web | Workers Builds, ved hver endring i `main` |
| Sikkerhetshoder, CSP og videresendinger på siden | `public/_headers` og `public/_redirects` i hofstadnet-web | Workers Builds |
| Statussiden status.hofstad.net: Workeren, D1 og Access | `worker/infra/` og `worker/wrangler.jsonc` i status | «Worker infrastructure» og «Worker» i status. Stegene står i `worker/README.md` der |
| Reservesiden for status (Upptime, uten eget domene) | `.upptimerc.yml` i status | Upptime og GitHub Pages i status |
| Flyloggen flights.hofstad.net: Workeren, D1, R2, Access og innloggingen med Google | `infra/` og `wrangler.jsonc` i flights | «Infrastruktur» og «Deploy» i flights. Rekkefølgen står i `infra/README.md` der |
| Værtjenesten wx.hofstad.net: Workeren, D1, R2 og Access (samme Google-innlogging som flights) | `infra/` og `wrangler.jsonc` i wx | «Infrastructure» og «Build» i wx. Rekkefølgen står i `infra/README.md` der |
| Utløpsdatoer for tokens, `security.txt` og domenet | Databasen til statussiden (Avansert › Avhengigheter, «Last ned lista» gir en fil) | E-post fra statussiden |
| Kontroll av alt over | `github.json`, `certificates.json`, `infra/` | «Revisjon», «Sertifikatsjekk», avvikssjekken i `infra.yml` |
| Kontroll av npm-pakkene i repoene | `scripts/npm-audit.mjs` | «Pakkesjekk» |

## 1. Kontoer (manuelt)

Kontoene kan ikke lages med kode. Alle har passnøkkel eller sikkerhetsnøkkel som tofaktor, med gjenopprettingskoder
lagret utenfor tjenestene, og innloggingen i passordbehandleren.

| Konto | Brukes til |
|---|---|
| GitHub-organisasjonen `hofstadnet` (Free) | Repoene, arbeidsflytene, Pages for reservesiden til statussiden |
| Cloudflare-kontoen | Sonen `hofstad.net`, Workeren, Workers Builds, R2 (state for OpenTofu), Email Routing, Web Analytics, varsler |
| Dynadot (registrar for `hofstad.net`) | Navnetjenerne fra Cloudflare og DS-posten for DNSSEC |
| Passordbehandleren | Innloggingene, passfrasen for state, gjenopprettingskoder |

## 2. GitHub

1. **Repoene:** push klonene til nye repoer med samme navn i `hofstadnet`. **Manuelt**: repoer lages ikke
   automatisk. Nye repoer lages fra `repo-template`.
   Skal et repo få ny historikk (uten de gamle commitene og PR-ene), flyttes det med `scripts/move-repo.mjs`, se
   [move-repo.md](move-repo.md).
2. **Innstillingene:** `node scripts/apply-settings.mjs`, se over planen, og `--apply`. Kjør planen igjen: den skal være
   tom, bortsett fra det som er manuelt.
3. **Manuelt**, listet av `node scripts/apply-settings.mjs --manual`:
   - Tofaktor påkrevd for organisasjonen, og medlemmene i `maintainers`.
   - Sikkerhetsoppsettet `hofstadnet-org-config-1` (Settings → Advanced Security → Configurations) med verdiene i
     `org.code_security_configurations`, håndhevet og standard for alle nye repoer.
   - GitHub-appene, med rettighetene i `org.apps` i `github.json`:

     | App | Rettigheter | Repoer |
     |---|---|---|
     | HofstadNET Audit (egen app) | Administration, Dependabot alerts, Environments, Pages, Secrets, Variables, Organization administration og Members (lese) | alle |
     | HofstadNET Status (egen app) | Contents og Issues (skrive). Upptime skriver til `main` med den, og den er unntatt fra regelsettet | status |
     | Cloudflare Workers and Pages | Installeres fra Cloudflare når Workers Builds kobles til (steg 4) | hofstadnet-web |
     | Claude, ChatGPT Codex Connector | Installeres fra tjenestene | alle (godtatt av eieren) |
     | Cursor | Installeres fra tjenesten | alle (godtatt av eieren) |

     HofstadNET Audit lages etter [README](../README.md#audit-appen).
   - Verifisert domene for Pages (`hofstad.net`): Settings → Pages → Verified domains. TXT-posten står i `infra/` i
     hofstadnet-web.
   - Hemmelighetene, se tabellen under. Planen viser `gh secret set`-kommandoen for hvert navn som mangler.

## 3. Cloudflare

1. **Sonen `hofstad.net`** legges til i kontoen, og navnetjenerne settes hos Dynadot. **Manuelt**: sonen og
   registraren er utenfor OpenTofu.
2. **Nøkler for OpenTofu**, etter «Oppsett for en ny sone eller konto» i `infra/README.md` i hofstadnet-web: R2-bøtta
   `hofstadnet-tofu` (privat), R2-tokenene `hofstadnet-tofu-state` (Object Read & Write på bare den bøtta) og `hofstadnet-tofu-state-read`
   (Object Read på bare den bøtta),
   Cloudflare-tokenet `hofstadnet-tofu` og passfrasen. **Manuelt**: koden skal ikke kunne lage sine egne nøkler. Sett
   de nye utløpsdatoene i statussiden (Avansert › Avhengigheter).
3. **Hemmelighetene og `TOFU_ENABLED=true`** i hofstadnet-web (tabellen under), og «Run workflow» på
   «Infrastruktur». Apply lager DNS-postene, CAA, DNSSEC, soneinnstillingene, WAF-regelen, rate limiting,
   videresendingen fra www og varslene. Finnes ressursene allerede, importeres de først med en midlertidig
   `importer.tf` (se `infra/README.md`).
4. **DS-posten** fra `tofu output dnssec_ds` settes hos Dynadot (Domain → DNSSEC). **Manuelt**: registraren har ikke
   API i koden.
5. **Workers Builds:** Workers & Pages → Create → Import a repository → hofstadnet/hofstadnet-web. Byggkommando
   `npm run build`, publisering `npx wrangler deploy`, forhåndsvisninger på pull requests. Dette installerer appen
   Cloudflare Workers and Pages på hofstadnet-web og lager byggetokenet `hofstadnet-web-builds`. **Manuelt**:
   koblingen mellom Cloudflare og GitHub kan bare lages i dashbordet.
6. **Resten av kontoen** (ikke i OpenTofu). **Manuelt**:
   - Email Routing for `hofstad.net`: videresendingen til den private adressen. Adressen skal ikke stå i et offentlig
     repo. MX, SPF og DMARC står i `infra/`.
   - Web Analytics for `hofstad.net`.
   - Worker-varselet «hofstadnet-web: ny feil i Workeren», til provideren støtter varseltypen (se `infra/README.md`).

## 4. Workerne

Workers Builds lager Workeren `hofstadnet-web` og domenene hofstad.net og www.hofstad.net (custom domains) ved første
publisering fra `main`. Workeren har ingen hemmeligheter: den bruker bare `ASSETS` og offentlige data fra LiveTrack24.
Logger og varsler er slått på i `wrangler.jsonc`.

Statussiden status.hofstad.net er Workeren `hofstadnet-status` i repoet status. Den tar domenet selv (eget domene i
Workers), og D1 og Access lages av `worker/infra/`. Upptime publiserer reservesiden med GitHub Pages (grenen `gh-pages`)
på hofstadnet.github.io/status/, uten eget domene.

Flyloggen publiseres av «Deploy» i flights med wrangler. D1, R2, Access og innloggingen med Google settes av `infra/`
der, og Google-klienten lages for hånd i Google Cloud. Se `infra/README.md` i flights.

## 5. Hemmeligheter i GitHub

Alle lages av eieren. Navnene står i `github.json`. Begge miljøene i
hofstadnet-web tillater bare `main`, så ingen branch eller pull request får nøklene. R2-nøklene har samme navn i begge
miljøene, men er to forskjellige tokens: `tofu-plan` kan bare lese state.

| Repo | Hvor | Navn | Kilde |
|---|---|---|---|
| hofstadnet-web | miljøet `tofu-plan` | `CLOUDFLARE_API_TOKEN_READ` | Cloudflare, kontotokenet `hofstadnet-tofu-read` (bare lesing, for plan, drift og tokenutløp) |
| hofstadnet-web | miljøet `tofu-plan` | `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Cloudflare R2, tokenet `hofstadnet-tofu-state-read` (Object Read) |
| hofstadnet-web | miljøet `cloudflare` | `CLOUDFLARE_API_TOKEN` | Cloudflare, kontotokenet `hofstadnet-tofu`. Bare apply (uten godkjenning fram til testpilotene er med, [0006](decisions/0006-cloudflare-uten-godkjenning.md)) |
| hofstadnet-web | miljøet `cloudflare` | `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Cloudflare R2, tokenet `hofstadnet-tofu-state` (Object Read & Write) |
| hofstadnet-web | begge miljøene | `TOFU_STATE_PASSPHRASE` | Passordbehandleren (krypterer state) |
| hofstadnet-web | begge miljøene | `ALERT_EMAIL` | Adressen for varsler fra Cloudflare |
| hofstadnet-web | repoet (variabel) | `TOFU_ENABLED` = `true` | Slår på plan og apply |
| status | miljøet `github-pages` | (ingen) | Bare grenen `gh-pages` |
| status | miljøet `status` (variabel) | `STATUS_APP_ID` | HofstadNET Status, App ID |
| status | miljøet `status` | `STATUS_APP_PRIVATE_KEY` | HofstadNET Status, privat nøkkel (`.pem`), bare `main` |
| status | miljøene `tofu-plan`, `cloudflare` og `production`, og variablene i repoet | Se `github.json` | Tabellen i `worker/infra/README.md` i status. `worker/scripts/setup.ps1` der spør om verdiene |
| flights | miljøene `tofu-plan`, `cloudflare` og `production`, og `TOFU_ENABLED` i repoet | Se `github.json` | Tabellen i `infra/README.md` i flights |
| wx | miljøene `tofu-plan`, `cloudflare` og `production`, og `TOFU_ENABLED` i repoet | Se `github.json` | Tabellen i `infra/README.md` i wx. `scripts/setup.ps1` der spør om verdiene |
| operations | repoet (variabel) | `AUDIT_APP_CLIENT_ID` | HofstadNET Audit, App ID eller Client ID |
| operations | miljøet `audit` | `AUDIT_APP_PRIVATE_KEY` | HofstadNET Audit, privat nøkkel (`.pem`) |

Byggetokenet `hofstadnet-web-builds` ligger i Cloudflare, ikke i GitHub.

### Hva som lagres utenfor GitHub

Bare `TOFU_STATE_PASSPHRASE` lagres i passordbehandleren (én for hver av hofstadnet-web, flights og wx), fordi den ikke kan
lages på nytt: uten den kan state ikke
dekrypteres, og alle ressursene må importeres på nytt. Tokens og app-nøkler lagres ikke noe annet sted. GitHub viser
aldri verdien igjen, så trengs en verdi på nytt, for eksempel i et nytt miljø, lages en ny:

| Hemmelighet | Slik lages en ny |
|---|---|
| Cloudflare-tokenene (`hofstadnet-tofu`, `hofstadnet-tofu-read`) | Rull tokenet under Manage Account → Account API Tokens, og sett verdien med `gh secret set … --env …`. Se «Fornye tokenene» i `docs/operations.md` i hofstadnet-web. |
| R2-tokenene (`hofstadnet-tofu-state`, `hofstadnet-tofu-state-read`) | Det samme under R2 → Manage API tokens. Begge verdiene (`R2_ACCESS_KEY_ID` og `R2_SECRET_ACCESS_KEY`) settes på nytt. |
| Privatnøklene til HofstadNET Audit og HofstadNET Status | Generate a private key på siden til appen, sett den nye `.pem`-filen med `gh secret set … --env … < fil.pem`, slett filen og den gamle nøkkelen. |
| `ALERT_EMAIL` | Skrives inn på nytt. |
| Nøklene for kopien utenfor Cloudflare (`R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `OFFSITE_ACCESS_KEY_ID`, `OFFSITE_SECRET_ACCESS_KEY` i miljøet `offsite`) | Lages på nytt som i [offsite.md](offsite.md#sette-opp-én-gang-eieren), punkt 3 til 5 (skriptet bruker bøtta som finnes). |

Den private nøkkelen til kopien utenfor Cloudflare (`hn1priv:…`) lagres også i passordbehandleren. Den kan ikke lages
på nytt: uten den kan kopien ikke leses. Kopien er det som trengs for å bygge opp dataene i Flylogg og Været igjen hvis
Cloudflare-kontoen er borte ([offsite.md](offsite.md#hente-kopien-tilbake)).

Fordi tokenene bare finnes i GitHub og Cloudflare, er det færre steder de kan lekke fra. Ulempen er at de må rulles
når de skal flyttes.

## 6. Kontroll

1. `node scripts/apply-settings.mjs --check` gir ingen endringer utover det som er manuelt.
2. «Revisjon», «Pakkesjekk» og «Sertifikatsjekk» her, og «Infrastruktur» og «Bygg» i hofstadnet-web, kjøres med
   «Run workflow» og går grønt. Planen i «Infrastruktur» viser «No changes».
3. https://hofstad.net, https://www.hofstad.net (videresendes) og https://status.hofstad.net svarer, og DNSSEC
   valideres (`delegationSigned` i https://rdap.org/domain/hofstad.net).
4. Nye utløpsdatoer for alle tokenene står i statussiden (Avansert › Avhengigheter).
