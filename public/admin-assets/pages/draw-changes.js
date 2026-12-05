import { html, mount, $, on } from '../lib/dom.js';
import { api } from '../lib/api.js';
import { confirmDialog, formDialog, infoDialog, toast, copyText, errorState } from '../lib/ui.js';
import { fmtDateTime } from '../lib/format.js';

/**
 * Every change to who gives to whom is shown to the admin and approved before it is made. The server lists the
 * ways to make a change (a "plan" each: who gets a new recipient, and what it would break); the admin picks one,
 * and the server applies exactly that plan, refusing if the draw changed in the meantime.
 * Who gives to whom stays hidden until "Show recipients" is pressed; that look is logged.
 */

function planTitle(plan, ctx) {
    switch (plan.kind) {
        case 'move': return `Move ${ctx.recipient} next to ${ctx.santa}`;
        case 'swap': return ctx.leaver ? `Swap with ${plan.changes[1].name}` : `Swap with ${ctx.recipient}'s Santa`;
        case 'only': return `Only change ${ctx.santa}`;
        case 'takeover': return `Their Santa takes over ${ctx.leaver}'s recipient`;
        case 'none': return 'Delete without changing anyone';
        default: return plan.kind;
    }
}

function planSummary(plan, ctx) {
    switch (plan.kind) {
        case 'move': return `${ctx.recipient} and whoever gave to ${ctx.recipient} get new recipients.`;
        case 'swap': return ctx.leaver
            ? `${ctx.leaver}'s Santa takes over ${plan.changes[1].name}'s recipient, and ${plan.changes[1].name} gives to ${ctx.leaver}'s recipient.`
            : `Whoever gave to ${ctx.recipient} takes over ${ctx.santa}'s old recipient.`;
        case 'only': return 'Nobody else changes.';
        case 'takeover': return `Whoever gave to ${ctx.leaver} now gives to ${ctx.leaver}'s recipient. Nobody else changes.`;
        case 'none': return 'Nobody else changes. Fix the draw by hand afterwards, or run it again.';
        default: return '';
    }
}

function openedBadge(person) {
    if (!person.inDraw) return html`<span class="badge"><i class="bi bi-link-45deg"></i>Gets a new link</span>`;
    return person.openedAt
        ? html`<span class="badge badge-warn" title="Opened ${fmtDateTime(person.openedAt)}"><i class="bi bi-envelope-open"></i>Opened · tell them</span>`
        : html`<span class="badge badge-good"><i class="bi bi-envelope"></i>Not opened yet</span>`;
}

function changeLine(change, revealed) {
    if (revealed) return html`${change.from ?? html`<span class="muted">nobody</span>`} <i class="bi bi-arrow-right"></i> <strong>${change.to}</strong>`;
    if (change.to) return html`Now gives to <strong>${change.to}</strong>`;
    return html`<span class="muted">New recipient (hidden)</span>`;
}

function planChoices(preview, ctx, selected) {
    return html`
        ${preview.notice ? html`<div class="callout"><i class="bi bi-info-circle"></i><span>${preview.notice}</span></div>` : ''}
        <div class="row-between plan-head">
            <strong>Choose what happens</strong>
            <button type="button" class="btn btn-sm btn-ghost" data-reveal title="${preview.revealed ? 'Hide who gives to whom' : 'Shows who gives to whom. The look is recorded in the audit log.'}">
                <i class="bi bi-${preview.revealed ? 'eye-slash' : 'eye'}"></i>${preview.revealed ? 'Hide recipients' : 'Show recipients'}</button>
        </div>
        <div class="plan-choices">
            ${preview.plans.map((plan, i) => html`
                <label class="plan-choice ${plan.problems.length ? 'breaks' : ''}">
                    <div class="plan-title">
                        <input type="radio" name="plan" value="${plan.key}" ${plan.key === selected ? 'checked' : ''}>
                        <span class="grow">${planTitle(plan, ctx)}</span>
                        ${plan.problems.length
                            ? html`<span class="badge badge-bad"><i class="bi bi-exclamation-triangle"></i>Breaks the draw</span>`
                            : i === 0 ? html`<span class="badge badge-accent">Recommended</span>` : ''}
                    </div>
                    <div class="hint">${planSummary(plan, ctx)}
                        ${plan.problems.length ? '' : plan.keepsOneChain ? ' The draw stays one chain.' : ' The draw becomes two separate loops, which is fine.'}</div>
                    ${plan.changes.length ? html`
                        <ul class="list plan-changes">
                            ${plan.changes.map(change => html`<li>
                                <div class="grow">
                                    <div class="title">${change.name}</div>
                                    <div class="meta">${changeLine(change, preview.revealed)}</div>
                                </div>
                                ${openedBadge(change)}
                            </li>`)}
                        </ul>` : ''}
                    ${plan.problems.length ? html`
                        <div class="callout callout-warn"><i class="bi bi-exclamation-triangle"></i><span>
                            The Draw and Overview pages will show this as a problem until it is fixed:
                            <ul>${plan.problems.map(problem => html`<li>${problem}</li>`)}</ul></span></div>` : ''}
                </label>`)}
        </div>`;
}

/**
 * Keeps a list of plans in `box` up to date: `fetchPreview(reveal)` returns the server's preview. Returns
 * accessors for the current preview and the chosen plan.
 */
function planPicker(dialog, box, ctx, fetchPreview) {
    let preview = null;
    let selected = null;
    let reveal = false;
    let request = 0;
    const load = async () => {
        const mine = ++request;
        mount(box, html`<p class="muted">Working out the options…</p>`);
        let result;
        try {
            result = await fetchPreview(reveal);
        } catch (err) {
            if (mine !== request) return;
            preview = null;
            mount(box, errorState(err));
            return;
        }
        if (mine !== request) return;
        preview = result;
        if (!preview.plans.some(plan => plan.key === selected)) selected = preview.plans[0]?.key ?? null;
        mount(box, planChoices(preview, ctx, selected));
    };
    on(dialog, 'change', 'input[name=plan]', (e, input) => { selected = input.value; });
    on(dialog, 'click', '[data-reveal]', () => { reveal = !reveal; load(); });
    return {
        load,
        clear: () => { request++; preview = null; selected = null; mount(box, ''); },
        current: () => (preview && selected ? { plan: selected, fingerprint: preview.fingerprint } : null),
    };
}

/** Sends an approved plan; when the draw changed since the preview, shows the new options instead. */
async function submitPlan(picker, send) {
    const choice = picker.current();
    if (!choice) throw new Error('Choose what should happen first.');
    try {
        return await send(choice);
    } catch (err) {
        if (err.status === 409) await picker.load();
        throw err;
    }
}

/**
 * Lets the admin pick who `participant` gives to, then approve exactly how the draw changes.
 * Resolves to the server's result, or null when cancelled.
 */
export async function assignRecipientFlow(participant) {
    const { recipients } = await api(`/participants/${participant.id}/assign-options`);
    let picker;
    let recipientName = '';
    const ctx = { santa: participant.name, get recipient() { return recipientName; } };
    return formDialog({
        title: `Who should ${participant.name} give to?`,
        submitLabel: 'Apply change',
        wide: true,
        body: html`
            <div class="field">
                <label for="assignTo">${participant.name} gives to</label>
                <select id="assignTo" name="recipientId" required>
                    <option value="">Choose…</option>
                    ${recipients.map(r => html`<option value="${r.id}">${r.name}${r.note ? ` · ${r.note}` : ''}</option>`)}
                </select>
                <span class="hint">Nothing changes until you choose one of the options below and apply it.</span>
            </div>
            <div id="assignPlans" class="stack"></div>`,
        onOpen: dialog => {
            const select = $('#assignTo', dialog);
            picker = planPicker(dialog, $('#assignPlans', dialog), ctx, reveal => api(`/participants/${participant.id}/assign-preview`, {
                method: 'POST', body: { recipientId: Number(select.value), reveal },
            }));
            select.addEventListener('change', () => {
                recipientName = recipients.find(r => String(r.id) === select.value)?.name ?? '';
                if (select.value) picker.load(); else picker.clear();
            });
        },
        onSubmit: form => submitPlan(picker, choice => api(`/participants/${participant.id}/assign-recipient`, {
            method: 'POST', body: { recipientId: Number(form.elements.recipientId.value), ...choice },
        })),
    });
}

/**
 * Deletes a participant. When they are in the draw, the admin first sees and approves what happens to it.
 * Resolves to the server's result, or null when cancelled.
 */
export async function deleteParticipantFlow(participant) {
    const path = `/participants/${participant.id}`;
    const first = await api(`${path}/delete-preview`, { method: 'POST', body: {} });
    if (!first.involved) {
        const ok = await confirmDialog({
            title: `Delete ${participant.name}?`,
            message: 'This removes their profile, dossier, photo and audio. They are not in the draw, so nobody else changes.',
            confirmLabel: 'Delete participant',
            danger: true,
        });
        return ok ? api(path, { method: 'DELETE' }) : null;
    }
    let picker;
    let firstLoad = true;
    return formDialog({
        title: `Delete ${participant.name}?`,
        submitLabel: 'Delete participant',
        wide: true,
        body: html`
            <p>This removes their profile, dossier, photo and audio. <strong>They are in the draw:</strong> choose what happens to it.
                Nothing changes until you delete.</p>
            <div id="deletePlans" class="stack"></div>`,
        onOpen: dialog => {
            const submit = $('button[type=submit]', dialog);
            submit.classList.replace('btn-primary', 'btn-danger-solid');
            picker = planPicker(dialog, $('#deletePlans', dialog), { leaver: participant.name }, reveal => {
                if (firstLoad && !reveal) { firstLoad = false; return Promise.resolve(first); }
                return api(`${path}/delete-preview`, { method: 'POST', body: { reveal } });
            });
            picker.load();
        },
        onSubmit: () => submitPlan(picker, choice => api(path, { method: 'DELETE', body: choice })),
    });
}

/**
 * After a change was applied: who got a new recipient (kept hidden), and who of them has to be told because
 * they had already opened their mission. `people` may include the chosen Santa with their new recipient.
 */
export function showChangeResult({ title, lead, people, keepsOneChain, problems }) {
    const toTell = people.filter(p => p.openedAt).length;
    infoDialog({
        title,
        body: html`
            <p>${lead}</p>
            ${problems ? html`<div class="callout callout-danger"><i class="bi bi-exclamation-octagon"></i><span>The draw now has problems, as you approved.
                The <a href="/admin/draw">Draw page</a> lists them until they are fixed by hand or the draw is run again.</span></div>` : ''}
            ${!people.length ? '' : toTell
                ? html`<div class="callout callout-warn"><i class="bi bi-exclamation-triangle"></i><span>${toTell === 1 ? '1 person had' : `${toTell} people had`} already opened their mission and saw their old recipient. Let them know to open their link again.</span></div>`
                : html`<div class="callout callout-good"><i class="bi bi-check2-circle"></i><span>Nobody affected had opened their mission yet, so there is nobody to tell.</span></div>`}
            ${people.length ? html`<ul class="list" style="margin:12px -18px">
                ${people.map(p => html`<li>
                    <div class="grow">
                        <div class="title"><a href="/admin/participants/${p.id}">${p.name}</a></div>
                        <div class="meta">${p.meta ?? 'New recipient (kept hidden)'}</div>
                    </div>
                    ${p.openedAt
                        ? html`<span class="badge badge-warn" title="Opened ${fmtDateTime(p.openedAt)}"><i class="bi bi-envelope-open"></i>Opened their mission · tell them</span>`
                        : html`<span class="badge badge-good"><i class="bi bi-envelope"></i>Not opened yet</span>`}
                    <button type="button" class="btn btn-sm" data-copy-link="${p.id}" title="Copy their personal link"><i class="bi bi-link-45deg"></i>Copy link</button>
                </li>`)}
            </ul>` : ''}
            ${people.length ? html`<p class="muted">Personal links did not change: the same link now shows the new recipient.
                ${problems ? '' : keepsOneChain ? 'The draw is still one chain through everyone.' : 'The draw now runs as separate loops, which is fine: everyone still gives and gets one gift.'}</p>` : ''}`,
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

/** After deleting someone: the result dialog when anyone has to act, a toast otherwise. */
export function showDeleteResult(name, result) {
    toast(`Deleted ${name}`);
    const draw = result.draw;
    if (!draw) return;
    if (!draw.problems && !draw.affected.some(p => p.openedAt)) {
        if (draw.affected.length) toast(`Nobody whose recipient changed had opened their mission yet, so there is nobody to tell.`);
        return;
    }
    showChangeResult({
        title: `${name} is out of the draw`,
        lead: draw.kind === 'none'
            ? 'Nobody else was changed.'
            : `${draw.affected.length} Santa${draw.affected.length === 1 ? '' : 's'} got a new recipient. Everyone else is unchanged.`,
        people: draw.affected,
        keepsOneChain: draw.keepsOneChain,
        problems: draw.problems,
    });
}
