import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/sequelize';
import { Sequelize } from 'sequelize-typescript';
import { randomInt } from 'crypto';
import { User } from 'src/user/entities/user.entity';
import { Family } from 'src/family/entities/family.entity';
import { Dossier } from 'src/dossier/entities/dossier.entity';
import { DossierService } from 'src/dossier/dossier.service';
import { SantaAudioService } from 'src/santa-audio/santa-audio.service';
import { AgencyFactsService } from 'src/dossier/agency-facts.service';
import { AnalyticsService } from 'src/analytics/analytics.service';
import { AuditActor, AuditService } from 'src/audit/audit.service';
import { EncryptionService, EncryptionStrategy } from 'src/encryption/encryption.service';
import { UserService } from 'src/user/user.service';
import { DrawPlan, DrawService } from './draw.service';
import { readBoolean, readOptionalId, readString } from './api/input';
import { MAX_AGENT_NAME_LENGTH } from 'src/user/agent-names';

const EDITABLE_FIELDS = ['name', 'email', 'agentName', 'familyId', 'lastYearGiftingToId', 'isAdmin', 'encryptionStrategy', 'interestingFacts'] as const;
type EditableField = typeof EDITABLE_FIELDS[number];
type ParticipantInput = Partial<Record<EditableField, any>>;

const FIELD_LABELS: Record<EditableField, string> = {
    name: 'name',
    email: 'email',
    agentName: 'codename',
    familyId: 'family',
    lastYearGiftingToId: 'last-year recipient',
    isAdmin: 'admin access',
    encryptionStrategy: 'strategy',
    interestingFacts: 'facts',
};

@Injectable()
export class ParticipantsService {
    constructor(
        @InjectModel(User)
        private readonly userRepository: typeof User,
        @InjectModel(Family)
        private readonly familyRepository: typeof Family,
        @InjectConnection()
        private readonly sequelize: Sequelize,
        private readonly userService: UserService,
        private readonly dossierService: DossierService,
        private readonly analyticsService: AnalyticsService,
        private readonly auditService: AuditService,
        private readonly encryptionService: EncryptionService,
        private readonly drawService: DrawService,
        private readonly santaAudioService: SantaAudioService,
        private readonly agencyFactsService: AgencyFactsService,
    ) { }

    public async list(groupId: number) {
        const users = await this.userRepository.findAll({ where: { groupId }, order: [['name', 'ASC']] });
        const [families, dossiers, activity, clipCounts, agentNames] = await Promise.all([
            this.familyRepository.findAll({ where: { groupId } }),
            this.dossierService.getSummaries(users.map(user => user.id)),
            this.drawService.currentSeasonStart(groupId).then(since => this.analyticsService.participantActivity(groupId, since)),
            this.santaAudioService.nameClipCounts(groupId),
            this.userService.agentNames(groupId),
        ]);
        const names = new Map(users.map(user => [user.id, user.name]));
        const familyNames = new Map(families.map(family => [family.id, family.name]));
        return users.map(user => {
            const dossier = dossiers.get(user.id);
            return {
                id: user.id,
                name: user.name,
                email: user.email,
                agentName: agentNames.get(user.id) ?? '',
                isAdmin: !!user.isAdmin,
                encryptionStrategy: user.encryptionStrategy,
                familyId: user.familyId ?? null,
                familyName: user.familyId ? familyNames.get(user.familyId) ?? null : null,
                lastYearGiftingToId: user.lastYearGiftingToId ?? null,
                lastYearGiftingToName: user.lastYearGiftingToId ? names.get(user.lastYearGiftingToId) ?? null : null,
                factsCount: countFacts(user.interestingFacts),
                hasAssignment: !!user.giftingTo,
                dossier: {
                    codename: agentNames.get(user.id) ?? '',
                    hasBrief: !!dossier?.missionBrief,
                    hasPhoto: !!dossier?.hasPhoto,
                    hasAudio: !!dossier?.hasAudio,
                },
                nameClips: clipCounts.get(user.id) ?? 0,
                activity: activity.get(user.id) ?? null,
                createdAt: user.createdAt,
                updatedAt: user.updatedAt,
            };
        });
    }

    public async detail(groupId: number, id: number) {
        const user = await this.require(groupId, id);
        const since = await this.drawService.currentSeasonStart(groupId);
        const [family, lastYear, dossier, activity, events, audit] = await Promise.all([
            user.familyId ? this.familyRepository.findOne({ where: { id: user.familyId, groupId } }) : null,
            user.lastYearGiftingToId ? this.userRepository.findOne({ where: { id: user.lastYearGiftingToId, groupId } }) : null,
            this.dossierService.getSummary(id),
            this.analyticsService.participantActivity(groupId, since),
            this.analyticsService.recentEvents({ groupId, limit: 25, offset: 0, userId: id }),
            this.auditService.list({ groupId, limit: 25, offset: 0, entityType: 'participant', entityId: id }),
        ]);
        return {
            id: user.id,
            name: user.name,
            email: user.email,
            agentName: await this.userService.agentName(user),
            isAdmin: !!user.isAdmin,
            encryptionStrategy: user.encryptionStrategy,
            familyId: user.familyId ?? null,
            familyName: family?.name ?? null,
            lastYearGiftingToId: user.lastYearGiftingToId ?? null,
            lastYearGiftingToName: lastYear?.name ?? null,
            interestingFacts: user.interestingFacts ?? '',
            hasAssignment: !!user.giftingTo,
            hasLink: !!user.decryptionCode,
            dossier,
            nameClips: await this.santaAudioService.nameClipUrls(user),
            agencyFacts: await this.agencyFactsService.forRecipient(user),
            activity: activity.get(id) ?? null,
            events: events.items,
            audit: audit.items,
            createdAt: user.createdAt,
            updatedAt: user.updatedAt,
        };
    }

    public async create(actor: AuditActor, groupId: number, body: any) {
        const input = await this.parse(groupId, body, null);
        if (!input.name) {
            throw new BadRequestException('name is required');
        }
        const user = await this.userRepository.create({
            ...input,
            groupId,
            encryptionStrategy: input.encryptionStrategy ?? EncryptionStrategy.CODE,
            isAdmin: input.isAdmin ?? false,
        });
        await this.auditService.log(actor, {
            groupId,
            action: 'participant.create',
            entityType: 'participant',
            entityId: user.id,
            summary: `Added ${user.name}`,
        });
        const warnings = (await this.drawService.status(groupId)).state !== 'not_drawn'
            ? ['The draw has already been run. Add this person to it on their page, or run the draw again.']
            : [];
        return { participant: await this.detail(groupId, user.id), warnings };
    }

    public async update(actor: AuditActor, groupId: number, id: number, body: any) {
        const user = await this.require(groupId, id);
        const input = await this.parse(groupId, body, user);
        if (input.isAdmin === false && user.id === actor.id) {
            throw new BadRequestException('You cannot remove your own admin access.');
        }
        const changes: Partial<Record<EditableField, { from: unknown; to: unknown }>> = {};
        for (const key of EDITABLE_FIELDS) {
            if (input[key] !== undefined && (input[key] ?? null) !== ((user as any)[key] ?? null)) {
                changes[key] = { from: (user as any)[key] ?? null, to: input[key] };
            }
        }
        if (Object.keys(changes).length === 0) {
            return { participant: await this.detail(groupId, id), warnings: [] };
        }
        const warnings: string[] = [];
        await this.sequelize.transaction(async transaction => {
            if (changes.name) {
                // Assignments store the recipient's name, so the Santa's assignment follows the rename.
                const santas = await this.userRepository.findAll({ where: { groupId }, transaction });
                for (const santa of santas) {
                    if (!santa.giftingTo || santa.encryptionStrategy !== EncryptionStrategy.CODE) continue;
                    let recipient: string | null = null;
                    try {
                        recipient = this.encryptionService.decryptGiftingTo(santa);
                    } catch { /* unreadable assignment, the draw check reports it */ }
                    if (recipient === user.name) {
                        const assignment = this.encryptionService.reencryptGiftingTo(santa, input.name!);
                        if (process.env.NODE_ENV === 'development' && process.env.STORE_DEBUG_ASSIGNMENTS === 'true') {
                            assignment.giftingToDebug = input.name!;
                        }
                        await this.userRepository.update(assignment, { where: { id: santa.id }, transaction });
                    }
                }
                if (((await this.santaAudioService.nameClipCounts(groupId)).get(user.id) ?? 0) > 0) {
                    warnings.push('Santa\'s name clips now say the old name. Regenerate them on the Santa audio page.');
                }
            }
            const values: Record<string, unknown> = {};
            for (const key of Object.keys(changes)) {
                values[key] = input[key as EditableField];
            }
            await this.userRepository.update(values, { where: { id, groupId }, transaction });
        });
        const changedLabels = Object.keys(changes).map(key => FIELD_LABELS[key as EditableField]);
        await this.auditService.log(actor, {
            groupId,
            action: 'participant.update',
            entityType: 'participant',
            entityId: id,
            summary: `Updated ${input.name ?? user.name}: ${changedLabels.join(', ')}`,
            details: { changes: redactFacts(changes) },
        });
        return { participant: await this.detail(groupId, id), warnings };
    }

    /**
     * What deleting them would do to the draw, for the admin to approve before anything changes
     * (see DrawService.withdrawProposal). With `reveal`, who gives to whom is shown, and the look is logged.
     */
    public async deletePreview(actor: AuditActor, groupId: number, id: number, body: any) {
        const user = await this.require(groupId, id);
        const reveal = readBoolean(body, 'reveal') ?? false;
        const { openedAt, opened } = await this.openedMissions(groupId);
        const proposal = await this.drawService.withdrawProposal(groupId, id, opened);
        if (reveal && proposal.involved) {
            await this.logChangesViewed(actor, groupId, id, `Looked at who would give to whom after deleting ${user.name}`);
        }
        return { involved: proposal.involved, ...describeProposal(proposal, openedAt, reveal) };
    }

    /**
     * Deletes them. When they are in the draw, `plan` and `fingerprint` from deletePreview say which change to
     * the draw the admin approved; without them nothing is deleted.
     */
    public async remove(actor: AuditActor, groupId: number, id: number, body: any) {
        const user = await this.require(groupId, id);
        if (user.id === actor.id) {
            throw new BadRequestException('You cannot delete yourself.');
        }
        const planKey = readString(body, 'plan', { max: 50 }) ?? null;
        const expected = readString(body, 'fingerprint', { max: 50 }) ?? null;
        const { openedAt, opened } = await this.openedMissions(groupId);

        const withdrawn = await this.sequelize.transaction(async transaction => {
            const result = await this.drawService.withdraw(groupId, id, planKey, expected, opened, transaction);
            await this.userRepository.update({ lastYearGiftingToId: null }, { where: { lastYearGiftingToId: id }, transaction });
            await Dossier.destroy({ where: { userId: id }, transaction });
            await this.userRepository.destroy({ where: { id, groupId }, transaction });
            return result;
        });
        const plan = withdrawn?.plan;
        const changed = plan ? [...plan.changes.keys()] : [];
        await this.auditService.log(actor, {
            groupId,
            action: 'participant.delete',
            entityType: 'participant',
            entityId: id,
            summary: !plan ? `Deleted ${user.name}`
                : plan.kind === 'none' ? `Deleted ${user.name} without changing anyone else in the draw`
                    : `Deleted ${user.name} and took them out of the draw (${changed.length} Santa${changed.length === 1 ? '' : 's'} got a new recipient)`,
            details: { email: user.email, ...(plan && { kind: plan.kind, changedIds: changed.map(santa => santa.id), problems: plan.problems.length }) },
        });
        return {
            draw: plan && {
                kind: plan.kind,
                affected: sortAffected(changed.map(santa => ({ id: santa.id, name: santa.name, openedAt: openedAt(santa.id) }))),
                keepsOneChain: plan.keepsOneChain,
                problems: plan.problems.length,
            },
        };
    }

    /**
     * Who this participant is gifting to. Never part of detail(): the caller reveals it on demand and logs it.
     * The recipient's id is null when the stored name no longer matches anyone in the group.
     */
    public async recipient(groupId: number, id: number): Promise<{ user: User; recipientName: string; recipientId: number | null }> {
        const user = await this.require(groupId, id);
        if (!user.giftingTo) {
            throw new BadRequestException('This person has no assignment until the draw has been run');
        }
        if (user.encryptionStrategy !== EncryptionStrategy.CODE) {
            throw new BadRequestException('This assignment is encrypted with the participant\'s own key and cannot be read on the server');
        }
        let recipientName: string;
        try {
            recipientName = this.encryptionService.decryptGiftingTo(user);
        } catch {
            throw new BadRequestException('The stored assignment cannot be read. Run the draw again.');
        }
        const recipient = await this.userRepository.findOne({ where: { groupId, name: recipientName } });
        return { user, recipientName, recipientId: recipient?.id ?? null };
    }

    /**
     * Who can give to a latecomer (see DrawService.insert), each with whether they already opened their mission:
     * their recipient changes, so someone who has not looked yet is the painless choice.
     */
    public async drawOptions(groupId: number, id: number) {
        const since = await this.drawService.currentSeasonStart(groupId);
        const [candidates, activity] = await Promise.all([
            this.drawService.insertionCandidates(groupId, id),
            this.analyticsService.participantActivity(groupId, since),
        ]);
        return {
            santas: candidates
                .map(santa => ({ id: santa.id, name: santa.name, openedAt: activity.get(santa.id)?.firstReveal ?? null }))
                .sort((a, b) => Number(!!a.openedAt) - Number(!!b.openedAt) || a.name.localeCompare(b.name)),
        };
    }

    /**
     * Adds a latecomer to the existing draw. With `santaId` that Santa gives to them; without it a random one who
     * has not opened their mission yet (or, failing that, anyone allowed) is picked and not shown to the admin.
     */
    public async addToDraw(actor: AuditActor, groupId: number, id: number, body: any) {
        const santaId = readOptionalId(body, 'santaId') ?? null;
        const { santas } = await this.drawOptions(groupId, id);
        if (!santas.length) {
            throw new BadRequestException('Nobody can give to them under the family and last-year rules. Run the draw again instead.');
        }
        const warnings: string[] = [];
        let chosen = santas.find(santa => santa.id === santaId);
        if (santaId !== null && !chosen) {
            throw new BadRequestException('That person cannot give to them: check families, last year\'s recipients and the draw.');
        }
        if (!chosen) {
            const unopened = santas.filter(santa => !santa.openedAt);
            const pool = unopened.length ? unopened : santas;
            chosen = pool[randomInt(pool.length)];
            if (!unopened.length) {
                warnings.push(`Everyone who could give to them has already opened their mission. ${chosen.name} now gives to them instead: let ${chosen.name} know their mission changed.`);
            }
        } else if (chosen.openedAt) {
            warnings.push(`${chosen.name} had already opened their mission. Let them know they now give to someone else.`);
        }
        await this.drawService.insert(actor, groupId, id, chosen.id, santaId !== null || !!warnings.length);
        return { participant: await this.detail(groupId, id), warnings };
    }

    /** Who this participant can be set to give to, with which rule each choice would break. */
    public async assignOptions(groupId: number, id: number) {
        const user = await this.require(groupId, id);
        return { inDraw: !!user.giftingTo, recipients: await this.drawService.reassignOptions(groupId, id) };
    }

    /**
     * Every way to make this participant give to `recipientId`, for the admin to approve before anything changes
     * (see DrawService.reassignProposal). With `reveal`, who gives to whom is shown, and the look is logged.
     */
    public async assignPreview(actor: AuditActor, groupId: number, id: number, body: any) {
        const recipientId = readOptionalId(body, 'recipientId');
        if (!recipientId) {
            throw new BadRequestException('Choose who they give to');
        }
        const reveal = readBoolean(body, 'reveal') ?? false;
        const { openedAt, opened } = await this.openedMissions(groupId);
        const proposal = await this.drawService.reassignProposal(groupId, id, recipientId, opened);
        if (reveal) {
            await this.logChangesViewed(actor, groupId, id, `Looked at who would give to whom if ${proposal.santa.name} gave to someone else`);
        }
        return {
            santa: { id: proposal.santa.id, name: proposal.santa.name, openedAt: openedAt(proposal.santa.id), inDraw: !!proposal.santa.giftingTo },
            recipient: { id: proposal.recipient.id, name: proposal.recipient.name },
            ...describeProposal(proposal, openedAt, reveal, proposal.santa.id),
        };
    }

    /**
     * Sets who this participant gives to with the plan the admin approved in assignPreview (`plan`, `fingerprint`).
     * Returns everyone whose recipient changed (their new recipients stay hidden), with when they first opened
     * their mission: those have to be told.
     */
    public async assignRecipient(actor: AuditActor, groupId: number, id: number, body: any) {
        const recipientId = readOptionalId(body, 'recipientId');
        if (!recipientId) {
            throw new BadRequestException('Choose who they give to');
        }
        const planKey = readString(body, 'plan', { max: 50 }) ?? null;
        const expected = readString(body, 'fingerprint', { max: 50 }) ?? null;
        const { openedAt, opened } = await this.openedMissions(groupId);
        const { santa, recipient, changed, plan } = await this.drawService.reassign(actor, groupId, id, recipientId, planKey, expected, opened);
        return {
            participant: await this.detail(groupId, id),
            recipient: { id: recipient.id, name: recipient.name },
            santaOpenedAt: openedAt(santa.id),
            affected: sortAffected(changed.map(user => ({ id: user.id, name: user.name, openedAt: openedAt(user.id) }))),
            kind: plan.kind,
            keepsOneChain: plan.keepsOneChain,
            problems: plan.problems.length,
        };
    }

    /** When each participant first opened their mission this season. */
    private async openedMissions(groupId: number) {
        const activity = await this.analyticsService.participantActivity(groupId, await this.drawService.currentSeasonStart(groupId));
        const openedAt = (userId: number) => activity.get(userId)?.firstReveal ?? null;
        return { openedAt, opened: new Set([...activity.keys()].filter(userId => openedAt(userId))) };
    }

    private logChangesViewed(actor: AuditActor, groupId: number, id: number, summary: string) {
        return this.auditService.log(actor, { groupId, action: 'draw.changes_viewed', entityType: 'participant', entityId: id, summary });
    }

    /** A participant of this group; one of another group is "not found", never revealed. */
    public async require(groupId: number, id: number): Promise<User> {
        const user = await this.userRepository.findOne({ where: { id, groupId } });
        if (!user) {
            throw new NotFoundException('Participant not found');
        }
        return user;
    }

    /** Validates a create/update body. Fields missing from the body stay undefined (unchanged). */
    private async parse(groupId: number, body: any, existing: User | null): Promise<ParticipantInput> {
        const input: ParticipantInput = {
            name: readString(body, 'name', { required: !existing, max: 100 }),
            email: readString(body, 'email', { max: 200 }),
            agentName: readString(body, 'agentName', { max: MAX_AGENT_NAME_LENGTH }),
            familyId: readOptionalId(body, 'familyId'),
            lastYearGiftingToId: readOptionalId(body, 'lastYearGiftingToId'),
            isAdmin: readBoolean(body, 'isAdmin'),
            encryptionStrategy: readString(body, 'encryptionStrategy'),
            interestingFacts: readString(body, 'interestingFacts', { max: 5000 }),
        };
        if (input.name !== undefined && !input.name) {
            throw new BadRequestException('name cannot be empty');
        }
        // Names and e-mails are unique within the group; the same person may be in other groups too.
        const others = (await this.userRepository.findAll({ where: { groupId } })).filter(user => user.id !== existing?.id);
        if (input.name && others.some(user => user.name.toLowerCase() === input.name.toLowerCase())) {
            throw new BadRequestException(`There is already a participant called ${input.name}`);
        }
        // Codenames (agent names) are unique within the group too; an empty one is replaced by a new random name.
        if (input.agentName !== undefined) {
            input.agentName = input.agentName || null;
            if (input.agentName && others.some(user => user.agentName?.toLowerCase() === input.agentName.toLowerCase())) {
                throw new BadRequestException(`Another participant already has the codename ${input.agentName}`);
            }
        }
        if (input.email !== undefined) {
            input.email = input.email ? this.userService.cleanGmailAddress(input.email.toLowerCase()) : null;
            if (input.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(input.email)) {
                throw new BadRequestException('email does not look like an e-mail address');
            }
            if (input.email && others.some(user => user.email?.toLowerCase() === input.email)) {
                throw new BadRequestException(`${input.email} already belongs to another participant in this group`);
            }
        }
        if (input.familyId && !(await this.familyRepository.findOne({ where: { id: input.familyId, groupId } }))) {
            throw new BadRequestException('Family not found');
        }
        if (input.lastYearGiftingToId) {
            if (input.lastYearGiftingToId === existing?.id) {
                throw new BadRequestException('Last year\'s recipient cannot be the person themselves');
            }
            if (!others.some(user => user.id === input.lastYearGiftingToId)) {
                throw new BadRequestException('Last year\'s recipient not found');
            }
        }
        if (input.encryptionStrategy !== undefined && !Object.values(EncryptionStrategy).includes(input.encryptionStrategy)) {
            throw new BadRequestException('Unknown encryption strategy');
        }
        return input;
    }
}

/**
 * A proposal for the admin's screen. Who gives to whom stays out unless `reveal`; the one link the admin chose
 * themselves (`chosenGiverId`) is always shown, since it gives nothing away.
 */
function describeProposal(
    proposal: { fingerprint: string; notice: string | null; links: Map<number, User | null>; plans: DrawPlan[] },
    openedAt: (userId: number) => string | Date | null, reveal: boolean, chosenGiverId?: number,
) {
    return {
        fingerprint: proposal.fingerprint,
        notice: proposal.notice,
        revealed: reveal,
        plans: proposal.plans.map(plan => ({
            key: plan.key,
            kind: plan.kind,
            keepsOneChain: plan.keepsOneChain,
            problems: plan.problems.map(problem => (reveal ? problem.text : problem.hidden)),
            changes: [...plan.changes].map(([giver, to]) => ({
                id: giver.id,
                name: giver.name,
                openedAt: openedAt(giver.id),
                inDraw: !!giver.giftingTo,
                from: reveal ? proposal.links.get(giver.id)?.name ?? (giver.giftingTo ? 'an unknown person' : null) : undefined,
                to: reveal || giver.id === chosenGiverId ? to.name : undefined,
            })),
        })),
    };
}

/** People who opened their mission first: they are the ones to tell. */
function sortAffected<T extends { name: string; openedAt: unknown }>(people: T[]): T[] {
    return people.sort((a, b) => Number(!b.openedAt) - Number(!a.openedAt) || a.name.localeCompare(b.name));
}

function countFacts(facts: string | null | undefined): number {
    return (facts ?? '').split(/\r?\n/).filter(line => line.trim().length > 0).length;
}

function redactFacts(changes: Record<string, { from: unknown; to: unknown }>) {
    const copy = { ...changes };
    if (copy.interestingFacts) {
        copy.interestingFacts = { from: countFacts(copy.interestingFacts.from as string) + ' facts', to: countFacts(copy.interestingFacts.to as string) + ' facts' };
    }
    return copy;
}
