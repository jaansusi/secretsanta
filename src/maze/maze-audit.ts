import { ParsedLevel } from './maze-engine';
import type { MazeEndReason } from './maze-events';
import { CHEAT_MOVES, LogEvent, ReplayResult, replayLog } from './maze-replay';

/**
 * What the admin panel says about one recorded game: whether its action log proves the result, and
 * anything about it that looks unlike a person playing. Flags are hints for the organiser, who decides;
 * nothing here changes a score.
 */
export type Verification =
    /** The action log replays, from the start of the level, to exactly the recorded result. */
    | 'verified'
    /** No actions were recorded (games from before the action log). */
    | 'no-log'
    /** There is a log, but it does not add up to the recorded result. */
    | 'failed';

export interface AuditFlag {
    code: 'cheat-code' | 'unverified' | 'fast' | 'even-timing' | 'short-time' | 'perfect' | 'rejected';
    /** bad: hard to explain honestly; warn: worth a look; info: context. */
    level: 'bad' | 'warn' | 'info';
    label: string;
    detail: string;
}

export interface AuditStats {
    events: number;
    undos: number;
    wallHits: number;
    /** Times the maze was left mid-game (tab hidden or back to the dossier). */
    pauses: number;
    resumes: number;
    /** Requests the actions arrived in. */
    saves: number;
    /** First action to last, by the action log; null without one. */
    logMs: number | null;
    /** Typical and shortest time from one move to the next. */
    medianGapMs: number | null;
    fastestGapMs: number | null;
}

export interface GameAudit {
    verification: Verification;
    /** Why verification failed, in words. */
    problem: string | null;
    flags: AuditFlag[];
    stats: AuditStats;
}

export interface AuditedGame {
    status: 'playing' | 'finished';
    cheat: boolean;
    endReason: MazeEndReason | null;
    moves: string;
    moveCount: number;
    startedAt: Date;
    finishedAt: Date | null;
    durationMs: number | null;
}

export interface AuditEvent extends LogEvent {
    at: Date;
    /** When the server received it. */
    createdAt?: Date;
}

/** Fewer moves than this say nothing about someone's rhythm. */
const MIN_MOVES_FOR_TIMING = 12;
/** Half the moves closer together than this is faster than fingers manage across direction changes. */
const INHUMAN_MEDIAN_MS = 90;
/** A whole game averaging less than this per move. */
const INHUMAN_AVERAGE_MS = 100;
/** People are never this regular: the middle 80% of the gaps within this many ms of each other. */
const EVEN_SPREAD_MS = 15;
/** Actions this long before the game existed on the server mean it was played unseen. */
const UNSEEN_START_MS = 5000;

/** Checks a game's result against its action log; `replay` is the log already replayed, if the caller has it. */
export function verifyGame(game: AuditedGame, events: LogEvent[], replay: ReplayResult): { verification: Verification; problem: string | null } {
    if (!events.length) {
        return { verification: 'no-log', problem: game.moves || game.status === 'finished' ? 'No actions were recorded for this game.' : null };
    }
    const failed = (problem: string) => ({ verification: 'failed' as const, problem });
    if (replay.problem) return failed(`Action #${replay.problem.seq}: ${replay.problem.message}.`);
    if (replay.path !== game.moves) {
        return failed(`The actions add up to a path of ${replay.path.length} moves, but the recorded path has ${game.moves.length}${replay.path.length === game.moves.length ? ' different ones' : ''}.`);
    }
    const expected = game.status === 'finished' ? (game.cheat ? 'cheat' : 'solved') : game.endReason;
    if ((replay.ended ?? null) !== (expected ?? null)) {
        return failed(`The game is recorded as ${expected ?? 'still open'}, but the actions end as ${replay.ended ?? 'still open'}.`);
    }
    return { verification: 'verified', problem: null };
}

export function auditGame(level: ParsedLevel, par: number, game: AuditedGame, events: AuditEvent[]): GameAudit {
    const replay = replayLog(level, events);
    const { verification, problem } = verifyGame(game, events, replay);
    const count = (type: string) => events.filter(event => event.type === type).length;
    // Rhythm is read from the moves alone. A held key repeats by itself, fast and perfectly evenly: against
    // the edge that is a stream of wall hits, on the undo key a stream of undos. Neither says "script".
    const made = events.filter(event => event.type === 'move');
    const gaps = made.slice(1).map((event, i) => Math.max(0, event.at.getTime() - made[i].at.getTime())).sort((a, b) => a - b);
    const at = (fraction: number) => gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * fraction))];
    const stats: AuditStats = {
        events: events.length,
        undos: count('undo'),
        wallHits: count('blocked'),
        pauses: count('away'),
        resumes: count('resume'),
        saves: new Set(events.map(event => event.createdAt?.getTime()).filter(time => time !== undefined)).size,
        logMs: events.length ? Math.max(0, events[events.length - 1].at.getTime() - events[0].at.getTime()) : null,
        medianGapMs: gaps.length ? at(0.5) : null,
        fastestGapMs: gaps.length ? gaps[0] : null,
    };

    const flags: AuditFlag[] = [];
    const finished = game.status === 'finished';
    const seconds = (ms: number) => (ms / 1000).toFixed(1);
    if (game.cheat) {
        flags.push({ code: 'cheat-code', level: 'warn', label: 'Cheat code', detail: `Finished with the hidden cheat code (up up down down left right left right = ${CHEAT_MOVES} moves), not by reaching the chimney.` });
    }
    if (finished && verification !== 'verified') {
        flags.push({
            code: 'unverified',
            level: 'bad',
            label: verification === 'no-log' ? 'No action log' : 'Log does not match',
            detail: verification === 'no-log'
                ? 'Finished without a single recorded action, so the result cannot be checked. Normal only for games from before actions were recorded.'
                : `The recorded actions do not prove this result. ${problem}`,
        });
    }
    if (finished && !game.cheat) {
        const timed = gaps.length >= MIN_MOVES_FOR_TIMING - 1;
        if (timed && at(0.5) < INHUMAN_MEDIAN_MS) {
            flags.push({ code: 'fast', level: 'bad', label: 'Inhuman speed', detail: `Half of the moves came less than ${at(0.5)} ms after the move before.` });
        } else if (game.durationMs !== null && game.moveCount >= MIN_MOVES_FOR_TIMING && game.durationMs < game.moveCount * INHUMAN_AVERAGE_MS) {
            flags.push({ code: 'fast', level: 'bad', label: 'Inhuman speed', detail: `${game.moveCount} moves in ${seconds(game.durationMs)} s.` });
        }
        if (timed && at(0.9) - at(0.1) < EVEN_SPREAD_MS) {
            flags.push({ code: 'even-timing', level: 'bad', label: 'Robotic rhythm', detail: `The moves are evenly spaced (${at(0.1) === at(0.9) ? `all ${at(0.1)}` : `${at(0.1)}–${at(0.9)}`} ms apart), like a script and unlike a hand.` });
        }
        const unseen = events.length ? game.startedAt.getTime() - events[0].at.getTime() : 0;
        const trueMs = events.length && game.finishedAt ? game.finishedAt.getTime() - events[0].at.getTime() : 0;
        if (unseen > UNSEEN_START_MS && game.durationMs !== null && game.durationMs < trueMs - UNSEEN_START_MS) {
            flags.push({
                code: 'short-time',
                level: 'warn',
                label: 'Time understated',
                detail: `The first action was made ${seconds(unseen)} s before the game reached the server (played offline or with requests held back). `
                    + `The official time is ${seconds(game.durationMs)} s; by the actions it is ${seconds(trueMs)} s.`,
            });
        }
        if (verification === 'verified' && game.moveCount === par && stats.undos === 0 && stats.wallHits === 0) {
            flags.push({ code: 'perfect', level: 'info', label: 'Perfect run', detail: 'The shortest possible solution, with no undo and no wall hit. Honest only from someone who already knew the answer.' });
        }
    }
    return { verification, problem, flags, stats };
}
