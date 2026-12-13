# 0002 Ingen `pull_request_target`

## Kontekst

Arbeidsflyten for automatisk merge av Dependabot (`dependabot-automerge.yml`) trenger et token som kan slå på
automatisk merge (`contents: write` og `pull-requests: write`), og en hendelse fra PR-en, som actionen
`fetch-metadata` leser metadataene fra. GitHub har en standardpolicy som blokkerer `pull_request_target` i offentlige
repoer: en arbeidsflyt med den hendelsen stopper før den starter, med «startup failure» på PR-en. Hendelsen kan
tillates med en Actions-policy for repoet eller organisasjonen.

## Beslutning

- Repoet bruker ikke `pull_request_target`, og standardpolicyen står.
- `dependabot-automerge.yml` kjører på `pull_request`. Kjøringer fra Dependabot får som standard et token med bare
  lesetilgang, og `permissions` på jobben gir skrivetilgangen den trenger. PR-er fra forks får aldri skrivetilgang.
- Jobben kjører bare for PR-er laget av Dependabot, sjekker ikke ut koden og bruker `GITHUB_TOKEN`. Actionen
  `fetch-metadata` stopper også når commiten ikke er laget og signert av Dependabot.

## Alternativer

- **Actions-policy som tillater `pull_request_target`.** Arbeidsflyten ville alltid kjørt versjonen fra `main`, men
  policyen åpner for hendelsen GitHub blokkerer fordi den oftest misbrukes, og den er en innstilling som ikke står i
  `github.json`.
- **`workflow_run` etter sjekkene.** Kjører versjonen fra `main`, men hendelsen har ikke PR-en som `fetch-metadata`
  leser, og flyten blir mer sammensatt.

## Konsekvenser

- Automatisk merge avhenger ikke av en innstilling utenfor repoet.
- Arbeidsflyten kjører versjonen i PR-en. En Dependabot-PR som oppdaterer en action i `dependabot-automerge.yml`,
  kjører den nye versjonen med skrivetilgang i sin egen kjøring. Låsing til commit-SHA og ventetiden før nye versjoner
  foreslås (`cooldown` i `.github/dependabot.yml`), begrenser risikoen.
- En arbeidsflyt som trenger `pull_request_target`, krever et nytt beslutningsnotat og en Actions-policy som tillater
  hendelsen.
