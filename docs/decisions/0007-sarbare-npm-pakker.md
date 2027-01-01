# 0007 npm spørres direkte om sårbare pakker

Dato: 2027-01-01

## Bakgrunn

Dependabot-varslene om de samme sårbarhetene kom 12 til 40 timer etter at de ble publisert, og i ett repo kom de aldri,
selv om varslingen var slått på. `npm audit` fant dem med en gang. Ingen åpne varsler betyr altså ikke at pakkene er i
orden, og «Revisjon» ser bare at varslingen er på.

## Beslutning

- «Pakkesjekk» spør npm hver dag om versjonene i hver `package-lock.json` på `main` i alle repoene, og melder det GitHub
  ikke har varslet om. Det GitHub har varslet om, håndterer Dependabot.
- Endepunktet `npm audit` bruker, kalles direkte fra skriptet, ikke med npm-klienten.
- Saken og loggen er åpne, og har bare antallet. Navnene vises lokalt med `--details`.
- Repoene leses med `GITHUB_TOKEN`. Appen «HofstadNET Audit» får rettigheten Dependabot alerts (lese), og tokenet i
  jobben har bare den. Uten rettigheten går kontrollen likevel, og alt npm finner, meldes.

## Alternativer

- **`npm audit` i CI i hvert repo.** Kjører bare når noe endres, skriver navnene i en åpen logg, og må vedlikeholdes i
  hvert repo.
- **Bare npm, uten å sammenligne.** Trenger ingen ny rettighet, men gir en sak for alt Dependabot alt har varslet om, og
  et varsel eieren har avvist, ville blitt meldt hver dag.
- **Et steg i «Revisjon».** Den kjører ukentlig. Det er for sjelden for varsler som kommer et døgn for sent.
- **Navnene i et privat varsel** (security advisory, kodeskanning eller Status). Krever skriverettigheter i repoene eller
  en ny kobling, for noe eieren kan se med én kommando.

## Konsekvenser

- Kontrollen finner det npm kjenner. En sårbarhet som ingen har meldt til databasen npm og GitHub deler, finner den
  ikke.
- Svarer ikke npm, blir kjøringen rød. En stille kontroll betyr at den har fått svar.
- Et funn uten varsel kan ikke avvises i GitHub. Saken står til pakken er oppdatert eller GitHub har varslet.
- Et varsel GitHub har avvist av seg selv, teller ikke som varslet. Eieren kan åpne det igjen og avvise det for hånd.
