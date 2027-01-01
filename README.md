# operations

Drift og administrasjon av GitHub-organisasjonen hofstadnet: innstillingene i GitHub som kode, en ukentlig kontroll av
dem, en daglig kontroll av npm-pakkene i repoene, kontroll av sertifikatene for hofstad.net og varsler før tokens,
`security.txt` og domenet utløper. Koden og dokumentasjonen for selve nettstedet ligger i
[hofstadnet-web](https://github.com/hofstadnet/hofstadnet-web) (`docs/operations.md` og `infra/`).

Repoet er offentlig med vilje: organisasjonen er på GitHub Free, og der får private repoer ikke regelsett eller miljøer
med hemmeligheter. Se [docs/decisions/0001-public-operations-repo.md](docs/decisions/0001-public-operations-repo.md).

**Aldri hemmeligheter her**: ingen passord, tokens, nøkler eller e-postadresser (de hører hjemme i GitHub-miljøene, i
Cloudflare eller i en passordbehandler), og ingen personopplysninger. Det som utløper eller er hemmelig, står bare med
navn.

## Innhold

| Fil | Hva |
|---|---|
| `github.json`, `scripts/apply-settings.mjs`, `scripts/github-state.mjs` | GitHub-innstillingene for organisasjonen og hvert repo som kode. Se [Innstillinger som kode](#innstillinger-som-kode) |
| `scripts/audit.mjs`, `.github/workflows/audit.yml` | «Revisjon»: hver mandag sjekker den organisasjonen og hvert repo mot `github.json`, og holder én sak «Avvik i grunnoppsettet» oppdatert til alt er i orden. Leser med GitHub-appen «HofstadNET Audit» (bare lesetilgang). Jobben `validate` kontrollerer fila og kjører testene på alle pull requests |
| `scripts/npm-audit.mjs`, `.github/workflows/npm-audit.yml` | «Pakkesjekk»: hver dag spør den npm om kjente sårbarheter i alle `package-lock.json` i repoene, og holder én sak «npm-pakker må ses på» åpen så lenge npm kjenner en som Dependabot ikke har varslet om. Saken har bare antallet. Se [Sårbare npm-pakker](#sårbare-npm-pakker) |
| `certificates.json`, `scripts/certificate-check.mjs`, `.github/workflows/certificate-check.yml` | «Sertifikatsjekk»: hver dag leser den sertifikatene for hofstad.net i Certificate Transparency-loggene (Cert Spotter) og oppretter én sak for hvert sertifikat fra en utsteder eller for et navn som ikke står i `certificates.json`. Vanlige fornyelser gir ingen sak |
| `crosscheck.json`, `scripts/crosscheck.mjs`, `.github/workflows/crosscheck.yml` | «Samspill»: hver time, og etter hver publisering i flights, wx og status, sjekker den utenfra og uten innlogging at kopiene av kontraktene mellom repoene er like dem hos eieren, at forsidene svarer (også app.hofstad.net og delene der), at `/api/` er lukket, at stiene som bare brukes på tjenestenes egne adresser gir 404 på app.hofstad.net, at statussiden har ferske rapporter og at lenkene mellom sidene virker. Holder én sak åpen så lenge noe feiler. Se [docs/ecosystem.md](docs/ecosystem.md#kontrakter-og-samspill) |
| `offsite.json`, `scripts/offsite.mjs`, `.github/workflows/offsite.yml` | «Kopi utenfor Cloudflare»: hver natt kopieres sikkerhetskopiene til Flylogg, Været, Konto, Kunnskap, Luftrom og Status kryptert til en bøtte hos Backblaze B2 i EU, låst i 30 dager. Hoppes over når `OFFSITE_ENABLED` ikke er `true`. Se [docs/offsite.md](docs/offsite.md) |
| `scripts/move-repo.mjs` | Flytter et repo til et nytt repo med samme navn og én commit, med innstillingene og hemmelighetene, og sletter det gamle når det nye er kontrollert. Se [docs/move-repo.md](docs/move-repo.md) |
| `.github/workflows/security.yml` | `dependency-review` og zizmor på arbeidsflytene (`workflow-security`) |
| `.github/workflows/code-scanning.yml` | CodeQL for skriptene og arbeidsflytene |
| `.github/workflows/scorecard.yml` | OpenSSF Scorecard hver mandag |
| `.github/workflows/dependabot-automerge.yml` | Slår på auto-merge for patch- og minor-oppdateringer av Actions fra Dependabot |
| `docs/ecosystem.md` | Alle sidene i hofstadnet: repo, Worker, data, bindinger, innlogging og hvem som eier det delte |
| `scripts/backup-buckets.mjs` | Lager bøttene for sikkerhetskopiene i R2 som står i `offsite.json`, og gir lesetokenet for kopien utenfor Cloudflare tilgang til dem. Kjøres av eieren med et kortlivet oppstartstoken, se [docs/offsite.md](docs/offsite.md#ny-kilde) |
| `docs/restore-drill.md`, `scripts/restore-drill.mjs` | Øvelse i gjenoppretting: kopiene til testdatabaser, kopien utenfor Cloudflare tilbake med kontroll av koblingene mellom tabellene, og tjenesten selv lokalt på kopien. Mål og målt for hvor mye som mistes og hvor lenge det tar, og resultatene |
| `docs/rebuild.md` | Rekkefølgen for å bygge opp hofstadnet, Cloudflare og tjenestene rundt på nytt, og hva som må gjøres for hånd |
| `docs/architecture.md` | Hvordan kontrollene og skriptene henger sammen, med diagrammer |
| `docs/decisions/` | Beslutningsnotater |

## Innstillinger som kode

`github.json` beskriver alle GitHub-innstillingene som API-et kan sette: organisasjonen (tilgang for medlemmer,
Actions, `GITHUB_TOKEN`), teamet `maintainers`, sikkerhetsoppsettet `hofstadnet-org-config-1`, appene og, for hvert
repo, innstillingene, sikkerhet, Actions, tilgangen for teamet, regelsettet for `main` med påkrevde sjekker og
unntak, miljøene med tillatte branches og godkjennere, variablene og Pages. Hemmeligheter står bare med navn. Den samme
fila brukes av `scripts/apply-settings.mjs`, som setter innstillingene, og av «Revisjon», som kontrollerer dem hver
mandag. Begge bruker lesingen og sammenligningen i `scripts/github-state.mjs`, så de er alltid enige om hva som er
avvik.

Skriptene er ikke bundet til hofstadnet: organisasjonen er `org.login` i fila, eller miljøvariabelen `ORG`.

Kjøres lokalt av en eier av organisasjonen, med innloggingen fra `gh` (eller et token i `GH_TOKEN`):

```bash
node scripts/apply-settings.mjs            # planen: hva som ville blitt endret, ingenting endres
node scripts/apply-settings.mjs --apply    # gjør endringene, ett API-kall per endring
node scripts/apply-settings.mjs --manual   # viser også det som må gjøres for hånd
```

Andre valg: `--repo <navn>` (bare ett repo, organisasjonen tas alltid med), `--check` (avslutter med kode 1 hvis noe
avviker), `--validate` (kontrollerer bare fila) og `--prune` (sammen med `--apply`: sletter regelsett, miljøer,
tillatte branches i miljøer og variabler som ikke står i fila; uten `--prune` slettes ingenting).

Planen merker hver endring:

- **endres**: settes med `--apply`.
- **manuelt**: kan ikke settes med API-et, eller skal ikke endres automatisk. Det gjelder hemmeligheter som mangler
  (planen viser `gh secret set`-kommandoen), tofaktor, synlighet, team eller personer med tilgang som ikke står i fila,
  medlemmer i teamet, appene og sikkerhetsoppsettet for organisasjonen.
- **slettes med --prune**: finnes i GitHub, men ikke i fila.

Kjør planen etter `--apply`: den skal være tom.

### Sikkerhetsoppsettet

Organisasjonen har sikkerhetsoppsettet (code security configuration) `hofstadnet-org-config-1`. Det er håndhevet
(enforced) og standard for alle nye repoer, og slår på dependency graph, Dependabot-varsler og -sikkerhetsoppdateringer,
secret scanning med push protection og mer. `org.code_security_configurations` beskriver det, og hvert repo har
`code_security_configuration` med navnet. Planen melder avvik i oppsettet som manuelle, fordi det gjelder alle repoene
og endres i nettleseren (Settings → Advanced Security → Configurations). Privat rapportering av sårbarheter er ikke
satt i oppsettet, og slås på i hvert repo (`private_vulnerability_reporting`).

### Dette kan ikke settes med API-et

`node scripts/apply-settings.mjs --manual` lister stegene fra `manual` i `github.json`:

| Hva | Hvorfor |
|---|---|
| Tofaktor påkrevd for organisasjonen | API-et kan bare lese innstillingen. Slås på under Settings → Authentication security. Planen melder hvis den er av |
| Medlemmene i `maintainers` | Personer forvaltes ikke i koden. Planen melder hvis teamet er tomt |
| GitHub-appene: installasjon, utvalg av repoer og rettigheter | API-et kan ikke installere apper eller endre utvalget av repoer. Planen sammenligner tilgangstype (alle eller utvalgte) og rettighetene med `org.apps` |
| Sikkerhetsoppsettet for organisasjonen | Gjelder alle repoene, og endres bare i nettleseren. Planen sammenligner feltene |
| Verdiene til hemmelighetene | Skal aldri ligge i repoet. Planen melder navnene som mangler |
| Verifiserte domener for Pages | Krever en DNS-post (TXT) og bekreftelse i nettleseren |
| Synlighet og nye repoer | Endres ikke automatisk. Et nytt repo lages fra `repo-template` av en eier |

### Når et repo legges til

1. Lag repoet fra `hofstadnet/repo-template`.
2. Legg det til under `repos` i `github.json` med synlighet, beskrivelse og påkrevde sjekker, i en pull request.
3. Når den er merget: `node scripts/apply-settings.mjs --repo <navn>`, og så `--apply`.

Et repo som ikke står i `github.json`, meldes av auditen.

### Når en innstilling skal endres

Endre `github.json` i en pull request, merge, og kjør `--apply`. En endring som er gjort i nettleseren, meldes av
auditen, og overskrives ved neste `--apply` hvis fila ikke er oppdatert.

Et repo der flere pull requests merges samtidig, kan ha kø før sammenslåing (`merge_queue` i regelsettet, som i flights).
Arbeidsflytene med de påkrevde sjekkene må da også kjøre på `merge_group`, ellers står køen fast, og kravet om oppdatert
gren (`strict_required_status_checks_policy`) skal være av.

## Audit-appen

Revisjonen leser innstillinger i hvert repo, noe `GITHUB_TOKEN` ikke kan. Den bruker GitHub-appen «HofstadNET Audit»:

1. hofstadnet → Settings → Developer settings → GitHub Apps → New GitHub App. Navn «HofstadNET Audit», hjemmeside
   `https://github.com/hofstadnet`, Webhook «Active» av, «Only on this account».
   Repository permissions, alle Read-only: Administration, Dependabot alerts, Environments, Pages, Secrets og Variables
   (Metadata legges til). Organization permissions: Administration = Read-only, Members = Read-only. Ingenting annet.
   Secrets gir bare navnene, aldri verdiene. Dependabot alerts brukes bare av
   [Pakkesjekk](#sårbare-npm-pakker).
2. På siden til appen: noter **Client ID**, og velg «Generate a private key».
3. «Install App» → hofstadnet → «All repositories», så nye repoer også sjekkes.
4. I dette repoet → Settings → Secrets and variables → Actions → Variables: `AUDIT_APP_CLIENT_ID` (Client ID). Legg
   den også inn under `repos.operations.variables` i `github.json`.
5. Settings → Environments → `audit` (bare `main`) → hemmeligheten `AUDIT_APP_PRIVATE_KEY` (hele `.pem`-filen). Slett
   deretter `.pem`-filen.
6. Actions → «Revisjon» → «Run workflow», og det samme for «Pakkesjekk».

En rettighet som legges til senere, må også godtas for organisasjonen: hofstadnet → Settings → GitHub Apps →
«HofstadNET Audit».

Revisjonen hoppes over så lenge `AUDIT_APP_CLIENT_ID` ikke er satt, så sjekkene er grønne uten appen.

Revisjonen kontrollerer også miljøene, Pages og navnene på hemmelighetene. Variablene hopper den over, fordi
`actions/create-github-app-token` ikke kan be om den tilgangen. Det står som merknad i saken, og variablene kontrolleres
når en eier kjører `node scripts/apply-settings.mjs`.

## Sårbare npm-pakker

Dependabot-varslene kan komme sent eller utebli, og «Revisjon» ser bare at varslingen er slått på. «Pakkesjekk» spør
derfor npm direkte, hver dag:

1. Finner hver `package-lock.json` på `main` i alle repoene, også i undermapper.
2. Spør npm om kjente sårbarheter i versjonene i låsefila. Det er samme spørsmål og svar som med
   `npm audit --package-lock-only`, og ingen pakker installeres.
3. Sammenligner med Dependabot-varslene i repoet. Et funn er en sårbarhet som npm kjenner, og som verken har et åpent
   varsel eller et varsel eieren har avvist, for samme pakke i samme mappe.

| Resultat | Hva som skjer |
|---|---|
| Funn | Saken «npm-pakker må ses på» opprettes eller oppdateres. Flere funn enn sist gir en kommentar, men et nytt funn i stedet for et gammelt gjør det ikke |
| Ingen funn | Saken lukkes |
| npm eller GitHub svarer ikke, eller en låsefil kan ikke leses | Kjøringen blir rød og sier hva som ikke ble kontrollert. En åpen sak blir stående |

npm må også kjenne igjen en gammel pakke med kjente sårbarheter i hver kjøring. Gjør den ikke det, regnes et svar uten
sårbarheter som en feil, ikke som «ingen funn».

**Alle kan lese saken og loggen, så de har bare antallet.** Eieren ser pakkene og repoene lokalt, med innloggingen fra
`gh`:

```bash
node scripts/npm-audit.mjs --details
```

Oppdater pakken i repoet som vanlig. Hvilken pakke som er sårbar i hvilket repo, skal ikke stå i en sak, en pull request
eller en commit-melding før det er rettet.

Varslene leses med et token fra [HofstadNET Audit](#audit-appen) som ikke kan noe annet. Mangler appen rettigheten
Dependabot alerts, går kontrollen likevel, men da er alt npm finner, et funn, også det GitHub har varslet om, og
«Revisjon» melder rettigheten som avvik.

Et varsel GitHub har avvist av seg selv (auto-dismissed), teller ikke som varslet, for det har ingen sett. Skal et slikt
funn bli stående, åpnes varselet igjen og avvises for hånd.

## Når et token eller en dato fornyes

Lista over det som utløper, ligger ikke her lenger, men i databasen til statussiden, bare synlig for eieren
(Avansert › Avhengigheter på statussiden). Den varsler på e-post før noe går ut. Se [beslutning 0005](docs/decisions/0005-utlop-i-statussiden.md).

1. Forny tokenet, `security.txt` eller domenet der det ligger (fremgangsmåten står i e-posten og i lista).
2. Sett den nye utløpsdatoen i Avansert › Avhengigheter på statussiden. Da stopper varslet.

## Sjekker

Regelsettet «Main protection» på `main` krever pull request, stopper force-push og sletting, og krever sjekkene
`validate`, `dependency-review` og `workflow-security`, og at CodeQL ikke har funn på high eller høyere. Det står i
`github.json` og settes med `scripts/apply-settings.mjs`.

```bash
node --test scripts/*.test.mjs                 # testene for sammenligningen, uten nettverk
node scripts/apply-settings.mjs --validate     # kontrollerer github.json
node scripts/certificate-check.mjs --validate  # kontrollerer certificates.json
node scripts/crosscheck.mjs --validate         # kontrollerer crosscheck.json
node scripts/crosscheck.mjs                    # samspillet mellom sidene, med nettverk (bare lesing)
node scripts/npm-audit.mjs                     # sårbare npm-pakker i repoene, med nettverk (bare lesing)
```

## Sikkerhet

Se [SECURITY.md](SECURITY.md).
