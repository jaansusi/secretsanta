import { BadRequestException, ConflictException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import { Transaction } from 'sequelize';
import { User } from 'src/user/entities/user.entity';
import { UserService } from 'src/user/user.service';
import { MazeGame } from './entities/maze-game.entity';
import { MazeGameEvent } from './entities/maze-game-event.entity';
import { MazeEventError, MazeEventRow, readEvents, steeringInput } from './maze-events';
import { MazeEngine } from './maze-engine';
import { LEVELS, Level, levelById } from './levels';
import { rankBoard, summarizeGames, tiedOnMoves, GameRow } from './maze-board';
import { CHEAT_MOVES, ReplayResult, replayLog } from './maze-replay';

/** Longest path accepted: far beyond any sensible game, small enough to replay instantly. */
const MAX_MOVES = 2000;

/**
 * A save the server refuses because it cannot have come from playing the game: the actions sent do not
 * follow the rules, or do not add up to the result claimed. The game itself never sends one, so each is
 * recorded for the organiser (MazeController). `code` and `detail` are for the admin panel; the player
 * only gets `message`.
 */
export class MazeRejection extends UnprocessableEntityException {
    constructor(
        public readonly code: string,
        public readonly detail: string,
        message = 'Selle mängu käike ei õnnestunud kontrollida. Alusta otsast.',
    ) {
        super(message);
    }
}

/** The event log part of a save, as the browser sends it: events, and its clock at sending time. */
export interface EventLog {
    events?: unknown;
    now?: unknown;
}

export interface LevelResult {
    moves: number;
    par: number;
    stars: number;
}

/** Extra per-agent numbers that only the admin panel shows. */
export interface BoardDetails {
    /** Games this agent finished with the cheat code. */
    cheats: number;
    stars: number;
    /** Total time of the best games: the tiebreaker for equal moves. */
    durationMs: number;
    games: number;
    finished: number;
    /** Finished games the organiser took off the scoreboard. */
    disqualified: number;
}

export interface BoardView {
    levelCount: number;
    /**
     * Agents who have finished at least one level, ranked. Participants get rank, agent name and moves
     * only: `name` is the agent name for them, and the real name (with `agentName` beside it) for the admin.
     */
    rows: ({
        rank: number; name: string; agentName?: string; levelsDone: number; totalMoves: number; me: boolean; first: boolean;
        /** Time of the best games, only when someone else has as many moves: the time decided the order. */
        tieTimeMs?: number;
    } & Partial<BoardDetails>)[];
    /** Agents who have played but not finished anything yet (counts for the admin panel only). */
    unfinished: { name: string; agentName?: string; me: boolean; games?: number; latestMoves?: number | null; disqualified?: number }[];
}

@Injectable()
export class MazeService {
    constructor(
        @InjectModel(MazeGame)
        private readonly games: typeof MazeGame,
        @InjectModel(MazeGameEvent)
        private readonly events: typeof MazeGameEvent,
        @InjectModel(User)
        private readonly users: typeof User,
        private readonly userService: UserService,
    ) { }

    /** Level data for the page: the definition the browser plays, plus the target move count. */
    public levels() {
        return LEVELS.map(level => ({ ...level.definition, par: level.par }));
    }

    /** Starts a game (called on the agent's first move). Earlier unfinished games stay recorded as they are. */
    public async start(userId: number, levelId: unknown): Promise<{ gameId: number }> {
        const level = this.requireLevel(levelId);
        const game = await this.games.create({ userId, level: level.definition.id, moves: '', moveCount: 0, actions: 0, status: 'playing', startedAt: new Date() });
        return { gameId: game.id };
    }

    /**
     * Saves the new actions of an unfinished game (a "restart" action ends it as restarted). The game's
     * path is whatever its actions so far add up to, replayed from the start of the level.
     */
    public async progress(userId: number, gameId: number, log: EventLog = {}): Promise<{ ok: true }> {
        const incoming = readLog(log, Date.now());
        await this.locked(userId, gameId, async (game, level, transaction) => {
            if (!incoming.length) return;
            const { fresh, replay } = await this.play(game, level, incoming, transaction);
            // Nothing new: an older save that arrived after a newer one.
            if (!fresh.length) return;
            if (replay.ended === 'solved' || replay.ended === 'cheat' || MazeEngine.solved(level.parsed, replay.state)) {
                throw new MazeRejection('wrong-save', 'a progress save whose actions end the game: a finished game is sent as a finish');
            }
            await this.save(game, fresh, {
                moves: replay.path,
                moveCount: replay.path.length,
                actions: replay.actions,
                ...(replay.ended === 'restarted' ? { endReason: 'restarted' } : {}),
            }, transaction);
        });
        return { ok: true };
    }

    /**
     * Finishes a game. The submitted path must solve the level, and the game's actions (the ones saved
     * while playing plus the ones sent now) must replay, from the start of the level, to exactly that
     * path and end with Santa in the chimney. Returns this game's result and whether it beat the agent's best.
     */
    public async finish(userId: number, gameId: number, moves: unknown, log: EventLog = {}) {
        const finishedAt = new Date();
        if (typeof moves !== 'string' || moves.length > MAX_MOVES || !/^[UDLR]+$/.test(moves)) {
            throw new MazeRejection('bad-moves', 'the submitted path is not a list of moves', 'Vigased käigud.');
        }
        const incoming = readLog(log, finishedAt.getTime());
        return this.locked(userId, gameId, async (game, level, transaction) => {
            if (!MazeEngine.replay(level.parsed, moves).ok) {
                throw new MazeRejection('not-a-solution', 'the submitted path does not take Santa to the chimney', 'See lahendus ei vii jõuluvana korstnasse.');
            }
            const { fresh, replay, firstAt } = await this.play(game, level, incoming, transaction);
            if (!replay.steps.length) {
                throw new MazeRejection('no-log', 'a result without a single recorded action');
            }
            if (replay.ended !== 'solved') {
                throw new MazeRejection('no-solve', replay.ended
                    ? `the actions end the game as ${replay.ended}, not solved`
                    : 'the actions do not end with Santa in the chimney');
            }
            if (replay.path !== moves) {
                throw new MazeRejection('path-mismatch', `the submitted path (${moves.length} moves) is not the one the actions add up to (${replay.path.length} moves)`);
            }
            const previousBest = (await this.myResults(userId))[level.definition.id];
            await this.save(game, fresh, {
                moves,
                moveCount: moves.length,
                actions: replay.actions,
                status: 'finished',
                finishedAt,
                durationMs: playedMs(game, firstAt, finishedAt),
                endReason: 'solved',
            }, transaction);
            const attempt: LevelResult = { moves: moves.length, par: level.par, stars: MazeEngine.stars(moves.length, level.par) };
            return { attempt, improved: !previousBest || moves.length < previousBest.moves };
        });
    }

    /**
     * Finishes a game through the hidden cheat code: recorded as finished with CHEAT_MOVES moves
     * (timed like any game) and flagged `cheat`. The actions must replay like any game's and end with the
     * code actually swiped. `moves` keeps the path the agent had really made. Returns the same shape as finish().
     */
    public async cheat(userId: number, gameId: number, log: EventLog = {}) {
        const finishedAt = new Date();
        const incoming = readLog(log, finishedAt.getTime());
        return this.locked(userId, gameId, async (game, level, transaction) => {
            const { fresh, replay, firstAt } = await this.play(game, level, incoming, transaction);
            if (replay.ended !== 'cheat') {
                throw new MazeRejection('no-code', 'a cheat-code finish whose actions do not end with the code');
            }
            const previousBest = (await this.myResults(userId))[level.definition.id];
            await this.save(game, fresh, {
                moves: replay.path,
                moveCount: CHEAT_MOVES,
                actions: Math.max(replay.actions, CHEAT_MOVES),
                status: 'finished',
                finishedAt,
                durationMs: playedMs(game, firstAt, finishedAt),
                cheat: true,
                endReason: 'cheat',
            }, transaction);
            const attempt: LevelResult = { moves: CHEAT_MOVES, par: level.par, stars: MazeEngine.stars(CHEAT_MOVES, level.par) };
            return { attempt, improved: !previousBest || CHEAT_MOVES < previousBest.moves };
        });
    }

    /** The agent's best finished result per level id. */
    public async myResults(userId: number): Promise<Record<number, LevelResult>> {
        const finished = await this.games.findAll({ where: { userId, status: 'finished', archivedAt: null, disqualifiedAt: null }, attributes: ['level', 'moveCount'] });
        const out: Record<number, LevelResult> = {};
        for (const game of finished) {
            const level = levelById(game.level);
            if (!level || (out[game.level] && out[game.level].moves <= game.moveCount)) continue;
            out[game.level] = { moves: game.moveCount, par: level.par, stars: MazeEngine.stars(game.moveCount, level.par) };
        }
        return out;
    }

    /**
     * One group's scoreboard. Participants see rank, agent name and best moves, never real names;
     * `detailed` (admin panel only) shows real names with agent names beside them, and adds stars, games
     * played and finished, and the progress of agents who have not finished yet. An agent whose only
     * finished games were disqualified is back among those who have not finished.
     */
    public async board(groupId: number, viewerId: number | null, { detailed = false } = {}): Promise<BoardView> {
        const rows = await this.games.findAll({
            where: { userId: await this.memberIds(groupId), archivedAt: null },
            attributes: ['id', 'userId', 'level', 'status', 'moveCount', 'startedAt', 'finishedAt', 'durationMs', 'cheat', 'disqualifiedAt', 'updatedAt'],
        });
        const { best, stats } = summarizeGames(rows.map(toGameRow), starsFor);
        const ranked = rankBoard(best, LEVELS.length);
        const [realNames, agentNames] = await Promise.all([
            detailed ? this.names([...stats.keys()]) : new Map<number, string>(),
            this.userService.agentNames(groupId),
        ]);
        const who = (userId: number) => ({
            name: (detailed ? realNames : agentNames).get(userId) || '?',
            ...(detailed ? { agentName: agentNames.get(userId) ?? '' } : {}),
        });
        const ranks = new Set(ranked.rows.map(row => row.userId));
        const tied = tiedOnMoves(ranked.rows);
        return {
            levelCount: LEVELS.length,
            rows: ranked.rows.map(row => ({
                rank: row.rank,
                ...who(row.userId),
                levelsDone: row.levelsDone,
                totalMoves: row.totalMoves,
                me: row.userId === viewerId,
                first: row.userId === ranked.firstFinisherId,
                ...(tied.has(row.userId) ? { tieTimeMs: row.totalDurationMs } : {}),
                ...(detailed ? {
                    cheats: stats.get(row.userId)?.cheats ?? 0,
                    stars: row.stars,
                    durationMs: row.totalDurationMs,
                    games: stats.get(row.userId)?.games ?? 0,
                    finished: stats.get(row.userId)?.finished ?? 0,
                    disqualified: stats.get(row.userId)?.disqualified ?? 0,
                } : {}),
            })),
            unfinished: [...stats]
                .filter(([userId]) => !ranks.has(userId))
                .sort(([, a], [, b]) => b.lastPlayedAt.getTime() - a.lastPlayedAt.getTime())
                .map(([userId, s]) => ({
                    ...who(userId),
                    me: userId === viewerId,
                    ...(detailed ? { games: s.games, latestMoves: s.latestUnfinishedMoves, disqualified: s.disqualified } : {}),
                })),
        };
    }

    /**
     * Runs `work` on one of the agent's open games, holding the game's row for the whole check-and-save:
     * two saves of the same game (a timer and a closing page, say) are handled one after the other.
     */
    private async locked<T>(userId: number, gameId: number, work: (game: MazeGame, level: Level, transaction: Transaction) => Promise<T>): Promise<T> {
        return this.games.sequelize!.transaction(async transaction => {
            const game = await this.games.findByPk(gameId, { transaction, lock: transaction.LOCK.UPDATE });
            // An archived game is gone as far as the player is concerned: their next move starts a new one.
            if (!game || game.userId !== userId || game.archivedAt) {
                throw new NotFoundException('Mängu ei leitud.');
            }
            if (game.status === 'finished') {
                throw new ConflictException('See mäng on juba lõpetatud.');
            }
            return work(game, this.requireLevel(game.level), transaction);
        });
    }

    /**
     * Plays the game through: the actions already stored, then the new ones of this save (`fresh`: the
     * incoming actions the server does not have yet; a save may repeat ones it has). Refuses the save
     * unless all of them, in order, are a possible game from the start of the level.
     */
    private async play(game: MazeGame, level: Level, incoming: MazeEventRow[], transaction: Transaction): Promise<{ fresh: MazeEventRow[]; replay: ReplayResult; firstAt: Date | null }> {
        const stored = await this.events.findAll({ where: { gameId: game.id }, order: [['seq', 'ASC']], raw: true, transaction });
        const next = stored.length ? stored[stored.length - 1].seq + 1 : 0;
        const fresh = incoming.filter(event => event.seq >= next);
        const replay = replayLog(level.parsed, [...stored, ...fresh]);
        if (replay.problem) {
            throw new MazeRejection(replay.problem.code, `action #${replay.problem.seq}: ${replay.problem.message}`);
        }
        if (replay.path.length > MAX_MOVES) {
            throw new MazeRejection('too-long', `a path of more than ${MAX_MOVES} moves`);
        }
        return { fresh, replay, firstAt: (stored[0] ?? fresh[0])?.at ?? null };
    }

    /** Updates the game and appends its new events, inside the save's transaction. */
    private async save(game: MazeGame, events: MazeEventRow[], changes: Partial<MazeGame>, transaction: Transaction): Promise<void> {
        if (events.length) {
            await this.events.bulkCreate(events.map(event => ({ ...event, gameId: game.id })), { transaction });
        }
        const input = steeringInput(game.input, events);
        await game.update({ ...changes, ...(input !== game.input ? { input } : {}) }, { transaction });
    }

    private async memberIds(groupId: number): Promise<number[]> {
        return (await this.users.findAll({ where: { groupId }, attributes: ['id'] })).map(user => user.id);
    }

    private requireLevel(levelId: unknown): Level {
        const level = typeof levelId === 'number' ? levelById(levelId) : undefined;
        if (!level) {
            throw new BadRequestException('Tundmatu tase.');
        }
        return level;
    }

    private async names(ids: number[]): Promise<Map<number, string>> {
        if (!ids.length) return new Map();
        const users = await this.users.findAll({ where: { id: ids }, attributes: ['id', 'name'] });
        return new Map(users.map(user => [user.id, user.name]));
    }
}

export function toGameRow(game: MazeGame): GameRow {
    return {
        id: game.id,
        userId: game.userId,
        level: game.level,
        status: game.status,
        moveCount: game.moveCount,
        startedAt: game.startedAt,
        finishedAt: game.finishedAt,
        durationMs: game.durationMs,
        cheat: game.cheat,
        disqualified: !!game.disqualifiedAt,
        updatedAt: game.updatedAt,
    };
}

export function starsFor(levelId: number, moves: number): number | null {
    const level = levelById(levelId);
    return level ? MazeEngine.stars(moves, level.par) : null;
}

/** The actions of one save; a malformed log refuses the save. */
function readLog(log: EventLog, serverNow: number): MazeEventRow[] {
    try {
        return readEvents(log?.events, log?.now, serverNow);
    } catch (err) {
        if (err instanceof MazeEventError) throw new MazeRejection('bad-event', err.message);
        throw err;
    }
}

/**
 * How long a game took: from when it reached the server to `finishedAt`, or from its first recorded
 * action when that came earlier, so playing with the network held back does not shorten the time.
 */
function playedMs(game: MazeGame, firstAt: Date | null, finishedAt: Date): number {
    const startedAt = Math.min(new Date(game.startedAt).getTime(), firstAt?.getTime() ?? Infinity);
    return Math.max(0, finishedAt.getTime() - startedAt);
}
