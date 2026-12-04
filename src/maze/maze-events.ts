/**
 * The maze event log the browser sends with each save (see MazeGameEvent): every action of the game, in
 * order. The log is what a result is checked against (see maze-replay.ts), so parsing is strict about
 * everything the rules depend on: one event that does not make sense refuses the whole save. Only the
 * descriptive parts (how it was steered, when) are read forgivingly.
 */
export const MAZE_EVENT_TYPES = ['move', 'blocked', 'undo', 'resume', 'restart', 'away', 'back', 'cheat', 'solve'] as const;
export type MazeEventType = (typeof MAZE_EVENT_TYPES)[number];

/** How a game ended. A game without one is still open, or was left (abandoned). */
export type MazeEndReason = 'solved' | 'cheat' | 'restarted';

/** Most events one save may carry; the browser sends fewer. */
export const MAX_EVENTS_PER_SAVE = 500;
/** Highest event number accepted in one game. */
const MAX_SEQ = 200_000;

const DIRS = new Set(['U', 'D', 'L', 'R']);
const INPUTS = new Set(['touch', 'mouse', 'pen', 'key', 'button']);
const REASONS: Partial<Record<MazeEventType, Set<string>>> = {
    blocked: new Set(['edge', 'ball']),
    away: new Set(['tab', 'view']),
    back: new Set(['tab', 'view']),
};
/** Event types that are a move tried by the agent, so their input says how the game was played. */
const STEERING: MazeEventType[] = ['move', 'blocked'];

export interface MazeEventRow {
    seq: number;
    type: MazeEventType;
    dir: string | null;
    input: string | null;
    reason: string | null;
    ballX: number | null;
    ballY: number | null;
    mazeX: number | null;
    mazeY: number | null;
    at: Date;
}

/** A save whose event log is malformed. Never sent by the game itself. */
export class MazeEventError extends Error { }

/** Event types that carry the direction swiped or taken back. */
const WITH_DIR: MazeEventType[] = ['move', 'blocked', 'undo', 'cheat'];

/**
 * Reads the events of one save, in order. `clientNow` is the browser's clock when it sent them: the
 * difference to `serverNow` moves each event's time onto the server's clock, so times from devices with
 * a wrong clock still line up with startedAt and finishedAt. Throws MazeEventError on a malformed log.
 */
export function readEvents(raw: unknown, clientNow: unknown, serverNow: number): MazeEventRow[] {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) throw new MazeEventError('events is not a list');
    if (raw.length > MAX_EVENTS_PER_SAVE) throw new MazeEventError(`more than ${MAX_EVENTS_PER_SAVE} events in one save`);
    const skew = typeof clientNow === 'number' && Number.isFinite(clientNow) ? serverNow - clientNow : 0;
    const seen = new Set<number>();
    const out = raw.map(event => {
        const row = readEvent(event, skew, serverNow);
        if (seen.has(row.seq)) throw new MazeEventError(`event #${row.seq} sent twice in one save`);
        seen.add(row.seq);
        return row;
    });
    return out.sort((a, b) => a.seq - b.seq);
}

function readEvent(event: unknown, skew: number, serverNow: number): MazeEventRow {
    if (!event || typeof event !== 'object') throw new MazeEventError('an event is not an object');
    const e = event as Record<string, unknown>;
    if (!Number.isSafeInteger(e.seq) || (e.seq as number) < 0 || (e.seq as number) > MAX_SEQ) throw new MazeEventError('an event has no valid number');
    const seq = e.seq as number;
    const type = e.type as MazeEventType;
    if (!MAZE_EVENT_TYPES.includes(type)) throw new MazeEventError(`event #${seq} has an unknown type`);
    const dir = typeof e.dir === 'string' && DIRS.has(e.dir) ? e.dir : null;
    if (WITH_DIR.includes(type) && !dir) throw new MazeEventError(`event #${seq} (${type}) has no direction`);
    const reason = typeof e.reason === 'string' && REASONS[type]?.has(e.reason) ? e.reason : null;
    if (type === 'blocked' && !reason) throw new MazeEventError(`event #${seq} (blocked) does not say what blocked it`);
    const ball = readCell(e.ball);
    const maze = readCell(e.maze);
    if (!ball || !maze) throw new MazeEventError(`event #${seq} (${type}) does not say where Santa and the maze are`);
    const at = typeof e.at === 'number' && Number.isFinite(e.at) ? Math.min(e.at + skew, serverNow) : serverNow;
    return {
        seq,
        type,
        dir: WITH_DIR.includes(type) ? dir : null,
        input: typeof e.input === 'string' && INPUTS.has(e.input) ? e.input : null,
        reason,
        ballX: ball[0],
        ballY: ball[1],
        mazeX: maze[0],
        mazeY: maze[1],
        at: new Date(at),
    };
}

function readCell(value: unknown): [number, number] | null {
    const ok = (n: unknown) => Number.isInteger(n) && (n as number) >= -100 && (n as number) <= 100;
    return Array.isArray(value) && value.length === 2 && ok(value[0]) && ok(value[1]) ? [value[0], value[1]] : null;
}

/**
 * How a game was steered, kept on the game row: touch, mouse, pen or key, or "mixed" once more than one
 * was used. `current` is what is stored so far.
 */
export function steeringInput(current: string | null, events: MazeEventRow[]): string | null {
    let input = current;
    for (const event of events) {
        if (!STEERING.includes(event.type) || !event.input || event.input === 'button') continue;
        if (input === null) input = event.input;
        else if (input !== event.input) input = 'mixed';
    }
    return input;
}
