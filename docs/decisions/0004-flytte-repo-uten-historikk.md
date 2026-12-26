# 0004 Flytte et repo til nytt repo uten historikk

Dato: 2026-12-26

## Bakgrunn

Når noe ikke lenger skal stå i et offentlig repo, holder det ikke å rette `main`: det finnes i gamle commits, i
pull requests (GitHub beholder commitene bak hver PR selv etter en force-push) og i redigeringshistorikken til
PR-tekstene. Bare et nytt repo fjerner det.

## Beslutning

Repoet flyttes med `scripts/move-repo.mjs` ([docs/move-repo.md](../move-repo.md)): det gamle får et midlertidig
navn, et nytt lages fra malen med samme navn og én commit, innstillingene settes fra `github.json`, og
hemmelighetene kopieres kryptert av arbeidsflyten Flytting i det gamle repoet, så ingen verdier må skrives inn eller
finnes i klartekst utenfor Actions. Det gamle slettes først når det nye er kontrollert i drift, og etter en full kopi
lokalt.

## Konsekvenser

- Pull requests, saker og Actions-historikk før flyttingen finnes bare i kopien.
- Flytting er en arbeidsflyt som leser hemmelighetene i hvert miljø, navn for navn som i `github.json`. Den krever
  godkjenning i miljøet `flytting`, krypterer bare til nøklene i planen og skriver aldri ut verdier.
- Andre tråder og kloner må starte fra den nye `main`.
