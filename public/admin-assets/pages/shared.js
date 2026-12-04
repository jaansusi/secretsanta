import { html, on } from '../lib/dom.js';
import { fmtDateTime, relTime } from '../lib/format.js';
import { api } from '../lib/api.js';
import { infoDialog, toast, copyText } from '../lib/ui.js';

/** Icons for site events and admin actions in feeds. */
const EVENT_ICONS = {
    page_view: 'eye', link_open: 'link-45deg', link_invalid: 'x-octagon', login_google: 'google', login_failed: 'person-x',
    reveal: 'envelope-open', reveal_error: 'exclamation-octagon', reveal_closed: 'lock', letter_view: 'envelope-paper',
    briefing_complete: 'soundwave', briefing_replay: 'arrow-repeat', autoplay_blocked: 'volume-mute',
    maze_open: 'grid-3x3', maze_start: 'play', maze_complete: 'trophy', maze_rejected: 'shield-x',
};
const AUDIT_ICONS = { participant: 'person', family: 'house-heart', settings: 'gear', draw: 'shuffle', dossier: 'folder2-open', data: 'box-arrow-in-down', group: 'collection', maze: 'grid-3x3' };

export function eventLabel(eventTypes, type) {
    return eventTypes?.[type] || type;
}

export function eventItem(event, eventTypes, { showUser = true } = {}) {
    return html`<li>
        <span class="dot"><i class="bi bi-${EVENT_ICONS[event.type] || 'dot'}"></i></span>
        <div class="grow">
            <div class="title">${showUser ? (event.userName
                ? html`<a href="/admin/participants/${event.userId}">${event.userName}</a> `
                : html`<span class="muted">Anonymous visitor </span>`) : ''}${lowerFirst(eventLabel(eventTypes, event.type), showUser)}</div>
            <div class="meta" title="${fmtDateTime(event.createdAt)}">${relTime(event.createdAt)} · ${[event.device, event.browser].filter(Boolean).join(', ')}</div>
        </div>
    </li>`;
}

export function auditItem(entry) {
    const area = entry.action.split('.')[0];
    return html`<li>
        <span class="dot admin"><i class="bi bi-${AUDIT_ICONS[area] || 'pencil'}"></i></span>
        <div class="grow">
            <div class="title">${auditSummary(entry)}</div>
            <div class="meta" title="${fmtDateTime(entry.createdAt)}">${relTime(entry.createdAt)} · ${entry.actorName}</div>
        </div>
    </li>`;
}

/**
 * An audit summary with its secret parts (who gives to whom, marked ||like this|| by the server) hidden
 * until clicked. Entries written before the marking existed are recognised by their wording.
 */
export function auditSummary(entry) {
    let summary = entry.summary || '';
    if (entry.action === 'draw.insert' && !summary.includes('||')) {
        summary = summary.replace(/^(Added .+? to the draw: )(.+)( now gives to them)$/, '$1||$2||$3');
    }
    return html`${summary.split('||').map((part, i) => (i % 2
        ? html`<span class="secret" role="button" tabindex="0" data-secret="${part}" title="Click to show">hidden<i class="bi bi-eye"></i></span>`
        : part))}`;
}

// Capture phase, so revealing a name inside a link (activity table) does not also follow the link.
const toggleSecret = event => {
    const chip = event.target.closest?.('.secret');
    if (!chip || (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    event.stopPropagation();
    const shown = chip.classList.toggle('shown');
    chip.textContent = shown ? chip.dataset.secret : 'hidden';
    if (!shown) chip.insertAdjacentHTML('beforeend', '<i class="bi bi-eye"></i>');
    chip.title = shown ? 'Click to hide' : 'Click to show';
};
document.addEventListener('click', toggleSecret, true);
document.addEventListener('keydown', toggleSecret, true);

function lowerFirst(text, apply) {
    return apply ? text.charAt(0).toLowerCase() + text.slice(1) : text;
}

/** Mission status for one participant, as a badge. */
export function missionBadge(participant, drawn) {
    if (!participant.hasAssignment) {
        return drawn ? html`<span class="badge badge-bad"><i class="bi bi-x-circle"></i>Not in draw</span>` : html`<span class="badge">Not drawn</span>`;
    }
    const activity = participant.activity;
    if (activity?.briefingComplete) return html`<span class="badge badge-good" title="Opened ${fmtDateTime(activity.firstReveal)}"><i class="bi bi-soundwave"></i>Heard Santa</span>`;
    if (activity?.firstReveal) return html`<span class="badge badge-good" title="Opened ${fmtDateTime(activity.firstReveal)}"><i class="bi bi-envelope-open"></i>Opened</span>`;
    return html`<span class="badge badge-warn"><i class="bi bi-hourglass-split"></i>Not opened</span>`;
}

export function dayLabel(day, long = false) {
    const date = new Date(day + 'T00:00:00');
    return date.toLocaleDateString('en-GB', long ? { weekday: 'short', day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short' });
}

/** Shown in the delete confirmation: what deleting does to the draw. */
export function deleteDrawNote(participant) {
    return participant.hasAssignment
        ? html`<strong>They are in the current draw:</strong> whoever gives to ${participant.name} takes over ${participant.name}'s recipient, and nobody else changes.`
        : '';
}

/**
 * After deleting someone who was in the draw: whose recipient changed (kept hidden), and who of them has to be
 * told because they had already opened their mission. Nothing is shown when nobody needs to act.
 */
export function showWithdrawResult(name, draw) {
    if (!draw) return;
    const toTell = draw.affected.filter(p => p.openedAt);
    if (!toTell.length) {
        toast(`${name} is out of the draw. Their Santa had not opened their mission yet, so there is nobody to tell.`);
        return;
    }
    infoDialog({
        title: `${name} is out of the draw`,
        body: html`
            <p>${draw.affected.length === 1
                ? `The Santa who gave to ${name} now gives to ${name}'s recipient instead.`
                : `The Santa who gave to ${name} could not take over ${name}'s recipient (family or last-year rules), so two Santas got a new recipient.`}
                Everyone else is unchanged.</p>
            <div class="callout callout-warn"><i class="bi bi-exclamation-triangle"></i><span>${toTell.length === 1 ? '1 person had' : `${toTell.length} people had`} already opened their mission and saw their old recipient. Let them know to open their link again.</span></div>
            <ul class="list" style="margin:12px -18px">
                ${draw.affected.map(p => html`<li>
                    <div class="grow">
                        <div class="title"><a href="/admin/participants/${p.id}">${p.name}</a></div>
                        <div class="meta">New recipient (kept hidden)</div>
                    </div>
                    ${p.openedAt
                        ? html`<span class="badge badge-warn" title="Opened ${fmtDateTime(p.openedAt)}"><i class="bi bi-envelope-open"></i>Opened their mission · tell them</span>`
                        : html`<span class="badge badge-good"><i class="bi bi-envelope"></i>Not opened yet</span>`}
                    <button type="button" class="btn btn-sm" data-copy-link="${p.id}" title="Copy their personal link. It did not change."><i class="bi bi-link-45deg"></i>Copy link</button>
                </li>`)}
            </ul>
            <p class="muted">Personal links did not change: the same link now shows the new recipient.
                ${draw.keepsOneChain ? '' : 'The draw now runs as two separate loops, which is fine: everyone still gives and gets one gift.'}</p>`,
        onOpen: dialog => {
            on(dialog, 'click', 'a[href]', () => dialog.close());
            on(dialog, 'click', '[data-copy-link]', async (e, button) => {
                try {
                    const { url } = await api(`/participants/${button.dataset.copyLink}/link`);
                    if (url) await copyText(url, 'Personal link copied');
                } catch (err) {
                    toast(err.message, 'error');
                }
            });
        },
    });
}
