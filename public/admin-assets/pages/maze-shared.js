import { api } from '../lib/api.js';
import { html } from '../lib/dom.js';
import { confirmDialog, formDialog, toast, downloadCsv } from '../lib/ui.js';

/** 83000 -> "1:23", 3723000 -> "1:02:03". */
export function fmtDuration(ms) {
    const total = Math.max(0, Math.round((ms ?? 0) / 1000));
    const h = Math.floor(total / 3600), m = Math.floor(total / 60) % 60, sec = String(total % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

/** A game's time to tenths of a second: 83400 -> "1:23.4". Where tenths decide a tie, whole seconds hide it. */
export function fmtPrecise(ms) {
    const tenths = Math.max(0, Math.round((ms ?? 0) / 100));
    const h = Math.floor(tenths / 36000), m = Math.floor(tenths / 600) % 60, s = String(Math.floor(tenths / 10) % 60).padStart(2, '0');
    return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${s}.${tenths % 10}`;
}

/** The time between two actions: "85 ms", "1.4 s", "2:05". */
export function fmtGap(ms) {
    if (ms === null || ms === undefined) return '';
    if (ms < 1000) return `${ms} ms`;
    if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`;
    return fmtDuration(ms);
}

/** A refusal reason as the server words it ("action #3: ...") as a sentence. */
export function sentence(text) {
    const value = String(text ?? '');
    return value ? value.charAt(0).toUpperCase() + value.slice(1) + (/[.!?]$/.test(value) ? '' : '.') : '';
}

const FLAG_BADGE = { bad: 'badge-bad', warn: 'badge-warn', info: '' };
const FLAG_ICON = { bad: 'exclamation-octagon', warn: 'exclamation-triangle', info: 'info-circle' };

/** A game's flags as badges; the explanation is the tooltip. */
export function flagBadges(flags) {
    return flags.map(flag => html`<span class="badge ${FLAG_BADGE[flag.level]}" title="${flag.detail}"><i class="bi bi-${FLAG_ICON[flag.level]}"></i>${flag.label}</span> `);
}

/** True for a flag that deserves a look (not just context). */
export function isSuspect(game) {
    return game.flags.some(flag => flag.level !== 'info');
}

/** How a game stands: finished or not, and whether it counts. */
export function statusBadges(game) {
    const state = game.status === 'finished'
        ? (game.cheat ? html`<span class="badge badge-warn">Cheat code</span>` : html`<span class="badge badge-good">Finished</span>`)
        : game.endReason === 'restarted' ? html`<span class="badge">Restarted</span>` : html`<span class="badge">Unfinished</span>`;
    return html`${state}
        ${game.disqualifiedAt ? html` <span class="badge badge-bad" title="${game.disqualifiedNote || 'Taken off the scoreboard'}"><i class="bi bi-slash-circle"></i>Disqualified</span>` : ''}
        ${game.onBoard ? html` <span class="badge badge-accent" title="This game is the player's result on the scoreboard"><i class="bi bi-trophy"></i>On scoreboard</span>` : ''}
        ${game.archivedAt ? html` <span class="badge" title="From before a scoreboard reset: counts nowhere">Archived</span>` : ''}`;
}

/** A finished, unarchived game can be taken off the scoreboard (and put back). */
export function canDisqualify(game) {
    return game.status === 'finished' && !game.archivedAt;
}

export function disqualifyButton(game, { small = true } = {}) {
    if (!canDisqualify(game)) return '';
    return game.disqualifiedAt
        ? html`<button type="button" class="btn ${small ? 'btn-sm' : ''}" data-reinstate="${game.id}"><i class="bi bi-arrow-counterclockwise"></i>Reinstate</button>`
        : html`<button type="button" class="btn ${small ? 'btn-sm' : ''} btn-danger" data-disqualify="${game.id}"><i class="bi bi-slash-circle"></i>Disqualify</button>`;
}

/**
 * Asks, then takes the game off the scoreboard or puts it back. Resolves to true when something changed.
 * Nothing is deleted either way.
 */
export async function toggleDisqualified(game) {
    if (game.disqualifiedAt) {
        const ok = await confirmDialog({
            title: 'Put the game back on the scoreboard',
            message: `${game.name}'s game #${game.id} (${game.moveCount} moves) counts again as a result.`,
            confirmLabel: 'Reinstate',
        });
        if (!ok) return false;
        try {
            await api(`/maze/games/${game.id}/disqualification`, { method: 'DELETE' });
            toast('Game reinstated');
            return true;
        } catch (err) {
            toast(err.message, 'error');
            return false;
        }
    }
    const done = await formDialog({
        title: 'Take the game off the scoreboard',
        submitLabel: 'Disqualify',
        body: html`
            <p>${game.name}'s game #${game.id} (${game.moveCount} moves) stops counting: the scoreboard and their own best result fall back to their next best game, if they have one.
                Nothing is deleted. The game stays here with all its actions, and you can put it back at any time.</p>
            <div class="field" style="margin-top:14px">
                <label for="dqNote">Why (only shown in this panel and the data download)</label>
                <textarea id="dqNote" name="note" rows="3" maxlength="500" placeholder="e.g. 44 moves in 3 seconds on the first try"></textarea>
            </div>`,
        onSubmit: async form => {
            await api(`/maze/games/${game.id}/disqualification`, { method: 'PUT', body: { note: form.elements.note.value } });
            return true;
        },
    });
    if (done) toast('Game taken off the scoreboard');
    return !!done;
}

/** Saves the maze data download (GET /maze/export) as JSON, or as one CSV of games or of events. */
export function downloadMazeData(format, data) {
    const stamp = new Date(data.exportedAt).toISOString().slice(0, 10);
    const base = `maze-${data.group.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || data.group.id}-${stamp}`;
    if (format === 'json') {
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
        link.download = `${base}.json`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
        return;
    }
    const col = (label, key = label) => ({ label, value: row => row[key] });
    if (format === 'games') {
        downloadCsv(`${base}-games.csv`, [
            col('gameId', 'id'), col('userId'), col('name'), col('agentName'), col('level'), col('attempt'), col('status'), col('endReason'), col('cheat'), col('archivedAt'),
            col('disqualifiedAt'), col('disqualifiedNote'), col('onBoard'), col('verification'), { label: 'flags', value: game => game.flags.join(' ') }, col('rejections'),
            col('input'), col('moveCount'), col('actions'), col('undos'), col('par'), col('stars'), col('startedAt'), col('finishedAt'),
            col('durationMs'), col('lastActivityAt'), { label: 'events', value: game => game.events.length }, col('wallHits'),
            { label: 'medianGapMs', value: game => game.stats?.medianGapMs }, col('moves'),
        ], data.games);
        return;
    }
    const rows = data.games.flatMap(game => game.events.map(event => ({ ...event, gameId: game.id, userId: game.userId, name: game.name, agentName: game.agentName, level: game.level })));
    downloadCsv(`${base}-events.csv`, [
        col('gameId'), col('userId'), col('name'), col('agentName'), col('level'), col('seq'), col('type'), col('dir'), col('input'), col('reason'),
        { label: 'ballX', value: e => e.ball?.[0] }, { label: 'ballY', value: e => e.ball?.[1] },
        { label: 'mazeX', value: e => e.maze?.[0] }, { label: 'mazeY', value: e => e.maze?.[1] }, col('at'),
    ], rows);
}
