# 0006 Cloudflare-endringene går uten godkjenning til testpilotene er med

Dato: 2027-01-01

## Bakgrunn

Miljøet `cloudflare` i hofstadnet-web, flights, wx, status og app krevde godkjenning fra teamet `maintainers` før
OpenTofu apply. Fra 11.12.2026 til 1.1.2027 ble 11 endringer godkjent og ingen avvist. De fleste ventet under ti
minutter, to ventet over 2,5 timer. Ingen slettet noe: de endret fartsgrenser, livssyklus og lås i R2, SSL-valget og
Access-appene. Eieren godkjente uten å gjøre annet, og ville at prosessen skulle gå raskere.

## Beslutning

Fram til testpilotene tar siden i bruk, har miljøet `cloudflare` ingen godkjennere. Apply kjører rett etter plan
på `main`. Miljøet har fortsatt bare `main`, og tokenet som kan endre Cloudflare, ligger fortsatt bare der.
Miljøet `flytting` beholder godkjenningen.

## Konsekvenser

- En endring i `infra/` som er slått sammen, når Cloudflare uten at noen ser planen først. Pull requesten og
  sjekken `check` er eneste kontroll. Sammendraget av planen står fortsatt i kjøringen.
- Dokumentasjonen i de fem repoene beskriver godkjenningen. Den står til godkjenningen kommer tilbake.
- Før testpilotene slippes inn: legg `reviewers` tilbake i `github.json` (gjerne bare for planer som sletter, bytter
  ut eller endrer Access og låsen i R2), og kjør `--apply`.
