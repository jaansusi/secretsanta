import { api } from '../lib/api.js';
import { html, mount, $, on } from '../lib/dom.js';
import { pageHead, toast, info, confirmDialog } from '../lib/ui.js';
import { dataTable } from '../lib/table.js';
import { plural, fmtDateTime, relTime } from '../lib/format.js';
import { navigate, setQuery } from '../lib/router.js';
import { fmtPrecise, flagBadges, statusBadges, isSuspect, sentence, disqualifyButton, toggleDisqualified, downloadMazeData } from './maze-shared.js';

/** Flagged and not dealt with yet. */
const needsReview = game => !game.disqualifiedAt && isSuspect(game);

const HELP = 'The maze bonus mission at /labyrint: move the maze to push Santa into the chimney. Every game is recorded with every action, finished or not, and the server replays those actions before a result counts. The scoreboard ranks fewest moves; with equal moves the faster game (first move to the chimney) ranks higher.';

export async function render(view) {
    let maze, games, rejections;
    const load = async () => {
        [maze, { games, rejections }] = await Promise.all([api('/maze'), api('/maze/games')]);
    };
    await load();

    const filters = () => {
        const live = test => game => !game.archivedAt && test(game);
        const archived = games.some(game => game.archivedAt);
        return [
            { key: 'all', label: archived ? 'Current' : 'All', test: live(() => true) },
            { key: 'finished', label: 'Finished', test: live(game => game.status === 'finished') },
            { key: 'board', label: 'On scoreboard', test: live(game => game.onBoard) },
            { key: 'flagged', label: 'Flagged', test: live(needsReview) },
            { key: 'disqualified', label: 'Disqualified', test: live(game => game.disqualifiedAt) },
            { key: 'unfinished', label: 'Unfinished', test: live(game => game.status !== 'finished') },
            ...(archived ? [{ key: 'archived', label: 'Archived', test: game => game.archivedAt }] : []),
        ];
    };

    const draw = () => {
        const current = games.filter(game => !game.archivedAt);
        const suspects = current.filter(needsReview);
        const leader = maze.board.rows[0];
        const hasData = games.length > 0;
        mount(view, html`
            ${pageHead({
                title: 'Maze game',
                help: HELP,
                actions: html`
                    <a class="btn btn-ghost" href="/labyrint" target="_blank" rel="noopener">Open<i class="bi bi-box-arrow-up-right"></i></a>
                    <button type="button" class="btn" data-maze-export="json" ${hasData ? '' : 'disabled'}><i class="bi bi-download"></i>All data (JSON)</button>
                    <button type="button" class="btn" data-maze-export="games" ${hasData ? '' : 'disabled'}><i class="bi bi-filetype-csv"></i>Games CSV</button>
                    <button type="button" class="btn" data-maze-export="events" ${hasData ? '' : 'disabled'}><i class="bi bi-filetype-csv"></i>Events CSV</button>`,
            })}
            <div class="tiles">
                <div class="tile"><div class="tile-label">Players</div><div class="tile-value">${maze.players}</div>
                    <div class="tile-sub">${leader ? `Leader: ${leader.name}, ${leader.totalMoves} moves` : 'Nobody has finished yet'}</div></div>
                <div class="tile"><div class="tile-label">Games</div><div class="tile-value">${maze.games}</div>
                    <div class="tile-sub">${maze.finished} finished · ${maze.unfinished} unfinished${maze.archived ? ` · ${maze.archived} archived` : ''}</div></div>
                <div class="tile"><div class="tile-label">Flagged ${info('Games you have not disqualified that have something unusual about them: no action log, a log that does not match the result, inhuman or script-like timing, refused saves, the cheat code. A flag is a reason to look, not a verdict.')}</div>
                    <div class="tile-value">${suspects.length}</div>
                    <div class="tile-sub">${suspects.length ? html`<a href="/admin/maze?filter=flagged">Review them</a>` : 'Nothing to review'}</div></div>
                <div class="tile"><div class="tile-label">Disqualified ${info('Games you took off the scoreboard. They are kept in full, here and in the data download.')}</div>
                    <div class="tile-value">${maze.disqualified}</div>
                    <div class="tile-sub">${maze.disqualified ? html`<a href="/admin/maze?filter=disqualified">Show them</a>` : 'None'}</div></div>
                <div class="tile"><div class="tile-label">Refused saves ${info('Saves the server turned down because the actions sent did not follow the rules or did not add up to the result claimed. The game itself never sends one.')}</div>
                    <div class="tile-value">${rejections.length}</div>
                    <div class="tile-sub">${rejections.length ? html`<a href="#refused">See below</a>` : 'None'}</div></div>
            </div>

            <section class="card">
                <div class="card-head"><h2>Scoreboard</h2></div>
                ${maze.board.rows.length || maze.board.unfinished.length ? html`
                    <div class="table-wrap"><table class="table">
                        <thead><tr><th class="num">#</th><th>Agent ${info('Real name, with the agent name participants see on the scoreboard instead', { align: 'left' })}</th><th class="num">Best moves</th><th class="num">Time ${info('Time of the best game, from the first move to the door. Breaks ties between equal moves.')}</th><th>Stars</th><th class="num">Games</th><th class="num">Finished</th><th class="num">Disqualified</th></tr></thead>
                        <tbody>
                            ${maze.board.rows.map(row => html`<tr>
                                <td class="num">${row.rank}</td>
                                <td class="nowrap"><a href="/admin/maze?q=${encodeURIComponent(row.name)}#games">${row.name}</a>${row.agentName ? html` <span class="muted">· ${row.agentName}</span>` : ''}${row.first ? html` <span class="badge badge-accent">first</span>` : ''}${row.cheats ? html` <span class="badge badge-warn" title="Finished ${plural(row.cheats, 'game')} with the hidden cheat code (up up down down left right left right = 67 moves)">cheat code</span>` : ''}</td>
                                <td class="num">${row.totalMoves}</td>
                                <td class="num">${fmtPrecise(row.durationMs)}</td>
                                <td class="nowrap">${'★'.repeat(row.stars)}${'☆'.repeat(Math.max(0, 3 * maze.board.levelCount - row.stars))}</td>
                                <td class="num">${row.games}</td>
                                <td class="num">${row.finished}</td>
                                <td class="num">${row.disqualified || html`<span class="muted">–</span>`}</td>
                            </tr>`)}
                            ${maze.board.unfinished.map(player => html`<tr>
                                <td class="num muted">–</td>
                                <td class="nowrap"><a href="/admin/maze?q=${encodeURIComponent(player.name)}#games">${player.name}</a>${player.agentName ? html` <span class="muted">· ${player.agentName}</span>` : ''}</td>
                                <td class="num muted" title="Moves in their latest unfinished game">${player.latestMoves ?? 0} so far</td>
                                <td class="num muted">–</td>
                                <td class="muted">not finished</td>
                                <td class="num">${player.games}</td>
                                <td class="num">0</td>
                                <td class="num">${player.disqualified || html`<span class="muted">–</span>`}</td>
                            </tr>`)}
                        </tbody>
                    </table></div>` : html`<div class="card-body muted">Nobody has played yet.</div>`}
            </section>

            <section class="card" id="games" style="margin-top:16px">
                <div class="card-head"><h2>Games ${info('Every recorded game. Click one to see each action it was played with and replay it on the board.', { align: 'left' })}</h2></div>
                <div id="gamesTable"></div>
            </section>

            ${rejections.length ? html`<section class="card" id="refused" style="margin-top:16px">
                <div class="card-head"><h2>Refused saves ${info('What the server turned down, newest first. A script or a tampered page shows up here; an honest game never does.', { align: 'left' })}</h2></div>
                <div class="table-wrap"><table class="table">
                    <thead><tr><th>When</th><th>Who</th><th>Game</th><th>Save</th><th>Why it was refused</th><th>Sent from</th></tr></thead>
                    <tbody>${rejections.map(r => html`<tr>
                        <td class="nowrap" title="${fmtDateTime(r.at)}">${relTime(r.at)}</td>
                        <td class="nowrap">${r.userId ? html`<a href="/admin/participants/${r.userId}">${r.name}</a>` : r.name}</td>
                        <td class="nowrap">${r.gameId && games.some(game => game.id === r.gameId) ? html`<a href="/admin/maze/games/${r.gameId}">#${r.gameId}</a>` : html`<span class="muted">–</span>`}</td>
                        <td class="nowrap">${r.action}${r.moves ? html`<div class="sub-cell">${r.moves.length} moves claimed</div>` : ''}</td>
                        <td>${sentence(r.message)}<div class="sub-cell"><code>${r.code}</code> · ${plural(r.events, 'action')} sent</div></td>
                        <td class="sub-cell" title="${r.userAgent}">${[r.device, r.browser, r.os].filter(Boolean).join(' · ')}<div class="ua">${r.userAgent}</div></td>
                    </tr>`)}</tbody>
                </table></div>
            </section>` : ''}

            <section class="card danger-zone" style="margin-top:16px">
                <div class="row-between">
                    <div><strong>Reset scoreboard</strong><p>Empties the scoreboard, e.g. after testing. Games are archived, not deleted, and stay in the data download.</p></div>
                    <button type="button" class="btn btn-danger" id="mazeReset" ${maze.games ? '' : 'disabled'}><i class="bi bi-arrow-counterclockwise"></i>Reset scoreboard</button>
                </div>
            </section>`);

        const available = filters();
        dataTable($('#gamesTable', view), {
            rows: games,
            rowKey: game => game.id,
            noun: 'game',
            emptyIcon: 'grid-3x3',
            emptyText: 'No games yet',
            searchPlaceholder: 'Search player or agent name',
            searchFields: game => [game.name, game.agentName, `#${game.id}`],
            initialSearch: new URLSearchParams(location.search).get('q') || '',
            filters: available,
            initialFilter: available.some(filter => filter.key === new URLSearchParams(location.search).get('filter')) ? new URLSearchParams(location.search).get('filter') : 'all',
            sort: { key: 'startedAt', dir: 'desc' },
            onChange: state => setQuery({ q: state.search.trim() || null, filter: state.filter === 'all' ? null : state.filter }),
            onRowClick: game => navigate(`/admin/maze/games/${game.id}`),
            columns: [
                { key: 'startedAt', label: 'Started', className: 'nowrap', defaultDir: 'desc', sortValue: game => new Date(game.startedAt).getTime(),
                    render: game => html`<a href="/admin/maze/games/${game.id}" title="${fmtDateTime(game.startedAt)}">${relTime(game.startedAt)}</a>` },
                { key: 'name', label: 'Player', className: 'nowrap',
                    render: game => html`<span class="primary-cell">${game.name}</span><div class="sub-cell">${game.agentName ? `${game.agentName} · ` : ''}game ${game.attempt}</div>` },
                { key: 'status', label: 'Result', sortable: false, render: statusBadges },
                { key: 'flags', label: 'Flags', sortValue: game => -game.flags.filter(flag => flag.level !== 'info').length,
                    render: game => (game.flags.length ? flagBadges(game.flags) : game.verification === 'verified' && game.status === 'finished'
                        ? html`<span class="muted" title="The recorded actions replay to exactly this result"><i class="bi bi-check2"></i> checks out</span>` : '') },
                { key: 'moveCount', label: 'Moves', align: 'right', render: game => html`${game.moveCount}${game.par !== null && game.status === 'finished' && game.moveCount === game.par ? html` <span class="muted" title="The shortest possible solution">★</span>` : ''}` },
                { key: 'undos', label: 'Undone', align: 'right', render: game => game.undos ?? html`<span class="muted">–</span>` },
                { key: 'wallHits', label: 'Wall hits', align: 'right' },
                { key: 'durationMs', label: 'Time', align: 'right', render: game => (game.durationMs !== null ? fmtPrecise(game.durationMs) : html`<span class="muted">–</span>`) },
                { key: 'input', label: 'Input', className: 'nowrap', render: game => game.input ?? html`<span class="muted">–</span>` },
                { key: 'actions', label: '', sortable: false, className: 'actions', render: game => disqualifyButton(game) },
            ],
        });
    };
    draw();

    const refresh = async () => {
        await load();
        const scroll = window.scrollY;
        draw();
        window.scrollTo(0, scroll);
    };
    const change = async (event, button) => {
        const game = games.find(candidate => String(candidate.id) === (button.dataset.disqualify ?? button.dataset.reinstate));
        if (game && await toggleDisqualified(game)) await refresh();
    };
    on(view, 'click', '[data-disqualify]', change);
    on(view, 'click', '[data-reinstate]', change);

    on(view, 'click', '#mazeReset', async () => {
        const ok = await confirmDialog({
            title: 'Reset the maze scoreboard',
            message: 'Empties the scoreboard, e.g. after testing: every game so far stops counting and players start from zero. The games are archived, not deleted, and stay in the data download.',
            confirmLabel: 'Reset',
            danger: true,
        });
        if (!ok) return;
        try {
            const { archived } = await api('/maze', { method: 'DELETE' });
            toast(`Scoreboard reset (${plural(archived, 'game')} archived)`);
            await refresh();
        } catch (err) {
            toast(err.message, 'error');
        }
    });

    on(view, 'click', '[data-maze-export]', async (event, button) => {
        try {
            downloadMazeData(button.dataset.mazeExport, await api('/maze/export'));
        } catch (err) {
            toast(err.message, 'error');
        }
    });
}
