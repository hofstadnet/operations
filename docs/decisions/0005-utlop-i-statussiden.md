# 0005 Lista over det som utløper ligger i statussiden

Dato: 2026-12-26

## Bakgrunn

`expiry.json` listet alle tokens, hvilke repoer og miljøer de ligger i, hva de gir tilgang til og når de går ut.
Fila hadde ingen hemmeligheter, men i et offentlig repo viser den hvor det lønner seg å lete. Varslene var åpne saker i
dette repoet, med de samme opplysningene.

## Beslutning

Lista ligger i tabellen `expiry` i databasen til statussiden (`worker/src/expiry.js` i hofstadnet/status). Bare eieren
ser og endrer den, under Avansert › Avhengigheter. Statussiden sender én e-post om dagen når noe er innenfor
varslingsgrensen, i stedet for saker på GitHub. Den hentet lista fra `expiry.json` én gang, og så ble fila og
arbeidsflyten «Utløper snart» fjernet herfra.

`certificates.json` blir her: navnene i sertifikatene står uansett i de åpne Certificate Transparency-loggene.

## Konsekvenser

- Kopi: D1 Time Travel (30 dager) og «Last ned lista» i fanen. Lista er ikke med i kopien utenfor Cloudflare ennå,
  fordi tokenene til statussiden mangler rettigheter til R2. Det legges inn neste gang de fornyes.
- Den gamle fila finnes fortsatt i historikken til dette repoet. Den forsvinner bare om repoet flyttes uten historikk
  ([0004](0004-flytte-repo-uten-historikk.md)), og det avgjør eieren.
- Varslet krever at e-postrutingen i sonen virker. «Send testvarsel» i fanen sjekker det.
