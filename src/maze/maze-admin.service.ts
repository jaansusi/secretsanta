import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import { Op } from 'sequelize';
import { AnalyticsService } from 'src/analytics/analytics.service';
import { User } from 'src/user/entities/user.entity';
import { UserService } from 'src/user/user.service';
import { MazeGame } from './entities/maze-game.entity';
import { MazeGameEvent } from './entities/maze-game-event.entity';
import { MazeEngine } from './maze-engine';
import { LEVELS, levelById } from './levels';
import { summarizeGames } from './maze-board';
import { AuditFlag, GameAudit, auditGame } from './maze-audit';
import { replayLog } from './maze-replay';
import { starsFor, toGameRow } from './maze.service';

/** Longest note the organiser can leave on a disqualified game. */
const MAX_NOTE = 500;

/** A save the server refused (see MazeRejection), as recorded in the analytics events. */
export interface MazeRejectionRow {
    id: number;
    at: Date;
    userId: number | null;
    name: string;
    gameId: number | null;
    /** progress | finish | cheat */
    action: string;
    code: string;
    message: string;
    /** The path that was submitted, for a finish. */
    moves: string | null;
    events: number;
    device: string | null;
    browser: string | null;
    os: string | null;
    userAgent: string;
}

/** Everything the admin side reads about one group's maze: its people, every game, and the refused saves. */
interface Loaded {
    names: Map<number, string>;
    agentNames: Map<number, string>;
    participants: User[];
    games: MazeGame[];
    /** Ids of the games that are someone's result on the scoreboard right now. */
    onBoard: Set<number>;
    /** Which game of that player this is, counted from 1 in the order they were started. */
    attempts: Map<number, number>;
    rejections: MazeRejectionRow[];
}

/**
 * The organiser's side of the maze: every recorded game with what its action log proves and anything
 * suspicious about it, single games action by action, taking a game off the scoreboard (kept, never
 * deleted), the data download and the scoreboard reset.
 */
@Injectable()
export class MazeAdminService {
    constructor(
        @InjectModel(MazeGame)
        private readonly games: typeof MazeGame,
        @InjectModel(MazeGameEvent)
        private readonly events: typeof MazeGameEvent,
        @InjectModel(User)
        private readonly users: typeof User,
        private readonly userService: UserService,
        private readonly analyticsService: AnalyticsService,
    ) { }

    /** One group's totals. Archived games only as a count. */
    public async summary(groupId: number) {
        const userId = await this.memberIds(groupId);
        const live = { userId, archivedAt: null };
        const [games, finished, disqualified, players, archived] = await Promise.all([
            this.games.count({ where: live }),
            this.games.count({ where: { ...live, status: 'finished' } }),
            this.games.count({ where: { ...live, disqualifiedAt: { [Op.ne]: null } } }),
            this.games.count({ where: live, distinct: true, col: 'userId' }),
            this.games.count({ where: { userId, archivedAt: { [Op.ne]: null } } }),
        ]);
        return { games, finished, unfinished: games - finished, disqualified, players, archived, levels: LEVELS.map(level => ({ id: level.definition.id, name: level.definition.name, par: level.par })) };
    }

    /** Every game of the group, newest first, each checked against its action log, plus the refused saves. */
    public async list(groupId: number) {
        const loaded = await this.load(groupId);
        const events = await this.eventsOf(loaded.games.map(game => game.id));
        return {
            games: loaded.games.map(game => this.describe(game, events.get(game.id) ?? [], loaded)).reverse(),
            rejections: loaded.rejections.slice().reverse(),
        };
    }

    /**
     * One game in full: its actions in order, each with where the rules put Santa and the maze after it
     * (null from the first action that breaks the rules on), the level to draw them on, the device it
     * was played on and the player's other games.
     */
    public async detail(groupId: number, gameId: number) {
        const loaded = await this.load(groupId);
        const game = loaded.games.find(candidate => candidate.id === gameId);
        if (!game) throw new NotFoundException('Game not found');
        const events = (await this.eventsOf([gameId])).get(gameId) ?? [];
        const level = levelById(game.level);
        const replay = level ? replayLog(level.parsed, events) : null;
        const steps = new Map(replay?.steps.map(step => [step.seq, step]));
        const device = (await this.analyticsService.eventsOfTypes(groupId, ['maze_start', 'maze_complete']))
            .find(event => (event.meta as { gameId?: number } | null)?.gameId === gameId);
        return {
            game: { ...this.describe(game, events, loaded), moves: game.moves },
            level: level ? { ...level.definition, par: level.par } : null,
            problem: replay?.problem ?? null,
            events: events.map((event, index) => {
                const step = steps.get(event.seq);
                return {
                    seq: event.seq,
                    type: event.type,
                    dir: event.dir,
                    input: event.input,
                    reason: event.reason,
                    /** Where the browser said Santa and the maze were after it. */
                    ball: event.ballX === null ? null : [event.ballX, event.ballY],
                    maze: event.mazeX === null ? null : [event.mazeX, event.mazeY],
                    at: event.at,
                    receivedAt: event.createdAt,
                    /** Time since the action before it. */
                    gapMs: index ? Math.max(0, event.at.getTime() - events[index - 1].at.getTime()) : null,
                    /** Where the rules put them; null once the log has stopped following the rules. */
                    checked: step ? { ball: [step.state.bx, step.state.by], maze: [step.state.ox, step.state.oy], pathLength: step.pathLength } : null,
                };
            }),
            device: device ? { device: device.device, browser: device.browser, os: device.os } : null,
            rejections: loaded.rejections.filter(rejection => rejection.gameId === gameId),
            otherGames: loaded.games
                .filter(other => other.userId === game.userId && other.id !== game.id)
                .map(other => ({
                    id: other.id,
                    attempt: loaded.attempts.get(other.id) ?? 0,
                    status: other.status,
                    endReason: other.endReason,
                    cheat: other.cheat,
                    moveCount: other.moveCount,
                    durationMs: other.durationMs,
                    startedAt: other.startedAt,
                    archivedAt: other.archivedAt,
                    disqualifiedAt: other.disqualifiedAt,
                    disqualifiedNote: other.disqualifiedNote,
                    onBoard: loaded.onBoard.has(other.id),
                })),
        };
    }

    /**
     * Takes a finished game off the scoreboard, or (`note` null) puts it back. The game and its actions
     * are kept as they are; it only stops being the player's result. Returns the game for the audit log.
     */
    public async setDisqualified(groupId: number, gameId: number, note: string | null) {
        const game = await this.games.findByPk(gameId, { include: [{ model: User, attributes: ['name', 'groupId'] }] });
        if (!game || game.user?.groupId !== groupId) throw new NotFoundException('Game not found');
        if (note !== null) {
            if (game.status !== 'finished') throw new BadRequestException('Only a finished game can be taken off the scoreboard');
            if (note.length > MAX_NOTE) throw new BadRequestException(`The note must be at most ${MAX_NOTE} characters`);
            await game.update({ disqualifiedAt: game.disqualifiedAt ?? new Date(), disqualifiedNote: note || null });
        } else {
            await game.update({ disqualifiedAt: null, disqualifiedNote: null });
        }
        return { id: game.id, userId: game.userId, name: game.user?.name ?? '?', moves: game.moveCount, disqualifiedAt: game.disqualifiedAt, disqualifiedNote: game.disqualifiedNote };
    }

    /**
     * Every maze game of one group, archived and disqualified ones too, each with its full event log and
     * what the check says about it, plus the levels and the group's participants: the raw material for a
     * report. Holds no gift data.
     */
    public async exportData(groupId: number) {
        const loaded = await this.load(groupId);
        const events = await this.eventsOf(loaded.games.map(game => game.id));
        return {
            levels: LEVELS.map(level => ({ ...level.definition, par: level.par })),
            participants: loaded.participants.map(user => ({ id: user.id, name: user.name, agentName: loaded.agentNames.get(user.id) ?? '', isAdmin: user.isAdmin })),
            rejections: loaded.rejections,
            games: loaded.games.map(game => {
                const log = events.get(game.id) ?? [];
                const { flags, ...described } = this.describe(game, log, loaded);
                return {
                    ...described,
                    flags: flags.map(flag => flag.code),
                    moves: game.moves,
                    events: log.map(event => ({
                        seq: event.seq,
                        type: event.type,
                        dir: event.dir,
                        input: event.input,
                        reason: event.reason,
                        ball: event.ballX === null ? null : [event.ballX, event.ballY],
                        maze: event.mazeX === null ? null : [event.mazeX, event.mazeY],
                        at: event.at,
                    })),
                };
            }),
        };
    }

    /**
     * Clears one group's scoreboard, e.g. after testing. The games are archived, not deleted: they
     * stop counting anywhere but stay in the data download. Returns how many were archived.
     */
    public async reset(groupId: number): Promise<number> {
        const [archived] = await this.games.update({ archivedAt: new Date() }, { where: { userId: await this.memberIds(groupId), archivedAt: null } });
        return archived;
    }

    /** One game as the panel lists it. */
    private describe(game: MazeGame, events: MazeGameEvent[], loaded: Loaded) {
        const level = levelById(game.level);
        const finished = game.status === 'finished';
        const audit: GameAudit | null = level ? auditGame(level.parsed, level.par, game, events) : null;
        const rejections = loaded.rejections.filter(rejection => rejection.gameId === game.id).length;
        const flags: AuditFlag[] = [...(audit?.flags ?? [])];
        if (rejections) {
            flags.unshift({
                code: 'rejected',
                level: 'bad',
                label: 'Refused saves',
                detail: `The server refused ${rejections} ${rejections === 1 ? 'save' : 'saves'} of this game because the actions sent did not follow the rules or did not add up to the result.`,
            });
        }
        return {
            id: game.id,
            userId: game.userId,
            name: loaded.names.get(game.userId) ?? '?',
            agentName: loaded.agentNames.get(game.userId) ?? '',
            level: game.level,
            levelName: level?.definition.name ?? `#${game.level}`,
            attempt: loaded.attempts.get(game.id) ?? 0,
            status: game.status,
            endReason: game.endReason,
            cheat: game.cheat,
            archivedAt: game.archivedAt,
            disqualifiedAt: game.disqualifiedAt,
            disqualifiedNote: game.disqualifiedNote,
            /** This game is the player's result on the scoreboard right now. */
            onBoard: loaded.onBoard.has(game.id),
            input: game.input,
            moveCount: game.moveCount,
            actions: game.actions,
            /** Moves taken back: every move made minus the ones still on the path. Not meaningful for cheat games. */
            undos: game.cheat ? null : game.actions - game.moveCount,
            wallHits: audit?.stats.wallHits ?? 0,
            par: level?.par ?? null,
            stars: finished && level ? MazeEngine.stars(game.moveCount, level.par) : null,
            startedAt: game.startedAt,
            finishedAt: game.finishedAt,
            durationMs: game.durationMs,
            lastActivityAt: game.updatedAt,
            verification: audit?.verification ?? null,
            problem: audit?.problem ?? null,
            flags,
            stats: audit?.stats ?? null,
            rejections,
        };
    }

    private async load(groupId: number): Promise<Loaded> {
        const [participants, agentNames, refused] = await Promise.all([
            this.users.findAll({ where: { groupId }, attributes: ['id', 'name', 'isAdmin'], order: [['name', 'ASC']] }),
            this.userService.agentNames(groupId),
            this.analyticsService.eventsOfTypes(groupId, ['maze_rejected']),
        ]);
        const names = new Map(participants.map(user => [user.id, user.name]));
        const games = await this.games.findAll({ where: { userId: participants.map(user => user.id) }, order: [['startedAt', 'ASC'], ['id', 'ASC']] });
        const { best } = summarizeGames(games.filter(game => !game.archivedAt).map(toGameRow), starsFor);
        const played = new Map<number, number>();
        const attempts = new Map<number, number>();
        for (const game of games) {
            played.set(game.userId, (played.get(game.userId) ?? 0) + 1);
            attempts.set(game.id, played.get(game.userId)!);
        }
        const text = (value: unknown) => (typeof value === 'string' ? value : '');
        return {
            names,
            agentNames,
            participants,
            games,
            onBoard: new Set(best.map(result => result.gameId!)),
            attempts,
            rejections: refused.map(event => {
                const meta = (event.meta ?? {}) as Record<string, unknown>;
                return {
                    id: event.id,
                    at: event.createdAt,
                    userId: event.userId ?? null,
                    name: names.get(event.userId) ?? '?',
                    gameId: typeof meta.gameId === 'number' ? meta.gameId : null,
                    action: text(meta.action),
                    code: text(meta.code),
                    message: text(meta.message),
                    moves: text(meta.moves) || null,
                    events: typeof meta.events === 'number' ? meta.events : 0,
                    device: event.device ?? null,
                    browser: event.browser ?? null,
                    os: event.os ?? null,
                    userAgent: text(meta.userAgent),
                };
            }),
        };
    }

    /** The action logs of the given games, each in order. */
    private async eventsOf(gameIds: number[]): Promise<Map<number, MazeGameEvent[]>> {
        const byGame = new Map<number, MazeGameEvent[]>();
        if (!gameIds.length) return byGame;
        const events = await this.events.findAll({ where: { gameId: gameIds }, order: [['gameId', 'ASC'], ['seq', 'ASC']], raw: true });
        for (const event of events) {
            const list = byGame.get(event.gameId);
            if (list) list.push(event);
            else byGame.set(event.gameId, [event]);
        }
        return byGame;
    }

    private async memberIds(groupId: number): Promise<number[]> {
        return (await this.users.findAll({ where: { groupId }, attributes: ['id'] })).map(user => user.id);
    }
}
