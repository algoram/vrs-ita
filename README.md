# VRS Italia

**[Classifica CS2 italiana](https://algoram.github.io/vrs-ita/)**: squadre, giocatori, partite e tornei.

An unofficial ranking of the teams and players in Italian CS2 tournaments, inspired by Valve's
[Regional Standings](https://github.com/ValveSoftware/counter-strike_regional_standings). The page is
served from `docs/`.

## Update it

Needs Node.js 18 or later, and Valve's repository for the rating code:

    git clone --depth 1 https://github.com/ValveSoftware/counter-strike_regional_standings

    FACEIT_API_KEY=... node import-faceit.js    # download matches into data/faceit.json
    node leaderboard.js                         # write leaderboard.md and docs/data.js

Commit and push the changes to update the page. To see it first, open `docs/index.html` in a browser.

The key is a server side key from https://developers.faceit.com. What to import is in `faceit.json`:

- `organizers`: every CS2 championship of an organizer, including future ones
- `championships`: single championships, by the ID in their link
- `matches`: single matches, for the ones replayed outside the championship

Matches that are not on FACEIT, such as LANs, go in `manual-matches.json`, with team and player names
as they are on FACEIT and the winner's score first. They need no maps or statistics.

## How it works

- Ratings belong to players, because teams change players all the time. A
  lineup is as strong as the average of its players, and after a match all of them move by the same
  amount, computed with Valve's Glicko code and settings.
- Players start at a rating that depends on the highest division they have played in, even once and
  even if it was later. The ratings are in `settings.json`, best division first. Each division lists
  how its tournament names begin, so add matches replayed outside the championship there too.
- A team's rating is the average of its last league lineup. A player only counts for the last team
  they played with in the league (the tournaments listed under `divisions` in `settings.json`). Other
  tournaments change ratings and W-L records, but only decide the team of players who never played in
  the league. A team with fewer than 3 players left is not listed.
- FACEIT gives teams without their own page a new ID and a name like `team_dav1e-`. They are matched to
  a real team by their players. If that picks the wrong one, set it under `teams` in `settings.json`.
- Matches count fully for 30 days, then less and less until they stop counting after one year. They
  still show in the W-L record.
- Lineups are the players who really played the first map. Forfeits do not count.
- Everyone who played is listed, whatever their country and number of matches.
- Prize money, LAN wins and FACEIT Elo are not considered.

Match data from FACEIT. Not affiliated with Valve, FACEIT or the tournament organizers.
