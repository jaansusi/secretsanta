import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/sequelize';
import { Sequelize } from 'sequelize-typescript';
import { Transaction } from 'sequelize';
import * as crypto from 'crypto';
import { User } from 'src/user/entities/user.entity';
import { Family } from 'src/family/entities/family.entity';
import { EncryptionService, EncryptionStrategy } from 'src/encryption/encryption.service';
import { AuditActor, AuditService, secret } from 'src/audit/audit.service';

export type CheckStatus = 'pass' | 'fail' | 'warn' | 'na';

export interface DrawCheck {
    key: string;
    label: string;
    status: CheckStatus;
    detail?: string;
}

/** Something a proposed change would break, worded with names and without giving any pair away. */
export interface PlanProblem {
    text: string;
    hidden: string;
}

/** One way to carry out a change to the draw, shown to the admin for approval before anything is written. */
export interface DrawPlan {
    key: string;
    kind: 'move' | 'swap' | 'only' | 'takeover' | 'none';
    /** Giver -> new recipient. */
    changes: Map<User, User>;
    problems: PlanProblem[];
    keepsOneChain: boolean;
}

interface Node {
    id: number;
    name: string;
    familyId: number | null;
    lastYearGiftingToId: number | null;
}

/** Search budget per attempt, so an impossible constraint set fails fast instead of hanging. */
const MAX_STEPS_PER_ATTEMPT = 200_000;
const MAX_ATTEMPTS = 20;

const ASSIGNMENT_CLEARED = { giftingTo: '', giftingToDebug: '', decryptionCode: '', iv: '' };

/**
 * Secret Santa draw, one group at a time: everyone in the group is put on one closed chain (A gives to B,
 * B to C, ... back to A), never giving to themselves, their own family, or last year's recipient.
 * Admins never see who gives to whom; only the checks below.
 */
@Injectable()
export class DrawService {
    constructor(
        @InjectModel(User)
        private readonly userRepository: typeof User,
        @InjectModel(Family)
        private readonly familyRepository: typeof Family,
        @InjectConnection()
        private readonly sequelize: Sequelize,
        private readonly encryptionService: EncryptionService,
        private readonly auditService: AuditService,
        private readonly logger: Logger,
    ) { }

    private async loadUsers(groupId: number): Promise<User[]> {
        return this.userRepository.findAll({ where: { groupId }, order: [['id', 'ASC']] });
    }

    private forbiddenMap(nodes: Node[]): Map<number, Set<number>> {
        const map = new Map<number, Set<number>>();
        for (const node of nodes) {
            const forbidden = new Set<number>([node.id]);
            if (node.familyId) {
                nodes.filter(other => other.familyId === node.familyId).forEach(other => forbidden.add(other.id));
            }
            if (node.lastYearGiftingToId) {
                forbidden.add(node.lastYearGiftingToId);
            }
            map.set(node.id, forbidden);
        }
        return map;
    }

    /** Randomised backtracking search for one cycle through everyone. Null when none was found. */
    private findCycle(nodes: Node[]): Node[] | null {
        if (nodes.length < 2) {
            return null;
        }
        const forbidden = this.forbiddenMap(nodes);
        const allowed = (from: Node, to: Node) => !forbidden.get(from.id)!.has(to.id);

        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
            const order = shuffle(nodes.slice());
            const start = order[0];
            const path: Node[] = [start];
            const used = new Set<number>([start.id]);
            let steps = 0;

            const extend = (): boolean => {
                if (++steps > MAX_STEPS_PER_ATTEMPT) {
                    return false;
                }
                const current = path[path.length - 1];
                if (path.length === nodes.length) {
                    return allowed(current, start);
                }
                for (const next of shuffle(order.filter(node => !used.has(node.id) && allowed(current, node)))) {
                    path.push(next);
                    used.add(next.id);
                    if (extend()) {
                        return true;
                    }
                    path.pop();
                    used.delete(next.id);
                }
                return false;
            };
            if (extend()) {
                return path;
            }
        }
        return null;
    }

    /** What the constraints look like before drawing, and whether a valid draw exists. */
    public async constraints(groupId: number) {
        const users = await this.loadUsers(groupId);
        const families = await this.familyRepository.findAll({ where: { groupId } });
        const nodes = users.map(toNode);
        const forbidden = this.forbiddenMap(nodes);
        const byId = new Map(users.map(user => [user.id, user]));
        const warnings: string[] = [];

        const perParticipant = users.map(user => {
            const allowed = users.length - forbidden.get(user.id)!.size;
            return {
                id: user.id,
                name: user.name,
                familyName: families.find(family => family.id === user.familyId)?.name ?? null,
                lastYearName: user.lastYearGiftingToId ? byId.get(user.lastYearGiftingToId)?.name ?? null : null,
                allowed,
            };
        });

        if (users.length < 3) {
            warnings.push('At least 3 participants are needed for a draw.');
        }
        perParticipant.filter(p => p.allowed === 0).forEach(p => warnings.push(`${p.name} has nobody they are allowed to give to.`));
        for (const family of families) {
            const size = users.filter(user => user.familyId === family.id).length;
            if (size > users.length - size) {
                warnings.push(`Family "${family.name}" has ${size} of ${users.length} participants. A family can be at most half of the group.`);
            }
        }
        users.filter(user => user.lastYearGiftingToId && !byId.has(user.lastYearGiftingToId))
            .forEach(user => warnings.push(`${user.name}'s last-year recipient no longer exists.`));
        users.filter(user => user.encryptionStrategy !== EncryptionStrategy.CODE)
            .forEach(user => warnings.push(`${user.name} uses the "${user.encryptionStrategy}" strategy, which cannot be drawn.`));

        const feasible = users.length >= 3 && this.findCycle(nodes) !== null;
        return { feasible, warnings, perParticipant };
    }

    public async run(actor: AuditActor, groupId: number) {
        const users = await this.loadUsers(groupId);
        const unsupported = users.filter(user => user.encryptionStrategy !== EncryptionStrategy.CODE);
        if (unsupported.length) {
            throw new BadRequestException(`Cannot draw: ${unsupported.map(u => u.name).join(', ')} use an unsupported encryption strategy.`);
        }
        if (users.length < 3) {
            throw new BadRequestException('At least 3 participants are needed for a draw.');
        }
        const cycle = this.findCycle(users.map(toNode));
        if (!cycle) {
            throw new BadRequestException('No valid draw exists with the current families and last-year rules.');
        }
        const byId = new Map(users.map(user => [user.id, user]));
        await this.sequelize.transaction(async transaction => {
            for (let i = 0; i < cycle.length; i++) {
                const santa = byId.get(cycle[i].id)!;
                const recipient = cycle[(i + 1) % cycle.length];
                const assignment = await this.encryptionService.encryptGiftingTo(santa, recipient.name);
                // Plaintext copy for local debugging only; needs an explicit opt-in (see .env.template).
                if (process.env.NODE_ENV === 'development' && process.env.STORE_DEBUG_ASSIGNMENTS === 'true') {
                    assignment.giftingToDebug = recipient.name;
                }
                await this.userRepository.update(assignment, { where: { id: santa.id }, transaction });
            }
        });
        this.logger.log(`Draw completed for ${cycle.length} participants by ${actor.name}`);
        await this.auditService.log(actor, {
            groupId,
            action: 'draw.run',
            summary: `Ran the draw for ${cycle.length} participants`,
            details: { participants: cycle.length },
        });
        return this.status(groupId);
    }

    public async clear(actor: AuditActor, groupId: number) {
        await this.userRepository.update(ASSIGNMENT_CLEARED, { where: { groupId } });
        await this.auditService.log(actor, { groupId, action: 'draw.clear', summary: 'Cleared all assignments' });
        return this.status(groupId);
    }

    /**
     * Ends the season: each participant's current recipient becomes their "last year" recipient,
     * so next year's draw avoids repeats, and the current assignments are cleared.
     */
    public async rollover(actor: AuditActor, groupId: number) {
        const users = await this.loadUsers(groupId);
        const byName = new Map(users.map(user => [user.name, user]));
        let recorded = 0;
        const skipped: string[] = [];
        await this.sequelize.transaction(async transaction => {
            for (const user of users) {
                const recipient = this.tryDecrypt(user);
                const recipientUser = recipient ? byName.get(recipient) : undefined;
                if (recipientUser) {
                    await this.userRepository.update({ lastYearGiftingToId: recipientUser.id }, { where: { id: user.id }, transaction });
                    recorded++;
                } else {
                    skipped.push(user.name);
                }
            }
            await this.userRepository.update(ASSIGNMENT_CLEARED, { where: { groupId }, transaction });
        });
        await this.auditService.log(actor, {
            groupId,
            action: 'draw.rollover',
            summary: `Started a new season: saved ${recorded} last-year recipients and cleared the draw`,
            details: { recorded, skipped },
        });
        return { recorded, skipped, status: await this.status(groupId) };
    }

    private tryDecrypt(user: User): string | null {
        if (!user.giftingTo || user.encryptionStrategy !== EncryptionStrategy.CODE) {
            return null;
        }
        try {
            return this.encryptionService.decryptGiftingTo(user);
        } catch {
            return null;
        }
    }

    /** Validates the stored draw without revealing any pairs. */
    public async status(groupId: number) {
        const users = await this.loadUsers(groupId);
        const byName = new Map(users.map(user => [user.name, user]));
        const assigned = users.filter(user => !!user.giftingTo);
        const lastRun = await this.auditService.lastOccurrence(groupId, 'draw.run');
        const checks: DrawCheck[] = [];
        const drawn = assigned.length > 0;

        const add = (key: string, label: string, failures: number, detail: (n: number) => string, warnOnly = false) => {
            checks.push({
                key, label,
                status: !drawn ? 'na' : failures === 0 ? 'pass' : warnOnly ? 'warn' : 'fail',
                detail: drawn && failures > 0 ? detail(failures) : undefined,
            });
        };

        const missing = users.length - assigned.length;
        add('assigned', 'Everyone has someone to give to', missing, n => `${n} without a recipient`);

        const recipients = new Map<number, User>();
        let unreadable = 0;
        let unknownRecipient = 0;
        for (const user of assigned) {
            const name = this.tryDecrypt(user);
            if (name === null) {
                unreadable++;
                continue;
            }
            const recipient = byName.get(name);
            if (!recipient) {
                unknownRecipient++;
                continue;
            }
            recipients.set(user.id, recipient);
        }
        add('readable', 'Every assignment can be opened', unreadable, n => `${n} cannot be decrypted`);
        add('recipients_exist', 'Every recipient is a current participant', unknownRecipient, n => `${n} point to a renamed or deleted participant`);

        const counts = new Map<number, number>();
        recipients.forEach(recipient => counts.set(recipient.id, (counts.get(recipient.id) ?? 0) + 1));
        const duplicates = [...counts.values()].filter(count => count > 1).length;
        const nobodyGivesTo = users.filter(user => !counts.has(user.id)).length;
        add('unique', 'Everyone receives exactly one gift', duplicates + (missing === 0 ? nobodyGivesTo : 0),
            () => `${nobodyGivesTo} would get nothing, ${duplicates} would get more than one`);

        let self = 0, family = 0, repeat = 0;
        recipients.forEach((recipient, santaId) => {
            const santa = users.find(user => user.id === santaId)!;
            if (recipient.id === santa.id) self++;
            if (santa.familyId && recipient.familyId === santa.familyId && recipient.id !== santa.id) family++;
            if (santa.lastYearGiftingToId && santa.lastYearGiftingToId === recipient.id) repeat++;
        });
        add('no_self', 'Nobody gives to themselves', self, n => `${n} would give to themselves`);
        add('no_family', 'Nobody gives to their own family', family, n => `${n} would give within their family`);
        add('no_repeat', "Nobody gets last year's recipient again", repeat, n => `${n} would repeat last year`);

        // Follow the chain from one person: a proper draw visits everybody before returning.
        let chainLength = 0;
        if (recipients.size === users.length && users.length > 0) {
            const seen = new Set<number>();
            let current: number | undefined = users[0].id;
            while (current !== undefined && !seen.has(current)) {
                seen.add(current);
                current = recipients.get(current)?.id;
            }
            chainLength = seen.size;
        }
        add('single_chain', 'Gifts form one chain through everyone', chainLength === users.length ? 0 : 1,
            () => 'The draw splits into separate groups', true);

        const hashData = users.map(x => x.id + x.name + x.giftingTo + x.encryptionStrategy + x.email + x.familyId).join();
        const dbHash = crypto.createHash('shake256', { outputLength: 4 }).update(hashData).digest('hex');

        const failing = checks.filter(check => check.status === 'fail').length;
        return {
            participants: users.length,
            assigned: assigned.length,
            state: !drawn ? 'not_drawn' : failing > 0 ? 'invalid' : 'valid',
            lastRun: lastRun ? { at: lastRun.createdAt, by: lastRun.actorName } : null,
            dbHash,
            checks,
        };
    }

    /**
     * Who a latecomer (someone without a recipient after the draw) can be added after. Adding them after Santa X
     * splits one link of the chain: X gives to the latecomer, and the latecomer takes over X's old recipient Y.
     * X qualifies when both new links follow the rules (family, last year). Y is never returned.
     */
    public async insertionCandidates(groupId: number, latecomerId: number): Promise<User[]> {
        const users = await this.loadUsers(groupId);
        return this.insertionPoints(users, this.requireLatecomer(users, latecomerId)).map(point => point.santa);
    }

    /**
     * Adds a latecomer to the existing draw after the given Santa (see insertionCandidates), without touching
     * anyone else. The Santa keeps their code and link, only their recipient changes; the latecomer gets a new
     * code. The audit entry names the Santa only when the admin chose them (`revealSanta`).
     */
    public async insert(actor: AuditActor, groupId: number, latecomerId: number, santaId: number, revealSanta: boolean) {
        const { latecomer, santa } = await this.sequelize.transaction(async transaction => {
            const users = await this.userRepository.findAll({ where: { groupId }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE });
            const latecomer = this.requireLatecomer(users, latecomerId);
            const point = this.insertionPoints(users, latecomer).find(candidate => candidate.santa.id === santaId);
            if (!point) {
                throw new BadRequestException('That person cannot give to them: check families, last year\'s recipients and the draw.');
            }
            const debug = process.env.NODE_ENV === 'development' && process.env.STORE_DEBUG_ASSIGNMENTS === 'true';
            const own = await this.encryptionService.encryptGiftingTo(latecomer, point.recipient.name);
            const santaAssignment = this.encryptionService.reencryptGiftingTo(point.santa, latecomer.name);
            if (debug) {
                own.giftingToDebug = point.recipient.name;
                santaAssignment.giftingToDebug = latecomer.name;
            }
            await this.userRepository.update(own, { where: { id: latecomer.id }, transaction });
            await this.userRepository.update(santaAssignment, { where: { id: point.santa.id }, transaction });
            return { latecomer, santa: point.santa };
        });
        await this.auditService.log(actor, {
            groupId,
            action: 'draw.insert',
            entityType: 'participant',
            entityId: latecomer.id,
            summary: revealSanta
                ? `Added ${latecomer.name} to the draw: ${secret(santa.name)} now gives to them`
                : `Added ${latecomer.name} to the draw`,
            details: revealSanta ? { santaId: santa.id } : undefined,
        });
        return santa;
    }

    private requireLatecomer(users: User[], latecomerId: number): User {
        const latecomer = users.find(user => user.id === latecomerId);
        if (!latecomer) {
            throw new NotFoundException('Participant not found');
        }
        if (latecomer.giftingTo) {
            throw new BadRequestException(`${latecomer.name} is already in the draw`);
        }
        if (latecomer.encryptionStrategy !== EncryptionStrategy.CODE) {
            throw new BadRequestException(`${latecomer.name} uses an encryption strategy that cannot be drawn`);
        }
        if (!users.some(user => user.giftingTo)) {
            throw new BadRequestException('The draw has not been run yet: run it to include everyone.');
        }
        return latecomer;
    }

    /** Every link Santa -> recipient the latecomer can be put into, following the draw's rules both ways. */
    private insertionPoints(users: User[], latecomer: User): { santa: User; recipient: User }[] {
        const byName = new Map(users.map(user => [user.name, user]));
        const forbidden = this.forbiddenMap(users.map(toNode));
        const points: { santa: User; recipient: User }[] = [];
        for (const santa of users) {
            if (santa.id === latecomer.id) continue;
            const name = this.tryDecrypt(santa);
            const recipient = name !== null ? byName.get(name) : undefined;
            if (!recipient || recipient.id === latecomer.id) continue;
            if (forbidden.get(santa.id)!.has(latecomer.id) || forbidden.get(latecomer.id)!.has(recipient.id)) continue;
            points.push({ santa, recipient });
        }
        return points;
    }

    /**
     * Everyone `santaId` could be set to give to. `note` says which rule a choice would break (informational:
     * a change by hand may break them); their current recipient is listed like anyone else so the list does not
     * give it away. Works on a broken draw too, so people can be moved around by hand.
     */
    public async reassignOptions(groupId: number, santaId: number) {
        const users = await this.loadUsers(groupId);
        const santa = this.requireAssignable(users, santaId);
        const forbidden = this.forbiddenMap(users.map(toNode)).get(santa.id)!;
        return users.filter(user => user.id !== santa.id).map(user => {
            let note: string | null = null;
            if (santa.familyId && user.familyId === santa.familyId) note = 'same family';
            else if (forbidden.has(user.id)) note = "last year's recipient";
            else if (!user.giftingTo) note = 'not in the draw';
            return { id: user.id, name: user.name, note };
        }).sort((a, b) => a.name.localeCompare(b.name));
    }

    /**
     * Every way to make `santaId` give to `recipientId`, for the admin to choose from before anything changes.
     * X = santa, Y = new recipient, A = X's old recipient, S = Y's old Santa, B = Y's old recipient:
     * - move Y next to X: X -> Y -> A, and S -> B. Keeps one chain; S and Y get new recipients.
     * - swap: X -> Y, and S -> A. Only S gets a new recipient, but the chain splits in two.
     * - only: X -> Y and nobody else changes, whatever the rules say (the draw is broken until fixed by hand).
     * Move and swap are offered only on a clean draw and when every new link follows the family and last-year
     * rules, cheapest first: the one changing the fewest people in `opened` (who already saw their mission),
     * preferring the one that keeps the chain. "Only" is always offered, last.
     */
    public async reassignProposal(groupId: number, santaId: number, recipientId: number, opened: Set<number>, transaction?: Transaction) {
        const users = await this.lockUsers(groupId, transaction);
        const santa = this.requireAssignable(users, santaId);
        const recipient = users.find(user => user.id === recipientId);
        if (!recipient || recipient.id === santa.id) {
            throw new BadRequestException('Choose someone else in the group');
        }
        const links = this.readLinks(users);
        if (links.get(santa.id)?.id === recipient.id) {
            throw new BadRequestException(`${santa.name} already gives to ${recipient.name}`);
        }
        const forbidden = this.forbiddenMap(users.map(toNode));
        const breaks = this.ruleBroken(santa, recipient);

        let notice: string | null = null;
        const ruled: DrawPlan[] = [];
        if (!santa.giftingTo) {
            notice = `${santa.name} is not in the draw yet, so only a change by hand is offered. "Add to draw" fits them in without breaking the rules.`;
        } else if (!this.isClean(links)) {
            notice = 'The draw has problems right now (see the Draw page), so only a change by hand is offered.';
        } else if (!links.has(recipient.id)) {
            notice = `${recipient.name} is not in the draw yet, so only a change by hand is offered.`;
        } else if (breaks) {
            notice = `${santa.name} giving to ${recipient.name} breaks the rules (${breaks}), so only a change by hand is offered.`;
        } else {
            const oldRecipient = links.get(santa.id)!;
            const recipientsSanta = users.find(user => links.get(user.id)?.id === recipient.id)!;
            const recipientsRecipient = links.get(recipient.id)!;
            const candidates: [DrawPlan['kind'], Map<User, User>][] = [
                ['move', new Map([[santa, recipient], [recipient, oldRecipient], [recipientsSanta, recipientsRecipient]])],
                ['swap', new Map([[santa, recipient], [recipientsSanta, oldRecipient]])],
            ];
            const known = new Set([santa.id]);
            for (const [kind, changes] of candidates) {
                if ([...changes].every(([giver, to]) => !forbidden.get(giver.id)!.has(to.id))) {
                    ruled.push({ key: kind, kind, changes, ...this.evaluate(users, links, changes, { known, knownRecipients: new Set([recipient.id]) }) });
                }
            }
            const cost = (plan: DrawPlan) => [...plan.changes.keys()].filter(user => user.id !== santa.id && opened.has(user.id)).length;
            ruled.sort((a, b) => cost(a) - cost(b));
            if (!ruled.length) {
                notice = `${recipient.name} does not fit without breaking the family or last-year rules for someone else, so only a change by hand is offered.`;
            }
        }
        const only = new Map([[santa, recipient]]);
        const plans = [...ruled, { key: 'only', kind: 'only' as const, changes: only, ...this.evaluate(users, links, only, { known: new Set([santa.id]), knownRecipients: new Set([recipient.id]) }) }];
        return { santa, recipient, fingerprint: fingerprint(users), notice, links, plans };
    }

    /**
     * Applies the plan the admin approved (see reassignProposal). Refuses when the draw changed since they looked
     * (`fingerprint`), so nobody is changed without being shown first. Personal links stay; someone who had no
     * assignment yet gets a new link.
     */
    public async reassign(actor: AuditActor, groupId: number, santaId: number, recipientId: number, planKey: string | null, expected: string | null, opened: Set<number>) {
        const { santa, recipient, plan } = await this.sequelize.transaction(async transaction => {
            const proposal = await this.reassignProposal(groupId, santaId, recipientId, opened, transaction);
            const plan = this.approvedPlan(proposal, planKey, expected);
            await this.applyChanges(plan.changes, transaction);
            return { santa: proposal.santa, recipient: proposal.recipient, plan };
        });
        const changed = [...plan.changes.keys()].filter(user => user.id !== santa.id);
        await this.auditService.log(actor, {
            groupId,
            action: 'draw.reassign',
            entityType: 'participant',
            entityId: santa.id,
            summary: `Set ${santa.name} to give to ${secret(recipient.name)} (${plan.kind === 'only'
                ? 'by hand, nobody else changed'
                : `${changed.length} other${changed.length === 1 ? '' : 's'} got a new recipient`})`,
            details: { recipientId: recipient.id, kind: plan.kind, changedIds: changed.map(user => user.id), problems: plan.problems.length },
        });
        return { santa, recipient, changed, plan };
    }

    /**
     * Every way to take a participant out of the draw before deleting them, for the admin to choose from:
     * - takeover: their Santa S takes over their recipient R. Only S changes and the chain stays whole.
     * - swap (when S may not give to R): S takes another Santa X's recipient Y and X gives to R. Two people change
     *   and the chain splits in two. Up to five, the ones whose X has not opened their mission first, in random
     *   order among equals so the order does not give pairs away.
     * - none: nobody else changes. Their Santa is left giving to a deleted person until fixed by hand.
     * A takeover that breaks the rules is still offered, after the ones that follow them. `involved` is false
     * when nobody gives to them and they give to nobody: then deleting changes nothing in the draw.
     */
    public async withdrawProposal(groupId: number, leaverId: number, opened: Set<number>, transaction?: Transaction) {
        const users = await this.lockUsers(groupId, transaction);
        const leaver = users.find(user => user.id === leaverId);
        if (!leaver) {
            throw new NotFoundException('Participant not found');
        }
        const links = this.readLinks(users);
        const santas = users.filter(user => user.id !== leaver.id && links.get(user.id)?.id === leaver.id);
        const recipient = links.get(leaver.id) ?? null;
        const involved = !!leaver.giftingTo || santas.length > 0;
        const evaluate = (changes: Map<User, User>) => this.evaluate(users, links, changes, { removedId: leaver.id });
        const none: DrawPlan = { key: 'none', kind: 'none', changes: new Map(), ...evaluate(new Map()) };
        const result = { leaver, involved, fingerprint: fingerprint(users), links, notice: null as string | null, plans: [none] };
        if (!involved) {
            return result;
        }

        const santa = santas.length === 1 ? santas[0] : null;
        if (!santa || !recipient || recipient.id === leaver.id) {
            result.notice = 'The draw has problems around them (see the Draw page), so their place cannot be handed on automatically.';
            return result;
        }
        const plans: DrawPlan[] = [];
        if (recipient.id !== santa.id) {
            const changes = new Map([[santa, recipient]]);
            plans.push({ key: 'takeover', kind: 'takeover', changes, ...evaluate(changes) });
        }
        if (!plans.length || plans[0].problems.length) {
            if (!this.isClean(links)) {
                result.notice = 'The draw has problems right now (see the Draw page), so no swap with another Santa is offered.';
            } else {
                const forbidden = this.forbiddenMap(users.map(toNode));
                const cost = (changes: Map<User, User>) => [...changes.keys()].filter(user => opened.has(user.id)).length;
                const swaps = shuffle(users.filter(other => other.id !== leaver.id && other.id !== santa.id && links.has(other.id)))
                    .map(other => new Map<User, User>([[santa, links.get(other.id)!], [other, recipient]]))
                    .filter(changes => [...changes].every(([giver, to]) => !forbidden.get(giver.id)!.has(to.id)))
                    .sort((a, b) => cost(a) - cost(b))
                    .slice(0, 5);
                swaps.forEach(changes => plans.push({ key: `swap:${[...changes.keys()][1].id}`, kind: 'swap', changes, ...evaluate(changes) }));
                if (!swaps.length) {
                    result.notice = `${leaver.name}'s Santa cannot take over anyone's recipient under the family and last-year rules.`;
                }
            }
        }
        result.plans = [...plans.filter(plan => !plan.problems.length), ...plans.filter(plan => plan.problems.length), none];
        return result;
    }

    /**
     * Takes a participant out of the draw with the plan the admin approved (see withdrawProposal), as part of
     * deleting them, inside the caller's transaction. Refuses when the draw changed since they looked. Returns
     * null when they were not involved in the draw. Their own assignment is cleared; personal links stay.
     */
    public async withdraw(groupId: number, leaverId: number, planKey: string | null, expected: string | null, opened: Set<number>, transaction: Transaction)
        : Promise<{ plan: DrawPlan } | null> {
        const proposal = await this.withdrawProposal(groupId, leaverId, opened, transaction);
        if (!proposal.involved) {
            return null;
        }
        const plan = this.approvedPlan(proposal, planKey, expected);
        await this.applyChanges(plan.changes, transaction);
        await this.userRepository.update(ASSIGNMENT_CLEARED, { where: { id: leaverId }, transaction });
        return { plan };
    }

    private async lockUsers(groupId: number, transaction?: Transaction): Promise<User[]> {
        return transaction
            ? this.userRepository.findAll({ where: { groupId }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE })
            : this.loadUsers(groupId);
    }

    private approvedPlan(proposal: { fingerprint: string; plans: DrawPlan[] }, planKey: string | null, expected: string | null): DrawPlan {
        if (!planKey || !expected) {
            throw new BadRequestException('Review the changes to the draw and approve one first.');
        }
        if (expected !== proposal.fingerprint) {
            throw new ConflictException('The draw changed since you reviewed it. Review the changes again.');
        }
        const plan = proposal.plans.find(candidate => candidate.key === planKey);
        if (!plan) {
            throw new ConflictException('That option is no longer possible. Review the changes again.');
        }
        return plan;
    }

    private async applyChanges(changes: Map<User, User>, transaction: Transaction) {
        const debug = process.env.NODE_ENV === 'development' && process.env.STORE_DEBUG_ASSIGNMENTS === 'true';
        for (const [giver, to] of changes) {
            // Keep their code (and personal link) when they have one; someone new to the draw gets a fresh one.
            const assignment = giver.decryptionCode
                ? this.encryptionService.reencryptGiftingTo(giver, to.name)
                : await this.encryptionService.encryptGiftingTo(giver, to.name);
            if (debug) {
                assignment.giftingToDebug = to.name;
            }
            await this.userRepository.update(assignment, { where: { id: giver.id }, transaction });
        }
    }

    /** Which family or last-year rule `giver` giving to `to` breaks, or null. */
    private ruleBroken(giver: User, to: User): string | null {
        if (giver.id === to.id) return 'themselves';
        if (giver.familyId && giver.familyId === to.familyId) return 'same family';
        if (giver.lastYearGiftingToId === to.id) return "last year's recipient";
        return null;
    }

    /**
     * What a plan would break that is not broken already, and whether the draw would still be one chain.
     * Each problem has a wording that names people and one that gives no pair away; `known` givers and
     * `knownRecipients` are ones the admin chose, so naming them reveals nothing.
     */
    private evaluate(users: User[], links: Map<number, User | null>, changes: Map<User, User>,
        { removedId, known = new Set(), knownRecipients = new Set() }: { removedId?: number; known?: Set<number>; knownRecipients?: Set<number> })
        : Pick<DrawPlan, 'problems' | 'keepsOneChain'> {
        const after = new Map(links);
        changes.forEach((to, giver) => after.set(giver.id, to));
        if (removedId !== undefined) after.delete(removedId);
        const problems: PlanProblem[] = [];

        for (const [giver, to] of changes) {
            const broken = this.ruleBroken(giver, to);
            if (!broken) continue;
            const text = broken === 'themselves' ? `${giver.name} would give to themselves`
                : broken === 'same family' ? `${giver.name} would give to ${to.name}, in their own family`
                    : `${giver.name} would give to ${to.name} again, like last year`;
            const hidden = broken === 'themselves' ? 'A Santa would give to themselves'
                : broken === 'same family' ? 'A Santa would give within their own family' : 'A Santa would get last year\'s recipient again';
            problems.push({ text, hidden: known.has(giver.id) ? text : hidden });
        }

        const received = (map: Map<number, User | null>) => {
            const counts = new Map<number, number>();
            map.forEach(to => to && counts.set(to.id, (counts.get(to.id) ?? 0) + 1));
            return counts;
        };
        const before = received(links);
        const now = received(after);
        for (const user of users.filter(u => u.id !== removedId)) {
            const was = before.get(user.id) ?? 0;
            const will = now.get(user.id) ?? 0;
            const shown = knownRecipients.has(user.id);
            if (will >= 2 && will > was) {
                const text = `${user.name} would get ${will} gifts`;
                problems.push({ text, hidden: shown ? text : 'Someone would get more than one gift' });
            } else if (will === 0 && was > 0) {
                const text = `${user.name} would get no gift`;
                problems.push({ text, hidden: shown ? text : 'Someone would get no gift' });
            }
        }
        if (removedId !== undefined) {
            const removed = users.find(user => user.id === removedId)!;
            after.forEach((to, giverId) => {
                if (to?.id !== removedId) return;
                const giver = users.find(user => user.id === giverId)!;
                problems.push({
                    text: `${giver.name} would still give to ${removed.name}, who is deleted`,
                    hidden: `${removed.name}'s Santa would be left giving to a deleted person`,
                });
            });
        }

        // One chain: following the links from anyone in the draw visits everyone in it before coming back.
        let keepsOneChain = false;
        const givers = [...after.keys()];
        if (givers.length && [...after.values()].every(to => to && after.has(to.id)) && new Set([...after.values()].map(to => to!.id)).size === givers.length) {
            const seen = new Set<number>();
            let current: number = givers[0];
            while (!seen.has(current)) {
                seen.add(current);
                current = after.get(current)!.id;
            }
            keepsOneChain = seen.size === givers.length;
        }
        return { problems, keepsOneChain };
    }

    /** Who gives to whom right now; null for an assignment that cannot be read or names nobody in the group. */
    private readLinks(users: User[]): Map<number, User | null> {
        const byName = new Map(users.map(user => [user.name, user]));
        const links = new Map<number, User | null>();
        for (const user of users.filter(u => u.giftingTo)) {
            const name = this.tryDecrypt(user);
            links.set(user.id, (name !== null ? byName.get(name) : undefined) ?? null);
        }
        return links;
    }

    /** True when the draw is a clean one-to-one assignment among the people in it (latecomers aside). */
    private isClean(links: Map<number, User | null>): boolean {
        const recipients = [...links.values()];
        return recipients.every(recipient => recipient && recipient.giftingTo)
            && new Set(recipients.map(recipient => recipient!.id)).size === recipients.length;
    }

    /** Someone whose recipient can be set on the server. They need not be in the draw yet. */
    private requireAssignable(users: User[], santaId: number): User {
        const santa = users.find(user => user.id === santaId);
        if (!santa) {
            throw new NotFoundException('Participant not found');
        }
        if (santa.encryptionStrategy !== EncryptionStrategy.CODE) {
            throw new BadRequestException(`${santa.name} uses an encryption strategy that cannot be changed on the server`);
        }
        return santa;
    }

    /** Time of the group's latest draw: activity before it belongs to a previous season. */
    public async currentSeasonStart(groupId: number): Promise<Date | null> {
        return (await this.auditService.lastOccurrence(groupId, 'draw.run'))?.createdAt ?? null;
    }

    /** Personal links participants open to see their mission. They change with every draw. */
    public async links(groupId: number) {
        const host = (process.env.HOST ?? '').replace(/\/+$/, '');
        const users = await this.userRepository.findAll({ where: { groupId }, order: [['name', 'ASC']] });
        return users.map(user => ({
            id: user.id,
            name: user.name,
            email: user.email,
            url: user.decryptionCode ? `${host}/?code=${encodeURIComponent(user.decryptionCode)}` : null,
        }));
    }
}

function toNode(user: User): Node {
    return {
        id: user.id,
        name: user.name,
        familyId: user.familyId ?? null,
        lastYearGiftingToId: user.lastYearGiftingToId ?? null,
    };
}

/** Changes whenever anyone's recipient, name, family or last-year recipient changes. */
function fingerprint(users: User[]): string {
    const data = users.slice().sort((a, b) => a.id - b.id)
        .map(user => [user.id, user.name, user.giftingTo ?? '', user.familyId ?? '', user.lastYearGiftingToId ?? ''].join('\u0001')).join('\u0002');
    return crypto.createHash('sha256').update(data).digest('hex').slice(0, 16);
}

function shuffle<T>(array: T[]): T[] {
    for (let i = array.length - 1; i > 0; i--) {
        const j = crypto.randomInt(i + 1);
        [array[i], array[j]] = [array[j], array[i]];
    }
    return array;
}
