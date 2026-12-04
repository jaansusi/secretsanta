import { api } from '../lib/api.js';
import { html, mount, $, on } from '../lib/dom.js';
import { pageHead } from '../lib/ui.js';
import { fmtDateTime } from '../lib/format.js';
import { fmtPrecise, fmtGap, flagBadges, statusBadges, sentence, disqualifyButton, toggleDisqualified } from './maze-shared.js';

const ARROW = { U: '↑', D: '↓', L: '←', R: '→' };
const CELL = 30;                      // one board cell in SVG units
const PLAY_MS = 220;                  // replay speed: one action per this long
/** A move this soon after the action before it is faster than a hand; shown in red in the actions table. */
const FAST_GAP_MS = 90;

export async function render(view, { params }) {
    const id = Number(params[0]);
    let data = await api(`/maze/games/${id}`);
    let position = 0;                 // actions applied on the board: 0 = the start of the level
    let timer = null;

    const stop = () => { clearInterval(timer); timer = null; };

    /** Where Santa and the maze are after `count` actions: by the rules while the log follows them, else as the browser reported. */
    const placeAt = count => {
        const { level, events } = data;
        for (let i = count - 1; i >= 0; i--) {
            const at = events[i].checked ?? (events[i].ball && events[i].maze ? events[i] : null);
            if (at) return { ball: at.ball, maze: at.maze };
        }
        return { ball: level.ball, maze: level.mazeAt };
    };

    const show = () => {
        const { level, events } = data;
        if (level) {
            const at = placeAt(position);
            $('#replayMaze', view).style.transform = `translate(${at.maze[0] * CELL}px, ${at.maze[1] * CELL}px)`;
            $('#replaySanta', view).style.transform = `translate(${(at.ball[0] + 0.5) * CELL}px, ${(at.ball[1] + 0.5) * CELL}px)`;
        }
        const slider = $('#replaySlider', view);
        if (slider) slider.value = position;
        const event = events[position - 1];
        $('#replayCaption', view).textContent = position === 0
            ? `Start of the level · ${events.length} ${events.length === 1 ? 'action' : 'actions'}`
            : `Action ${position} of ${events.length}: ${describe(event).text}`;
        view.querySelectorAll('#actionRows tr').forEach(row => row.classList.toggle('current', Number(row.dataset.index) === position));
        $('#replayPlay i', view).className = `bi bi-${timer ? 'pause-fill' : 'play-fill'}`;
    };

    const go = (to, { follow = false } = {}) => {
        position = Math.max(0, Math.min(data.events.length, to));
        show();
        if (follow) view.querySelector('#actionRows tr.current')?.scrollIntoView({ block: 'nearest' });
    };

    const draw = () => {
        const { game, level, events, problem } = data;
        const first = events[0] ? new Date(events[0].at).getTime() : 0;
        const stats = game.stats;
        const verdict = game.verification === 'verified'
            ? html`<div class="callout callout-good"><i class="bi bi-shield-check"></i><span><strong>The action log checks out.</strong>
                Replayed through the rules from the start of the level, the ${events.length} recorded actions give exactly this ${game.status === 'finished' ? 'result' : 'position'}: a path of ${game.moves.length} moves.</span></div>`
            : game.verification === 'no-log'
                ? html`<div class="callout ${game.status === 'finished' ? 'callout-danger' : ''}"><i class="bi bi-shield-slash"></i><span><strong>No action log.</strong>
                    ${game.status === 'finished' ? 'Nothing was recorded for this game, so its result cannot be checked. That is normal only for games from before actions were recorded.' : 'Nothing has been recorded for this game yet.'}</span></div>`
                : html`<div class="callout callout-danger"><i class="bi bi-shield-x"></i><span><strong>The action log does not match the result.</strong> ${game.problem}</span></div>`;

        mount(view, html`
            ${pageHead({
                crumbs: html`<a href="/admin/maze">Maze game</a> / <a href="/admin/maze?q=${encodeURIComponent(game.name)}#games">${game.name}</a>`,
                title: `${game.name} · game #${game.id}`,
                sub: html`${game.agentName ? `${game.agentName} · ` : ''}${game.levelName} · their game ${game.attempt} of ${data.otherGames.length + 1} · started ${fmtDateTime(game.startedAt)}`,
                actions: disqualifyButton(game, { small: false }),
            })}
            <p class="flag-row">${statusBadges(game)} ${flagBadges(game.flags)}</p>
            ${game.disqualifiedAt ? html`<div class="callout callout-danger"><i class="bi bi-slash-circle"></i><span><strong>Taken off the scoreboard</strong> on ${fmtDateTime(game.disqualifiedAt)}.
                ${game.disqualifiedNote ? html`Your note: “${game.disqualifiedNote}”.` : ''} The game is kept as it was and can be reinstated.</span></div>` : ''}
            ${verdict}
            ${game.flags.length ? html`<ul class="flag-details">${game.flags.map(flag => html`<li class="flag-${flag.level}"><strong>${flag.label}.</strong> ${flag.detail}</li>`)}</ul>` : ''}

            <div class="grid-main-aside">
                <div class="stack">
                    <section class="card">
                        <div class="card-head"><h2>Replay</h2></div>
                        <div class="card-body">
                            ${level ? board(level) : html`<p class="muted">This game's level no longer exists, so it cannot be drawn.</p>`}
                            <div class="replay-controls">
                                <button type="button" class="icon-button" id="replayFirst" aria-label="To the start"><i class="bi bi-skip-start-fill"></i></button>
                                <button type="button" class="icon-button" id="replayPrev" aria-label="Previous action"><i class="bi bi-caret-left-fill"></i></button>
                                <button type="button" class="icon-button" id="replayPlay" aria-label="Play or pause"><i class="bi bi-play-fill"></i></button>
                                <button type="button" class="icon-button" id="replayNext" aria-label="Next action"><i class="bi bi-caret-right-fill"></i></button>
                                <button type="button" class="icon-button" id="replayLast" aria-label="To the end"><i class="bi bi-skip-end-fill"></i></button>
                                <input type="range" id="replaySlider" min="0" max="${events.length}" step="1" value="0" aria-label="Action" ${events.length ? '' : 'disabled'}>
                            </div>
                            <div class="muted" id="replayCaption" role="status"></div>
                        </div>
                    </section>
                    <section class="card">
                        <div class="card-head"><h2>Actions</h2><span class="count">${events.length} recorded</span></div>
                        ${events.length ? html`<div class="table-wrap action-log"><table class="table dense">
                            <thead><tr><th class="num">#</th><th class="right" title="Since the first action">Time</th><th class="right" title="Since the action before">Gap</th><th>Action</th><th>How</th><th title="Where the action left Santa and the maze">Santa · maze</th><th class="right" title="Moves on the path after the action">Path</th><th>Check</th></tr></thead>
                            <tbody id="actionRows">${events.map((event, index) => {
                                const what = describe(event);
                                const where = event.checked ?? event;
                                const wrongHere = problem && problem.seq === event.seq && !event.checked;
                                return html`<tr class="clickable ${wrongHere ? 'wrong' : ''}" data-index="${index + 1}">
                                    <td class="num muted">${event.seq}</td>
                                    <td class="right nowrap" title="${new Date(event.at).toLocaleString('en-GB')} · received ${new Date(event.receivedAt).toLocaleTimeString('en-GB')}">${fmtPrecise(new Date(event.at).getTime() - first)}</td>
                                    <td class="right nowrap ${event.gapMs !== null && event.gapMs < FAST_GAP_MS && event.type === 'move' ? 'fast-gap' : 'muted'}">${fmtGap(event.gapMs)}</td>
                                    <td class="nowrap"><i class="bi bi-${what.icon}"></i> ${what.text}</td>
                                    <td class="muted">${event.input ?? ''}</td>
                                    <td class="nowrap muted">${where.ball ? `(${where.ball.join(', ')}) · (${where.maze.join(', ')})` : ''}</td>
                                    <td class="right muted">${event.checked ? event.checked.pathLength : ''}</td>
                                    <td>${event.checked ? html`<i class="bi bi-check2 status-pass" title="Possible by the rules, and the positions match"></i>`
                                        : wrongHere ? html`<span class="status-fail"><i class="bi bi-x-octagon"></i> ${sentence(problem.message)}</span>`
                                        : html`<span class="muted" title="The log stopped following the rules before this action">not checked</span>`}</td>
                                </tr>`;
                            })}</tbody>
                        </table></div>` : html`<div class="card-body muted">No actions were recorded for this game.</div>`}
                    </section>
                </div>
                <div class="stack">
                    <section class="card">
                        <div class="card-head"><h2>Game</h2></div>
                        <div class="card-body"><dl class="kv">
                            <dt>Player</dt><dd><a href="/admin/participants/${game.userId}">${game.name}</a></dd>
                            <dt>Moves</dt><dd>${game.moveCount}${game.par !== null ? html` <span class="muted">· shortest possible ${game.par}</span>` : ''}</dd>
                            ${game.stars !== null ? html`<dt>Stars</dt><dd>${'★'.repeat(game.stars)}${'☆'.repeat(3 - game.stars)}</dd>` : ''}
                            <dt>Moves made</dt><dd>${game.actions}${game.undos ? html` <span class="muted">· ${game.undos} taken back</span>` : ''}</dd>
                            <dt>Wall hits</dt><dd>${game.wallHits}</dd>
                            <dt>Time</dt><dd>${game.durationMs !== null ? fmtPrecise(game.durationMs) : html`<span class="muted">not finished</span>`}</dd>
                            ${stats?.logMs !== null && stats?.logMs !== undefined ? html`<dt title="From the first recorded action to the last">By the actions</dt><dd>${fmtPrecise(stats.logMs)}</dd>` : ''}
                            ${stats?.medianGapMs !== null && stats?.medianGapMs !== undefined ? html`
                                <dt title="Half of the moves came faster than this after the move before">Typical gap</dt><dd>${fmtGap(stats.medianGapMs)}</dd>
                                <dt title="The shortest time from one move to the next">Fastest gap</dt><dd>${fmtGap(stats.fastestGapMs)}</dd>` : ''}
                            ${stats ? html`<dt title="Times the maze was left mid-game (tab hidden or back to the dossier)">Pauses</dt><dd>${stats.pauses}${stats.resumes ? html` <span class="muted">· reopened ${stats.resumes}×</span>` : ''}</dd>
                                <dt title="Requests the actions reached the server in">Saves</dt><dd>${stats.saves}</dd>` : ''}
                            <dt>Started</dt><dd>${fmtDateTime(game.startedAt)}</dd>
                            <dt>${game.status === 'finished' ? 'Finished' : 'Last action'}</dt><dd>${fmtDateTime(game.finishedAt ?? game.lastActivityAt)}</dd>
                            <dt>Input</dt><dd>${game.input ?? html`<span class="muted">–</span>`}</dd>
                            <dt>Device</dt><dd>${data.device ? [data.device.device, data.device.browser, data.device.os].filter(Boolean).join(' · ') : html`<span class="muted">–</span>`}</dd>
                        </dl>
                        ${game.moves ? html`<div class="field" style="margin-top:14px"><span class="label">Path</span><code class="path-code">${game.moves.replace(/[UDLR]/g, move => ARROW[move])}</code></div>` : ''}
                        </div>
                    </section>
                    ${data.rejections.length ? html`<section class="card">
                        <div class="card-head"><h2>Refused saves</h2></div>
                        <ul class="list">${data.rejections.map(r => html`<li><div class="grow">
                            <div class="title">${sentence(r.message)}</div>
                            <div class="meta">${fmtDateTime(r.at)} · ${r.action} · <code>${r.code}</code>${r.moves ? ` · claimed ${r.moves.length} moves` : ''}</div>
                            <div class="meta ua">${r.userAgent}</div>
                        </div></li>`)}</ul>
                    </section>` : ''}
                    ${data.otherGames.length ? html`<section class="card">
                        <div class="card-head"><h2>Their other games</h2></div>
                        <ul class="list">${data.otherGames.map(other => html`<li>
                            <div class="grow">
                                <div class="title"><a href="/admin/maze/games/${other.id}">Game ${other.attempt}</a> <span class="muted">· ${other.moveCount} moves${other.durationMs !== null ? ` · ${fmtPrecise(other.durationMs)}` : ''}</span></div>
                                <div class="meta">${fmtDateTime(other.startedAt)}</div>
                            </div>
                            <span>${statusBadges(other)}</span>
                        </li>`)}</ul>
                    </section>` : ''}
                </div>
            </div>`);
        show();
    };
    draw();

    on(view, 'click', '#replayFirst', () => { stop(); go(0, { follow: true }); });
    on(view, 'click', '#replayLast', () => { stop(); go(data.events.length, { follow: true }); });
    on(view, 'click', '#replayPrev', () => { stop(); go(position - 1, { follow: true }); });
    on(view, 'click', '#replayNext', () => { stop(); go(position + 1, { follow: true }); });
    on(view, 'input', '#replaySlider', (event, slider) => { stop(); go(Number(slider.value), { follow: true }); });
    on(view, 'click', '#actionRows tr', (event, row) => { stop(); go(Number(row.dataset.index)); });
    on(view, 'click', '#replayPlay', () => {
        if (timer) { stop(); show(); return; }
        if (position >= data.events.length) position = 0;
        timer = setInterval(() => {
            if (position >= data.events.length) stop();
            go(position + (timer ? 1 : 0), { follow: true });
        }, PLAY_MS);
        show();
    });
    const change = async () => {
        if (!(await toggleDisqualified(data.game))) return;
        stop();
        data = await api(`/maze/games/${id}`);
        draw();
    };
    on(view, 'click', '[data-disqualify]', change);
    on(view, 'click', '[data-reinstate]', change);

    return stop;
}

/** An action in words, with an icon: { text, icon }. */
function describe(event) {
    const arrow = ARROW[event.dir] ?? '';
    switch (event.type) {
        case 'move': return { text: `Move ${arrow}`, icon: 'arrows-move' };
        case 'blocked': return { text: `Wall hit ${arrow} (${event.reason === 'ball' ? 'Santa at the edge' : 'maze at the edge'})`, icon: 'sign-stop' };
        case 'undo': return { text: `Undo ${arrow}`, icon: 'arrow-counterclockwise' };
        case 'resume': return { text: 'Reopened the game', icon: 'box-arrow-in-right' };
        case 'restart': return { text: 'Restarted', icon: 'arrow-repeat' };
        case 'away': return { text: event.reason === 'view' ? 'Left for the dossier' : 'Left the page', icon: 'eye-slash' };
        case 'back': return { text: 'Came back', icon: 'eye' };
        case 'cheat': return { text: `Cheat code (last swipe ${arrow})`, icon: 'magic' };
        case 'solve': return { text: 'Santa in the chimney', icon: 'trophy' };
        default: return { text: event.type, icon: 'dot' };
    }
}

/** The level as an SVG: the board, the chimney, the maze box (moved as a whole) and Santa. Same text format as maze-engine.js. */
function board(level) {
    const [worldW, worldH] = level.world;
    const rows = level.maze;
    const h = (rows.length - 1) / 2;
    const w = (rows[0].length - 1) / 2;
    const walls = [];
    for (let y = 0; y < h; y++) {
        for (let x = 0; x <= w; x++) {
            if (rows[2 * y + 1][2 * x] === '|') walls.push(html`<line x1="${x * CELL}" y1="${y * CELL}" x2="${x * CELL}" y2="${(y + 1) * CELL}"/>`);
        }
    }
    for (let y = 0; y <= h; y++) {
        for (let x = 0; x < w; x++) {
            if (rows[2 * y][2 * x + 1] === '-') walls.push(html`<line x1="${x * CELL}" y1="${y * CELL}" x2="${(x + 1) * CELL}" y2="${y * CELL}"/>`);
        }
    }
    const lines = [];
    for (let x = 1; x < worldW; x++) lines.push(html`<line x1="${x * CELL}" y1="0" x2="${x * CELL}" y2="${worldH * CELL}"/>`);
    for (let y = 1; y < worldH; y++) lines.push(html`<line x1="0" y1="${y * CELL}" x2="${worldW * CELL}" y2="${y * CELL}"/>`);
    return html`<svg class="replay-board" viewBox="-4 -4 ${worldW * CELL + 8} ${worldH * CELL + 8}" role="img" aria-label="The board at the selected action">
        <rect class="rb-world" x="0" y="0" width="${worldW * CELL}" height="${worldH * CELL}"/>
        <g class="rb-grid">${lines}</g>
        <rect class="rb-door" x="${level.door[0] * CELL + 3}" y="${level.door[1] * CELL + 3}" width="${CELL - 6}" height="${CELL - 6}" rx="3"><title>The chimney</title></rect>
        <g class="rb-maze" id="replayMaze"><rect class="rb-floor" x="0" y="0" width="${w * CELL}" height="${h * CELL}"/><g class="rb-walls">${walls}</g></g>
        <g id="replaySanta"><circle class="rb-santa" r="${CELL * 0.3}"><title>Santa</title></circle></g>
    </svg>`;
}
