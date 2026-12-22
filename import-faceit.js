"use strict";

// Downloads the matches listed in faceit.json into data/faceit.json, with the players who
// really played each match. Needs a FACEIT server side API key:
//
//   FACEIT_API_KEY=... node import-faceit.js
//
// Match statistics and player profiles are downloaded once and kept in data/raw/faceit.

const fs = require('fs');
const path = require('path');

const API = 'https://open.faceit.com/data/v4';
const CACHE_DIR = path.join( __dirname, 'data', 'raw', 'faceit' );
const OUTPUT = path.join( __dirname, 'data', 'faceit.json' );
const PARALLEL = 6;     // downloads at the same time
const KEY = ( process.env.FACEIT_API_KEY || '' ).trim();

// Like Promise.all( items.map( work ) ), with at most PARALLEL running at once.
async function mapParallel( items, work ) {
    const results = [];
    let next = 0;
    await Promise.all( Array.from( { length: PARALLEL }, async () => {
        while ( next < items.length ) {
            const index = next++;
            results[index] = await work( items[index] );
        }
    } ) );
    return results;
}

// Returns null if FACEIT does not have it.
async function get( url ) {
    for ( let attempt = 1; ; attempt++ ) {
        const response = await fetch( API + url, { headers: { Authorization: `Bearer ${KEY}` } } );
        if ( response.ok )
            return response.json();
        if ( response.status === 404 )
            return null;
        if ( attempt === 4 || ( response.status !== 429 && response.status < 500 ) )
            throw new Error( `FACEIT answered ${response.status} for ${url}` );
        await new Promise( resolve => setTimeout( resolve, 2000 * attempt ) );
    }
}

async function getCached( name, url ) {
    const file = path.join( CACHE_DIR, name + '.json' );
    if ( fs.existsSync( file ) )
        return JSON.parse( fs.readFileSync( file ) );
    const data = await get( url );
    if ( data !== null )
        fs.writeFileSync( file, JSON.stringify( data ) );
    return data;
}

async function getAll( url, pageSize ) {
    const items = [];
    for ( ; ; ) {
        const page = await get( `${url}?offset=${items.length}&limit=${pageSize}` );
        if ( page === null )
            throw new Error( `not found on FACEIT: ${url}` );
        items.push( ...page.items );
        if ( page.items.length < pageSize )
            return items;
    }
}

async function convertMatch( match, stats ) {
    const factions = [match.teams.faction1, match.teams.faction2];
    const teamStats = ( round, faction ) => {
        const team = round.teams.find( t => t.team_id === faction.faction_id );
        if ( team === undefined )
            throw new Error( `teams do not correspond in match ${match.match_id}` );
        return team;
    };
    // Totals over all the maps of the match.
    const total = ( playerId, stat ) => stats.rounds.flatMap( r => r.teams ).flatMap( t => t.players )
        .filter( p => p.player_id === playerId )
        .reduce( (sum, p) => sum + Number( p.player_stats[stat] || 0 ), 0 );
    const roundsPlayed = playerId => stats.rounds
        .filter( r => r.teams.some( t => t.players.some( p => p.player_id === playerId ) ) )
        .reduce( (sum, r) => sum + Number( r.round_stats.Rounds ), 0 );
    const lineup = async faction => {
        const players = [];
        for ( const { player_id, nickname } of teamStats( stats.rounds[0], faction ).players ) {
            const profile = await getCached( `player-${player_id}`, `/players/${player_id}` );
            players.push( {
                playerId: player_id,
                nick: nickname,
                countryIso: profile ? profile.country.toLowerCase() : 'unknown',
                kills: total( player_id, 'Kills' ),
                deaths: total( player_id, 'Deaths' ),
                assists: total( player_id, 'Assists' ),
                headshots: total( player_id, 'Headshots' ),
                damage: total( player_id, 'Damage' ),
                rounds: roundsPlayed( player_id )
            } );
        }
        return players;
    };
    return {
        matchId: match.match_id,
        matchStartTime: match.started_at || match.finished_at,
        team1Id: factions[0].faction_id,
        team2Id: factions[1].faction_id,
        team1Name: factions[0].name,
        team2Name: factions[1].name,
        team1Players: await lineup( factions[0] ),
        team2Players: await lineup( factions[1] ),
        eventId: match.competition_id,
        eventName: match.competition_name,
        maps: stats.rounds.map( round => ( {
            mapName: round.round_stats.Map,
            team1Score: Number( teamStats( round, factions[0] ).team_stats['Final Score'] ),
            team2Score: Number( teamStats( round, factions[1] ).team_stats['Final Score'] )
        } ) ),
        winningTeam: match.results.winner === 'faction1' ? 1 : 2
    };
}

async function run() {
    if ( KEY === '' )
        throw new Error( 'set FACEIT_API_KEY to a server side key from https://developers.faceit.com' );
    const config = JSON.parse( fs.readFileSync( path.join( __dirname, 'faceit.json' ) ) );
    fs.mkdirSync( CACHE_DIR, { recursive: true } );

    const championships = [...config.championships];
    for ( const id of config.organizers ) {
        const list = await getAll( `/organizers/${id}/championships`, 50 );
        championships.push( ...list.filter( c => c.game_id === 'cs2' ).map( c => c.championship_id ) );
    }

    const found = new Map();
    const lists = await mapParallel( championships, id => getAll( `/championships/${id}/matches`, 100 ) );
    lists.flat().forEach( m => found.set( m.match_id, m ) );
    for ( const id of config.matches ) {
        const match = await get( `/matches/${id}` );
        if ( match === null )
            throw new Error( `not found on FACEIT: match ${id}` );
        found.set( id, match );
    }

    // No statistics means nobody played on that match page: a forfeit, a bye, or a result typed
    // in by an admin.
    const finished = [...found.values()].filter( m => m.status === 'FINISHED' );
    const stats = await mapParallel( finished, m => getCached( `stats-${m.match_id}`, `/matches/${m.match_id}/stats` ) );
    const skipped = finished.filter( (m, i) => stats[i] === null );
    const matches = await mapParallel( finished.filter( (m, i) => stats[i] !== null ),
        m => convertMatch( m, stats[finished.indexOf( m )] ) );
    matches.sort( (a, b) => a.matchStartTime - b.matchStartTime );
    fs.writeFileSync( OUTPUT, JSON.stringify( { matches }, null, 4 ) );

    const perEvent = new Map();
    matches.forEach( m => perEvent.set( m.eventName, ( perEvent.get( m.eventName ) || 0 ) + 1 ) );
    perEvent.forEach( (count, name) => console.log( `${String( count ).padStart( 4 )}  ${name}` ) );
    console.log( `${String( matches.length ).padStart( 4 )}  matches in total` );

    // A real score without statistics was probably played on another match page. Look for one with
    // most of the same players within a day.
    const wasPlayedElsewhere = match => {
        const roster = new Set( [match.teams.faction1, match.teams.faction2].flatMap( t => t.roster.map( p => p.player_id ) ) );
        return matches.some( m => Math.abs( m.matchStartTime - match.finished_at ) < 24 * 3600
            && [...m.team1Players, ...m.team2Players].filter( p => roster.has( p.playerId ) ).length >= 6 );
    };
    const scored = skipped.filter( m => m.results && Math.max( ...Object.values( m.results.score ) ) > 3 && !wasPlayedElsewhere( m ) );
    console.log( `\n${skipped.length} results skipped because nobody played on that match page.` );
    if ( scored.length > 0 ) {
        console.log( 'These have a real score. If they were played on another match page, add its ID to "matches" in faceit.json:' );
        scored.forEach( m => console.log( `  ${m.competition_name}: ${m.teams.faction1.name} ${m.results.score.faction1}-${m.results.score.faction2} ${m.teams.faction2.name}  ${m.match_id}` ) );
    }
}

run().catch( error => {
    console.error( error.message );
    process.exitCode = 1;
} );
