"use strict";

// Ranks teams by the ratings of their players and writes leaderboard.md, and docs/data.js for the
// web page in docs/index.html
//
// Teams change players all the time, so ratings belong to players. The starting rating depends on
// the highest division a player has played in. A lineup is as strong as the average of its players,
// and after a match all the players of a lineup move by the same amount. The amount comes from
// Valve's own Glicko code and settings, and older matches count less, as in Valve's model. Prize
// money and LAN wins are not used.

const fs = require('fs');
const path = require('path');

const MODEL = path.join( __dirname, 'counter-strike_regional_standings', 'model' );
const Glicko = require( path.join( MODEL, 'glicko' ) );
const RankingContext = require( path.join( MODEL, 'ranking_context' ) );

const MIN_TEAM_PLAYERS = 3;     // players needed to still be the same team
const DAY = 24 * 3600;
const WINDOW = 365 * DAY;       // older matches have no weight
const FULL_WEIGHT = 30 * DAY;   // newer matches count fully, then the weight falls to 0

// Position of the match's division in the list, or -1 if it is not a league match.
function divisionIndex( match, divisions ) {
    return divisions.findIndex( d => d.events.some( name => match.eventName.startsWith( name ) ) );
}

// Matches that are not on FACEIT, such as LANs, are written by hand in manual-matches.json with the
// FACEIT names of teams and players. Turns them into the format of the imported ones.
function convertManual( manual, imported ) {
    const teamIds = new Map();
    const players = new Map();
    [...imported].sort( (a, b) => a.matchStartTime - b.matchStartTime ).forEach( m => [1, 2].forEach( side => {
        teamIds.set( m[`team${side}Name`], m[`team${side}Id`] );
        m[`team${side}Players`].forEach( p => players.set( p.nick, p ) );
    } ) );
    const find = ( map, name ) => {
        if ( !map.has( name ) )
            throw new Error( `manual-matches.json: "${name}" is not in the FACEIT matches` );
        return map.get( name );
    };
    const slug = text => text.toLowerCase().replace( /[^a-z0-9]+/g, '-' );
    const lineup = side => side.players.map( nick => {
        const { playerId, countryIso } = find( players, nick );
        return { playerId, nick, countryIso };
    } );
    return manual.map( m => {
        const matchStartTime = Date.parse( m.date ) / 1000;
        if ( Number.isNaN( matchStartTime ) )
            throw new Error( `manual-matches.json: cannot read the date "${m.date}"` );
        return {
            matchId: `manual-${matchStartTime}-${slug( m.winner.team )}`,
            matchStartTime,
            team1Id: find( teamIds, m.winner.team ),
            team2Id: find( teamIds, m.loser.team ),
            team1Name: m.winner.team,
            team2Name: m.loser.team,
            team1Players: lineup( m.winner ),
            team2Players: lineup( m.loser ),
            eventId: `manual-${slug( m.event )}`,
            eventName: m.event,
            maps: [],
            score: m.score,
            winningTeam: 1
        };
    } );
}

// Highest division each player has played in, by player ID. Divisions are listed best first.
function findDivisions( matches, divisions ) {
    const best = new Map();
    matches.forEach( match => {
        const rank = divisionIndex( match, divisions );
        if ( rank !== -1 )
            [...match.team1Players, ...match.team2Players].forEach( ( { playerId } ) =>
                best.set( playerId, Math.min( rank, best.get( playerId ) ?? rank ) ) );
    } );
    return new Map( [...best].map( ( [id, rank] ) => [id, divisions[rank]] ) );
}

// Returns players and teams, best first, and the matches that were rated, oldest first.
function ratePlayers( allMatches, { divisions, otherStart, teams: knownTeams } ) {
    if ( allMatches.length === 0 )
        throw new Error( 'no matches' );
    const matches = [...allMatches].sort( (a, b) => a.matchStartTime - b.matchStartTime );
    const end = matches[matches.length - 1].matchStartTime;

    const context = new RankingContext();
    context.setTimeWindow( end - WINDOW, end - FULL_WEIGHT );
    const glicko = new Glicko();
    glicko.setFixedRD( 75 );    // same as Valve's generateRanking()

    const divisionOf = findDivisions( matches, divisions );
    const players = new Map();
    const teams = new Map();
    const average = list => list.reduce( (total, p) => total + p.rating, 0 ) / list.length;

    // FACEIT calls a team without its own page "team_<captain>" and gives it a new ID every time.
    // settings.json can say which team it is. Otherwise, if at least 3 of its players last played
    // together for another team, it is that team.
    function findTeam( match, side ) {
        const team = { id: match[`team${side}Id`], name: match[`team${side}Name`] };
        const known = knownTeams.find( t => t.otherIds.includes( team.id ) );
        if ( known )
            return { id: known.id, name: known.name };
        if ( !team.name.startsWith( 'team_' ) )
            return team;
        const previous = match[`team${side}Players`].filter( p => players.has( p.playerId ) ).map( p => players.get( p.playerId ).team );
        return previous.find( t => previous.filter( other => other.id === t.id ).length >= MIN_TEAM_PLAYERS ) || team;
    }

    const rated = matches.map( match => {
        const isLeague = divisionIndex( match, divisions ) !== -1;
        const sides = [1, 2].map( side => {
            const team = findTeam( match, side );
            const lineup = match[`team${side}Players`].map( ( { playerId, nick, countryIso } ) => {
                if ( !players.has( playerId ) ) {
                    const { name, start } = divisionOf.get( playerId ) || { name: '-', start: otherStart };
                    players.set( playerId, { id: playerId, division: name, start, rating: start, wins: 0, losses: 0 } );
                }
                const player = Object.assign( players.get( playerId ), { nick, country: countryIso } );
                // League matches decide the team. Other tournaments only do for players without any.
                if ( isLeague || !player.hasLeagueTeam )
                    Object.assign( player, { team, hasLeagueTeam: isLeague } );
                return player;
            } );
            const known = teams.get( team.id ) || { wins: 0, losses: 0 };
            const won = match.winningTeam === side;
            teams.set( team.id, {
                ...team,
                ...( isLeague || !known.hasLeagueLineup
                    ? { lineup, hasLeagueLineup: isLeague } : { lineup: known.lineup, hasLeagueLineup: true } ),
                wins: known.wins + won,
                losses: known.losses + !won,
                lastPlayed: match.matchStartTime
            } );
            return { team, lineup, strength: glicko.newTeam( average( lineup ) ) };
        } );

        const [winner, loser] = match.winningTeam === 1 ? sides : [sides[1], sides[0]];
        const before = [winner, loser].map( side => side.strength.rank() );
        const weight = context.getTimestampModifier( match.matchStartTime );
        glicko.singleMatch( winner.strength, loser.strength, weight );
        const change = [winner, loser].map( (side, i) => side.strength.rank() - before[i] );
        winner.lineup.forEach( p => { p.rating += change[0]; p.wins++; } );
        loser.lineup.forEach( p => { p.rating += change[1]; p.losses++; } );
        return { match, winner: winner.team, loser: loser.team, lineups: [winner.lineup, loser.lineup], before, change, weight };
    } );

    // A player only counts for their current team.
    const currentTeams = [...teams.values()]
        .map( t => ( { ...t, lineup: t.lineup.filter( p => p.team.id === t.id ) } ) )
        .filter( t => t.lineup.length >= MIN_TEAM_PLAYERS )
        .map( t => ( { ...t, rating: average( t.lineup ) } ) );

    const byRating = (a, b) => b.rating - a.rating;
    return {
        end,
        rated,
        players: [...players.values()].sort( byRating ),
        teams: currentTeams.sort( byRating ),
        allTeams: [...teams.values()]     // also the ones that are not listed
    };
}

function report( { end, rated, players, teams }, { divisions, otherStart } ) {
    const day = time => new Date( time * 1000 ).toLocaleDateString( 'sv-SE', { timeZone: 'Europe/Rome' } );
    const signed = value => ( value < 0 ? '' : '+' ) + value.toFixed( 1 );
    const cell = value => String( value ).replaceAll( '|', '\\|' );
    const table = ( header, rows ) =>
        [header, header.map( () => '---' ), ...rows].map( row => `| ${row.map( cell ).join( ' | ' )} |` ).join( '\n' );
    // Equal ratings share the same position.
    const position = ( list, item ) => 1 + list.filter( other => other.rating - item.rating > 1e-6 ).length;
    // Such as "S x3, A x2"
    const teamDivisions = t => [...divisions.map( d => d.name ), '-']
        .map( name => [name, t.lineup.filter( p => p.division === name ).length] )
        .filter( ( [, count] ) => count > 0 )
        .map( ( [name, count] ) => `${name} x${count}` ).join( ', ' );

    return [
        `# Italian scene leaderboard as of ${day( end )}`,
        '## Teams',
        `Average rating of the last league lineup, without players who have since played in the league for another team. Teams and players without league matches use the other tournaments. Teams with fewer than ${MIN_TEAM_PLAYERS} players left are not listed.`,
        table( ['#', 'Rating', 'Team', 'Divisions', 'W-L', 'Last match', 'Players'],
            teams.map( t => [position( teams, t ), t.rating.toFixed( 0 ), t.name, teamDivisions( t ), `${t.wins}-${t.losses}`,
                day( t.lastPlayed ), t.lineup.map( p => p.nick ).join( ', ' )] ) ),
        '## Players',
        'Division is the highest one the player has played in. It sets the starting rating: '
            + `${divisions.map( d => `${d.name} ${d.start}` ).join( ', ' )}, only other tournaments ${otherStart}.`,
        table( ['#', 'Rating', 'Player', 'Division', 'Country', 'Team', 'W-L'],
            players.map( p => [position( players, p ), p.rating.toFixed( 0 ), p.nick, p.division, p.country, p.team.name, `${p.wins}-${p.losses}`] ) ),
        '## Matches', 'Lineup ratings are the ones before the match. The change applies to each player.',
        table( ['Date', 'Winner', 'Rating', 'Loser', 'Rating', 'Weight', 'Winner change', 'Loser change'],
            rated.map( r => [day( r.match.matchStartTime ), r.winner.name, r.before[0].toFixed( 0 ), r.loser.name,
                r.before[1].toFixed( 0 ), r.weight.toFixed( 2 ), ...r.change.map( signed )] ) )
    ].join( '\n\n' ) + '\n';
}

// Everything the web page shows. The winner always comes first.
function pageData( { end, rated, players, teams, allTeams }, { divisions, otherStart } ) {
    const events = new Map();
    const matches = rated.map( r => {
        const m = r.match;
        const division = divisions[divisionIndex( m, divisions )];
        events.set( m.eventId, { id: m.eventId, name: m.eventName, division: division ? division.name : '-' } );
        const order = m.winningTeam === 1 ? [1, 2] : [2, 1];
        return {
            id: m.matchId, time: m.matchStartTime, event: m.eventId, weight: r.weight,
            score: m.score,     // only in manual matches, which have no maps and no statistics
            maps: m.maps.map( map => [map.mapName, ...order.map( side => map[`team${side}Score`] )] ),
            sides: order.map( (side, i) => ( {
                team: [r.winner, r.loser][i].id, before: r.before[i], change: r.change[i],
                players: m[`team${side}Players`].map( p =>
                    [p.playerId, p.kills, p.deaths, p.assists, p.headshots, p.damage, p.rounds] )
            } ) )
        };
    } );
    const listed = new Map( teams.map( t => [t.id, t] ) );
    return {
        end, otherStart, matches, events: [...events.values()],
        divisions: divisions.map( ( { name, start } ) => ( { name, start } ) ),
        players: players.map( p => ( { id: p.id, nick: p.nick, country: p.country, division: p.division,
            start: p.start, rating: p.rating, team: p.team.id, wins: p.wins, losses: p.losses } ) ),
        teams: allTeams.map( t => ( { id: t.id, name: t.name, wins: t.wins, losses: t.losses, last: t.lastPlayed,
            rating: listed.has( t.id ) ? listed.get( t.id ).rating : null,
            lineup: ( listed.get( t.id ) || t ).lineup.map( p => p.id ) } ) )
    };
}

module.exports = { ratePlayers, convertManual };

if ( require.main === module ) {
    const input = path.join( __dirname, 'data', 'faceit.json' );
    const config = JSON.parse( fs.readFileSync( path.join( __dirname, 'settings.json' ) ) );
    const imported = JSON.parse( fs.readFileSync( input ) ).matches;
    const manual = JSON.parse( fs.readFileSync( path.join( __dirname, 'manual-matches.json' ) ) );
    const ranking = ratePlayers( [...imported, ...convertManual( manual, imported )], config );
    const text = report( ranking, config );
    fs.writeFileSync( path.join( __dirname, 'leaderboard.md' ), text );
    fs.writeFileSync( path.join( __dirname, 'docs', 'data.js' ),
        `window.DATA = ${JSON.stringify( pageData( ranking, config ), null, 1 )};\n` );
    console.log( text.split( '\n## Players' )[0] );
}
