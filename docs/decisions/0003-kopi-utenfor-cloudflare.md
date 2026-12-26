# 0003 Kryptert kopi utenfor Cloudflare

## Kontekst

Flylogg og Været har sikkerhetskopier i egne R2-bøtter, låst i 30 dager. De ligger på samme Cloudflare-konto som
dataene. Blir kontoen borte, stengt eller overtatt, er både dataene og kopiene borte. Turene, sporene og klubbdataene kan
ikke hentes på nytt (flights beslutning 0011), og målingene i Været bygger et grunnlag over mange år. I desember 2026
bestemte eieren at kopien skal ligge eksternt, hos en annen leverandør.

## Beslutning

- En planlagt arbeidsflyt her (`offsite.yml`) kopierer hver natt de ferdige kopiene i `flights-backup` og `wx-backup`
  til en S3-bøtte hos en annen leverandør (`scripts/offsite.mjs`, `offsite.json`). Den leser kopiene, ikke dataene, så
  Workerne er uendret og formatene er de samme.
- Hver fil krypteres for eierens offentlige nøkkel før den sendes (X25519 og AES-256-GCM, Node uten pakker). Den private
  nøkkelen finnes bare hos eieren.
- Tokenet mot R2 kan bare lese de to bøttene. Nøkkelen hos leverandøren kan bare liste og skrive.
- Bøtta låser hver fil i 30 dager i samsvarsmodus og sletter den etter 40. Filene (spor og bilder) kopieres helt på nytt
  hver 28. dag, så den nyeste hele kopien alltid er låst. Dagskopiene og ukekopiene kopieres når de er hele.
- Leverandøren er Backblaze B2 i EU-regionen (Amsterdam), valgt av eieren «enn så lenge»: billig for så lite data, og
  med objektlås. Kontoen er egen for hofstadnet, med en e-postadresse som ikke går gjennom Cloudflare. Skriptet bruker vanlig S3 (Signature V4), så leverandøren
  kan byttes ved å endre `target` i `offsite.json`.

## Alternativer

- **Eierens PC.** Ingen ny leverandør, men avhenger av at PC-en står på, og en kopi hjemme har ingen lås mot sletting.
- **Kopiere fra Workerne.** Bruker kallene og CPU-tiden som allerede er presset i flights, og nøkkelen hos leverandøren
  ville ligget på samme konto som det den skal beskytte mot.
- **rclone eller en annen ferdig klient.** Mye kode å stole på i en jobb med nøkler, og kryptering med passord i stedet
  for offentlig nøkkel, så jobben ville kunnet lese kopien.
- **Speile filene fortløpende i stedet for hele kopier hver 28. dag.** Mindre å sende, men låsen dekker bare filer som er
  nyere enn 30 dager, så gamle spor kunne vært overskrevet av en som har nøkkelen.

## Konsekvenser

- Kopien tåler tap av Cloudflare-kontoen og av GitHub-kontoen. Uten den private nøkkelen kan den ikke leses, heller ikke
  av eieren: nøkkelen må ligge i passordbehandleren.
- Det som slettes på Flylogg, ligger i kopien utenfor Cloudflare i høyst ti uker. Det står på personvernsiden.
- En leverandør til har krypterte persondata. Den ser filnavnene (interne id-er) og størrelsene, ikke innholdet.
- Kostnaden er noen kroner i måneden med rundt 10 GB per hele kopi (desember 2026).
- GitHub-kjøringen henter alt fra R2 hver 28. dag. Henting fra R2 er gratis, og kallene er godt innenfor grensene.
