# Arkitektur

Hvordan kontrollene og skriptene i operations henger sammen. Bruken står i [README](../README.md), og gjenoppbyggingen
i [rebuild.md](rebuild.md).

## Oversikt

| Område | Valg | Hvorfor |
|---|---|---|
| Innstillinger | Én fil, `github.json`, med standardverdier og avvik per repo | Hele oppsettet kan leses og endres i en pull request |
| Lesing og sammenligning | `scripts/github-state.mjs`, brukt av både `apply-settings` og `audit` | Planen og kontrollen er alltid enige om hva som er avvik |
| Endringer i GitHub | `apply-settings.mjs`, kjørt lokalt av en eier | Ingen arbeidsflyt har skrivetilgang til organisasjonen |
| Ukentlig kontroll | GitHub-appen «HofstadNET Audit» med bare lesetilgang | `GITHUB_TOKEN` kan ikke lese innstillingene i andre repoer, og et personlig token skal ikke ligge i et repo |
| Sårbare npm-pakker | npm spørres direkte hver dag, og svaret sammenlignes med Dependabot-varslene | Varslene kan komme sent eller utebli. Bare det GitHub ikke har varslet om, gir en sak. Se [0007](decisions/0007-sarbare-npm-pakker.md) |
| Sertifikater | Cert Spotter (Certificate Transparency) | Offentlig API, ingen nøkkel. Fanger sertifikater fra alle utstedere, også utenfor Cloudflare |
| Utløpsdatoer | Tabellen `expiry` i databasen til statussiden, med varsel på e-post | Lista viser hvilke tokens som finnes og hvor de brukes, og skal ikke stå åpent. Se [0005](decisions/0005-utlop-i-statussiden.md) |
| Kopi utenfor Cloudflare | S3 med egen signatur og kryptering for en offentlig nøkkel, i `offsite.mjs` | Jobben kan kryptere, men ikke lese eller slette kopien. Se [0003](decisions/0003-kopi-utenfor-cloudflare.md) |
| Flytte et repo | `move-repo.mjs` lokalt, og Flytting i repoet som flyttes, krypterer hemmelighetene til nøklene i det nye | Ingen verdier i klartekst utenfor Actions, og ingenting å skrive inn på nytt. Se [0004](decisions/0004-flytte-repo-uten-historikk.md) |
| Avhengigheter | Node uten pakker | Ingenting å oppdatere eller angripe utenom Actions |
| Synlighet | Offentlig repo | Se [0001](decisions/0001-public-operations-repo.md) |

## Innstillinger: plan og apply

```mermaid
flowchart LR
  pr["Pull request<br/>endrer github.json"] --> validate["validate<br/>fila og testene, uten nettverk"]
  validate -->|"merge"| main["github.json på main"]
  main --> owner["Eier kjører<br/>apply-settings.mjs"]
  owner -->|"leser med gh auth token"| api["GitHub API<br/>organisasjonen og repoene"]
  api --> diff["github-state.mjs<br/>readLive + diff"]
  main --> diff
  diff --> plan["Planen<br/>endres, manuelt, slettes med --prune"]
  plan -->|"--apply"| calls["Ett API-kall per endring"]
  calls --> api
  plan -->|"manuelt"| hand["Gjøres i nettleseren<br/>apper, tofaktor, hemmeligheter, sikkerhetsoppsettet"]
```

`apply-settings.mjs` leser hele organisasjonen, sammenligner med `github.json` og viser planen. Med `--apply` gjøres
bare endringene merket «endres». Plassholdere som `${team:maintainers}` slås opp til id-er når kallet kjøres.

## Revisjon

```mermaid
flowchart LR
  cron["Mandager, eller Run workflow"] --> job["audit-jobben<br/>bare når AUDIT_APP_CLIENT_ID er satt"]
  env["Miljøet audit<br/>bare main<br/>AUDIT_APP_PRIVATE_KEY"] --> token
  job --> token["create-github-app-token<br/>Administration, Environments, Pages, Secrets (navn),<br/>Organization administration, Members: lese"]
  token --> audit["audit.mjs<br/>readLive + diff, uten variabler"]
  audit -->|"avvik"| issue["Saken «Avvik i grunnoppsettet»<br/>opprettes eller oppdateres med GITHUB_TOKEN"]
  audit -->|"ingen avvik"| close["Saken lukkes"]
```

Tokenet fra appen varer én time og trekkes tilbake når jobben er ferdig. Saken skrives med `GITHUB_TOKEN` i dette
repoet, så appen trenger ingen skrivetilgang.

## Sårbare npm-pakker

```mermaid
flowchart LR
  cron["Hver dag, eller Run workflow"] --> check["npm-audit.mjs"]
  check -->|"GITHUB_TOKEN"| locks["Hver package-lock.json<br/>på main i alle repoene"]
  locks -->|"navn og versjoner, uten nøkkel"| npm["npm<br/>kjente sårbarheter"]
  env["Miljøet audit<br/>bare main"] --> token["create-github-app-token<br/>Dependabot alerts: lese"]
  token --> alerts["Dependabot-varslene<br/>åpne, og avvist av eieren"]
  npm --> compare["Sammenligner sårbarhet,<br/>pakke og mappe"]
  alerts --> compare
  compare -->|"ikke varslet"| issue["Saken «npm-pakker må ses på»<br/>bare antallet"]
  compare -->|"ingen funn"| close["Saken lukkes"]
  npm -->|"svarer ikke"| fail["Kjøringen blir rød<br/>saken blir stående"]
```

Repoene er offentlige, så bare varslene krever appen, og tokenet derfra kan ikke noe annet. Mangler rettigheten, regnes
alt npm finner som ikke varslet. npm-klienten brukes ikke, så ingenting fra de andre repoene kjøres i en jobb med en
nøkkel. Navnene på pakkene og repoene vises bare lokalt, med `--details`.

## Sertifikatkontroll

```mermaid
flowchart LR
  cron["Hver dag, eller Run workflow"] --> check["certificate-check.mjs"]
  check -->|"HTTPS, uten nøkkel"| cs["Cert Spotter<br/>gjeldende sertifikater for hofstad.net"]
  cs --> compare["Sammenligner utsteder (O=) og navn<br/>med certificates.json"]
  compare -->|"uventet"| issue["Én sak per sertifikat<br/>«Uventet sertifikat sha256-prefiks»"]
  compare -->|"oppslaget feiler"| fail["Saken «Sertifikatkontrollen feilet»<br/>lukkes når kontrollen går igjen"]
```

## Samspill

```mermaid
flowchart LR
  cron["Hver time, Run workflow,<br/>eller etter publisering (--smoke)"] --> check["crosscheck.mjs"]
  check -->|"HTTPS, uten nøkkel"| raw["Kontraktene på main<br/>i wx, flights og status"]
  check -->|"uten innlogging"| sites["Forsidene, /api/, helsesjekkene,<br/>status.json og lenkene"]
  raw --> result["Tre forsøk per sjekk"]
  sites --> result
  result -->|"feiler"| issue["Saken «Samspillet mellom sidene feiler»<br/>lukkes når kontrollen går igjen"]
```

Hva som sjekkes og hvem som eier kontraktene: [ecosystem.md](ecosystem.md#kontrakter-og-samspill).

## Kopi utenfor Cloudflare

```mermaid
flowchart LR
  cron["Hver natt, eller Run workflow<br/>bare når OFFSITE_ENABLED er true"] --> job["offsite.mjs<br/>miljøet offsite"]
  r2["R2 flights-backup, wx-backup, account-backup, knowledge-backup,<br/>airspace-backup og status-backup<br/>token som bare kan lese"] --> job
  job --> enc["Krypteres per fil<br/>for eierens offentlige nøkkel"]
  enc -->|"S3, nøkkel som bare kan liste og skrive"| ext["Bøtta hos leverandøren<br/>låst 30 dager, slettes etter 40"]
  job -->|"feiler"| issue["Saken «Kopien utenfor Cloudflare feilet»<br/>lukkes når kopieringen går igjen"]
```

Hva som kopieres, oppsettet og gjenopprettingen: [offsite.md](offsite.md).

## Komponenter

| Del | Ansvar | Tilganger |
|---|---|---|
| `scripts/github-state.mjs` | Lese GitHub, utvide `github.json` med standardverdier og maler, sammenligne | Bare det tokenet den får |
| `scripts/apply-settings.mjs` | Plan, `--apply`, `--prune`, `--check`, `--manual`, `--validate` | Eierens token, lokalt |
| `scripts/move-repo.mjs` | Plan, `--move`, `--verify`, `--rollback`, `--delete` ([move-repo.md](move-repo.md)) | Eierens token, lokalt, med `delete_repo` for de to siste |
| `scripts/audit.mjs` | Avvikene som Markdown-tabell | Token fra HofstadNET Audit (lese) |
| `scripts/npm-audit.mjs` | Sårbarheter npm kjenner, og som GitHub ikke har varslet om | `GITHUB_TOKEN`, og et token fra HofstadNET Audit som bare leser Dependabot-varsler |
| `scripts/certificate-check.mjs` | Uventede sertifikater som JSON-linjer | Ingen |
| `.github/workflows/audit.yml` | `validate` på pull requests, `audit` hver mandag | `contents: read`, `issues: write` |
| `.github/workflows/npm-audit.yml` | Kontroll hver dag | `contents: read`, `issues: write` |
| `.github/workflows/certificate-check.yml` | Kontroll hver dag | `contents: read`, `issues: write` |

## Beslutninger

- **Planen før endringer.** `apply-settings.mjs` endrer ingenting uten `--apply`, og sletter ingenting uten `--prune`.
  Alternativet, en arbeidsflyt som setter innstillingene etter merge, ville krevd et token med skrivetilgang til hele
  organisasjonen i GitHub Actions.
- **Apper og sikkerhetsoppsettet meldes, men endres ikke.** API-et kan ikke endre utvalget av repoer for en app, og
  sikkerhetsoppsettet gjelder alle repoene, så en feil der rammer alt.
- **Offentlig repo.** Se [0001](decisions/0001-public-operations-repo.md).
- **Ingen `pull_request_target`.** Automatisk merge av Dependabot kjører på `pull_request`, så den ikke avhenger av
  en Actions-policy som tillater hendelsen. Se [0002](decisions/0002-no-pull-request-target.md).
- **Sårbare npm-pakker meldes med bare antallet.** Saken og loggen er åpne, så navnene vises bare lokalt. Se
  [0007](decisions/0007-sarbare-npm-pakker.md).
- **Kopien utenfor Cloudflare krypteres for en offentlig nøkkel.** Jobben som sender den, kan ikke lese den, og
  nøkkelen hos leverandøren kan ikke slette den. Se [0003](decisions/0003-kopi-utenfor-cloudflare.md).
