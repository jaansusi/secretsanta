import { MazeEngine, LevelDefinition } from './maze-engine';
import { LEVELS } from './levels';
import { rankBoard, BestResult, summarizeGames, tiedOnMoves, GameRow } from './maze-board';
import { MAX_EVENTS_PER_SAVE, MazeEventError, MazeEventType, readEvents, steeringInput } from './maze-events';
import { solveLevel } from './maze-solver';
import { CHEAT_CODE, LogEvent, replayLog } from './maze-replay';
import { AuditedGame, AuditEvent, auditGame } from './maze-audit';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// A 3x3 box in a 5x5 world: one wall on the right edge of the middle cell, one on the bottom edge of
// the top-middle cell.
const small: LevelDefinition = {
    id: 99,
    name: 'test',
    world: [5, 5],
    mazeAt: [1, 1],
    ball: [2, 2],
    door: [4, 2],
    maze: [
        '+-+-+-+',
        '|     |',
        '+ +-+ +',
        '|   | |',
        '+ + + +',
        '|     |',
        '+-+-+-+',
    ],
};

describe('maze engine', () => {
    const level = MazeEngine.parseLevel(small);

    it('moves the maze and leaves the ball when no wall touches it', () => {
        expect(MazeEngine.step(level, level.start, 'R')).toEqual({ state: { ox: 2, oy: 1, bx: 2, by: 2 }, pushed: false });
    });

    it('pushes the ball with a wall moving into its cell', () => {
        // Moving left: the wall on the ball's right edge moves into it.
        expect(MazeEngine.step(level, level.start, 'L')).toEqual({ state: { ox: 0, oy: 1, bx: 1, by: 2 }, pushed: true });
        // Moving down: the wall on the ball's top edge moves into it.
        expect(MazeEngine.step(level, level.start, 'D')).toEqual({ state: { ox: 1, oy: 2, bx: 2, by: 3 }, pushed: true });
    });

    it('keeps the maze in the world and the ball on the board', () => {
        const atEdge = { ox: 2, oy: 1, bx: 2, by: 2 };
        expect(MazeEngine.step(level, atEdge, 'R')).toEqual({ blocked: 'edge' });
        // The maze already touches the left edge of the world: it cannot move further left.
        const wallRight: LevelDefinition = { ...small, mazeAt: [0, 1], ball: [0, 2], maze: ['+-+-+-+', '|     |', '+ + + +', '| |   |', '+ + + +', '|     |', '+-+-+-+'] };
        const l2 = MazeEngine.parseLevel(wallRight);
        expect(MazeEngine.step(l2, l2.start, 'L')).toEqual({ blocked: 'edge' });
    });

    it('pushes a ball that sits outside the box when the outer wall comes at it', () => {
        const outside = { ox: 1, oy: 1, bx: 0, by: 2 };
        expect(MazeEngine.step(level, outside, 'L')).toEqual({ blocked: 'ball' });
        const outsideRight = { ox: 0, oy: 1, bx: 3, by: 2 };
        expect(MazeEngine.step(level, outsideRight, 'R')).toEqual({ state: { ox: 1, oy: 1, bx: 4, by: 2 }, pushed: true });
    });

    it('replays only real solutions', () => {
        const solution = solveLevel(level)!;
        expect(solution).not.toBeNull();
        expect(MazeEngine.replay(level, solution).ok).toBe(true);
        expect(MazeEngine.replay(level, solution.slice(0, -1)).ok).toBe(false);
        expect(MazeEngine.replay(level, solution + 'U').ok).toBe(false);   // moves after reaching the door
    });

    it('does not hand the solver to the browser', () => {
        expect(readFileSync(join(__dirname, '..', '..', 'public', 'js', 'maze-engine.js'), 'utf8')).not.toMatch(/solve\s*[:(]|function solve\b/);
    });

    it('rejects malformed levels', () => {
        expect(() => MazeEngine.parseLevel({ ...small, maze: ['+-+', '|'] })).toThrow();
        expect(() => MazeEngine.parseLevel({ ...small, mazeAt: [3, 3] })).toThrow();
    });

    it('gives stars by distance from the shortest solution', () => {
        // 3 at the target, 2 up to ceil(1.5 x target) = 14, 1 beyond that.
        expect([9, 13, 14, 15, 40].map(moves => MazeEngine.stars(moves, 9))).toEqual([3, 2, 2, 1, 1]);
    });
});

describe('shipped levels', () => {
    it('are solvable and start with the door outside the maze box', () => {
        expect(LEVELS.map(level => level.par)).toEqual([44]);
        expect(new Set(LEVELS.map(level => level.definition.id)).size).toBe(LEVELS.length);
        for (const { parsed } of LEVELS) {
            const { ox, oy } = parsed.start;
            const inBox = parsed.door.x >= ox && parsed.door.x < ox + parsed.box.w && parsed.door.y >= oy && parsed.door.y < oy + parsed.box.h;
            expect(inBox).toBe(false);
        }
    });
});

describe('rankBoard', () => {
    const t = (minute: number) => new Date(Date.UTC(2026, 11, 1, 12, minute));
    const r = (userId: number, level: number, moves: number, minute: number, firstMinute = minute, durationMs = 60_000): BestResult =>
        ({ userId, level, moves, stars: 3, durationMs, completedAt: t(minute), firstCompletedAt: t(firstMinute) });

    it('ranks by levels finished, then total moves, then who got there first', () => {
        const { rows } = rankBoard([
            r(1, 1, 5, 1), r(1, 2, 9, 2),             // 2 levels, 14 moves
            r(2, 1, 6, 3), r(2, 2, 9, 4),             // 2 levels, 15 moves
            r(3, 1, 5, 5), r(3, 2, 10, 6), r(3, 3, 13, 7), // 3 levels
            r(4, 1, 5, 8), r(4, 2, 9, 9),             // same as user 1, later
        ], 4);
        expect(rows.map(row => [row.userId, row.rank])).toEqual([[3, 1], [1, 2], [4, 2], [2, 4]]);
    });

    it('breaks a tie in moves by time, and shares the rank only when both are equal', () => {
        const { rows } = rankBoard([
            r(1, 1, 44, 1, 1, 300_000),   // same moves, slower
            r(2, 1, 44, 2, 2, 120_000),   // same moves, faster: ahead although later
            r(3, 1, 44, 3, 3, 120_000),   // same moves and time as user 2: shared rank
            r(4, 1, 50, 0, 0, 10_000),    // more moves: time does not help
        ], 1);
        expect(rows.map(row => [row.userId, row.rank])).toEqual([[2, 1], [3, 1], [1, 3], [4, 4]]);
    });

    it('names the first agent to finish every level, even if others improve later', () => {
        const { firstFinisherId } = rankBoard([
            r(1, 1, 5, 50, 1), r(1, 2, 9, 51, 2),     // finished both by minute 2, improved later
            r(2, 1, 5, 3), r(2, 2, 9, 4),
        ], 2);
        expect(firstFinisherId).toBe(1);
        expect(rankBoard([r(1, 1, 5, 1)], 2).firstFinisherId).toBeNull();
    });
});

describe('summarizeGames', () => {
    const t = (minute: number) => new Date(Date.UTC(2026, 11, 1, 12, minute));
    const g = (userId: number, status: 'playing' | 'finished', moveCount: number, minute: number, level = 1, durationMs: number | null = null): GameRow => ({
        userId, level, status, moveCount, startedAt: t(minute - 1), finishedAt: status === 'finished' ? t(minute) : null, durationMs, updatedAt: t(minute),
    });
    const starsFor = (level: number, moves: number) => (level === 1 ? (moves <= 44 ? 3 : 1) : null);

    it("keeps each agent's best finished game per level and counts every game", () => {
        const { best, stats } = summarizeGames([
            g(1, 'finished', 60, 1),
            g(1, 'playing', 12, 2),
            g(1, 'finished', 50, 3),
            g(1, 'finished', 50, 4),          // same moves, later: not the best
            g(2, 'playing', 7, 5),
            g(2, 'playing', 20, 6),           // latest unfinished game
            g(3, 'finished', 44, 7, 9),       // unknown level: ignored entirely
        ], starsFor);
        // No recorded duration: falls back to finishedAt - startedAt (one minute here).
        expect(best).toEqual([{ userId: 1, level: 1, moves: 50, stars: 1, durationMs: 60_000, completedAt: t(3), firstCompletedAt: t(1) }]);
        expect(stats.get(1)).toEqual({ games: 4, finished: 3, lastPlayedAt: t(4), latestUnfinishedMoves: 12, cheats: 0, disqualified: 0 });
        expect(stats.get(2)).toEqual({ games: 2, finished: 0, lastPlayedAt: t(6), latestUnfinishedMoves: 20, cheats: 0, disqualified: 0 });
        expect(stats.has(3)).toBe(false);
    });

    it('counts games finished with the cheat code like any game, and flags them for the admin', () => {
        const cheated = { ...g(1, 'finished', 67, 2), cheat: true };
        const { best, stats } = summarizeGames([g(1, 'finished', 80, 1), cheated], starsFor);
        expect(best[0]).toMatchObject({ moves: 67 });
        expect(stats.get(1)).toMatchObject({ finished: 2, cheats: 1 });
    });

    it('keeps a disqualified game as played, but never as a result', () => {
        const banned = { ...g(1, 'finished', 44, 2), id: 7, disqualified: true };
        const { best, stats } = summarizeGames([{ ...g(1, 'finished', 60, 1), id: 6 }, banned, { ...g(2, 'finished', 44, 3), id: 8, disqualified: true }], starsFor);
        // Agent 1 falls back to their next best game; agent 2 has no result left.
        expect(best).toHaveLength(1);
        expect(best[0]).toMatchObject({ gameId: 6, userId: 1, moves: 60 });
        expect(stats.get(1)).toMatchObject({ games: 2, finished: 1, disqualified: 1 });
        expect(stats.get(2)).toMatchObject({ games: 1, finished: 0, disqualified: 1, latestUnfinishedMoves: null });
    });

    it('prefers the faster game when two have the same moves', () => {
        const { best } = summarizeGames([g(1, 'finished', 44, 1, 1, 200_000), g(1, 'finished', 44, 5, 1, 90_000), g(1, 'finished', 44, 9, 1, 150_000)], starsFor);
        expect(best[0]).toMatchObject({ moves: 44, durationMs: 90_000, completedAt: t(5), firstCompletedAt: t(1) });
    });

    it('keeps the first finish time when a later game improves the result', () => {
        const { best } = summarizeGames([g(1, 'finished', 70, 1), g(1, 'finished', 44, 9)], starsFor);
        expect(best[0]).toMatchObject({ moves: 44, stars: 3, completedAt: t(9), firstCompletedAt: t(1) });
    });
});

describe('maze event log', () => {
    const now = 1_800_000_000_000;

    it('reads events and moves their times onto the server clock', () => {
        // The browser's clock is 5 s behind the server's.
        const rows = readEvents([
            { seq: 0, type: 'move', dir: 'U', input: 'touch', at: now - 5000 - 1000, ball: [1, 2], maze: [0, 1] },
            { seq: 1, type: 'blocked', dir: 'L', input: 'touch', reason: 'edge', at: now - 5000 - 500, ball: [1, 2], maze: [0, 1] },
        ], now - 5000, now);
        expect(rows).toEqual([
            { seq: 0, type: 'move', dir: 'U', input: 'touch', reason: null, ballX: 1, ballY: 2, mazeX: 0, mazeY: 1, at: new Date(now - 1000) },
            { seq: 1, type: 'blocked', dir: 'L', input: 'touch', reason: 'edge', ballX: 1, ballY: 2, mazeX: 0, mazeY: 1, at: new Date(now - 500) },
        ]);
    });

    it('refuses a save with an event that makes no sense', () => {
        const ok = { seq: 0, type: 'move', dir: 'U', input: 'touch', at: now, ball: [1, 2], maze: [0, 1] };
        const refuses = (events: unknown) => expect(() => readEvents(events, now, now)).toThrow(MazeEventError);
        expect(readEvents([ok], now, now)).toHaveLength(1);
        refuses('move');
        refuses([{ ...ok, type: 'teleport' }]);
        refuses([{ ...ok, seq: -1 }]);
        refuses([{ ...ok, dir: 'X' }]);
        refuses([{ ...ok, ball: [1] }]);
        refuses([{ ...ok, maze: undefined }]);
        refuses([{ ...ok, type: 'blocked', reason: 'because' }]);
        refuses([ok, { ...ok, type: 'undo' }]);   // same number twice
        refuses(Array.from({ length: MAX_EVENTS_PER_SAVE + 1 }, (_, seq) => ({ ...ok, seq })));
        // How it was steered and when are descriptive: read forgivingly, and put in order.
        const rows = readEvents([{ ...ok, seq: 1, input: 'telepathy', at: now + 99_999 }, ok], now, now);
        expect(rows.map(row => row.seq)).toEqual([0, 1]);
        expect(rows[1]).toMatchObject({ input: null, at: new Date(now) });
        expect(readEvents(undefined, undefined, now)).toEqual([]);
    });

    it('sums up how a game was steered', () => {
        const rows = (inputs: string[]) => readEvents(inputs.map((input, seq) => ({ seq, type: seq % 2 ? 'blocked' : 'move', dir: 'U', reason: 'edge', ball: [0, 0], maze: [0, 0], input, at: now })), now, now);
        expect(steeringInput(null, rows(['touch', 'touch']))).toBe('touch');
        expect(steeringInput('touch', rows(['key']))).toBe('mixed');
        expect(steeringInput(null, [])).toBeNull();
        // Undo buttons do not say how the bauble was moved.
        expect(steeringInput(null, readEvents([{ seq: 0, type: 'undo', dir: 'U', ball: [0, 0], maze: [0, 0], input: 'button', at: now }], now, now))).toBeNull();
    });
});

describe('tiedOnMoves', () => {
    it('picks out the agents whose moves someone else matched', () => {
        const rows = [
            { userId: 1, levelsDone: 1, totalMoves: 44 },
            { userId: 2, levelsDone: 1, totalMoves: 44 },
            { userId: 3, levelsDone: 1, totalMoves: 50 },
            { userId: 4, levelsDone: 2, totalMoves: 50 },   // same moves, more levels: not a tie
        ];
        expect([...tiedOnMoves(rows)].sort()).toEqual([1, 2]);
        expect(tiedOnMoves([{ userId: 1, levelsDone: 1, totalMoves: 44 }]).size).toBe(0);
    });
});

/**
 * Builds the action log the browser would record for a list of actions on a level: a move letter (logged
 * as a move, or as a wall hit when it is not possible), 'undo', or any other event type. `gapMs` spaces them out.
 */
function record(def: LevelDefinition, actions: string[], { gapMs = 400, start = 1_800_000_000_000 }: { gapMs?: number | ((index: number) => number); start?: number } = {}): AuditEvent[] {
    const level = MazeEngine.parseLevel(def);
    let state = level.start;
    const history = [state];
    let path = '';
    let at = start;
    return actions.map((action, seq) => {
        let type = action as MazeEventType;
        let dir: string | null = null;
        let reason: string | null = null;
        if ('UDLR'.includes(action)) {
            const result = MazeEngine.step(level, state, action as 'U');
            dir = action;
            type = result.blocked ? 'blocked' : 'move';
            if (result.blocked) {
                reason = result.blocked;
            } else {
                history.push(result.state);
                state = result.state;
                path += action;
            }
        } else if (action === 'undo') {
            dir = path.slice(-1) || 'U';
            if (history.length > 1) history.pop();
            state = history[history.length - 1];
            path = path.slice(0, -1);
        }
        at += seq ? (typeof gapMs === 'function' ? gapMs(seq) : gapMs) : 0;
        return { seq, type, dir, reason, ballX: state.bx, ballY: state.by, mazeX: state.ox, mazeY: state.oy, at: new Date(at), createdAt: new Date(at) };
    });
}

describe('replaying a game from its actions', () => {
    const level = MazeEngine.parseLevel(small);
    const solution = solveLevel(level)!;
    const honest = () => record(small, [...solution, 'solve']);

    it('accepts a game as it is played, undo and wall hits included', () => {
        // Into the wall, a move and its undo, a pause, then the solution.
        const log = record(small, ['R', 'R', 'undo', 'away', 'back', 'resume', ...solution, 'solve']);
        expect(log[1].type).toBe('blocked');
        const replay = replayLog(level, log);
        expect(replay.problem).toBeNull();
        expect(replay).toMatchObject({ path: solution, actions: solution.length + 1, ended: 'solved' });
        expect(replay.steps).toHaveLength(log.length);
    });

    it('gives the path the actions add up to, whatever the browser claims', () => {
        const log = record(small, ['R', 'undo', 'L']);
        expect(replayLog(level, log)).toMatchObject({ problem: null, path: 'L', actions: 2, ended: null });
    });

    const problemOf = (events: LogEvent[]) => replayLog(level, events).problem?.code;
    const edit = (log: AuditEvent[], seq: number, changes: Partial<AuditEvent>) => log.map(event => (event.seq === seq ? { ...event, ...changes } : event));

    it('refuses a log that does not start at the beginning or has a hole', () => {
        expect(problemOf(honest().slice(1))).toBe('gap');
        expect(problemOf(honest().filter(event => event.seq !== 2))).toBe('gap');
    });

    it('refuses moves the rules do not allow', () => {
        // Four moves right: the maze box leaves the 5x5 world on the second.
        const walk = 'RRRR'.split('').map((dir, seq) => ({ seq, type: 'move' as const, dir, reason: null, ballX: null, ballY: null, mazeX: null, mazeY: null }));
        expect(replayLog(level, walk).problem).toMatchObject({ seq: 1, code: 'impossible-move' });
        // A wall hit that was no wall hit.
        expect(problemOf([{ ...walk[0], type: 'blocked', reason: 'edge' }])).toBe('not-blocked');
    });

    it('refuses positions that are not where the rules put Santa and the maze', () => {
        expect(problemOf(edit(honest(), 0, { ballX: level.door.x, ballY: level.door.y }))).toBe('position');
    });

    it('refuses a solve that is not one, and anything after the end', () => {
        expect(problemOf(record(small, [solution[0], 'solve']))).toBe('not-solved');
        expect(problemOf(record(small, [...solution, 'solve', 'away']))).toBe('after-end');
        // Reaching the chimney ends the game: the next action can only be the solve.
        expect(problemOf(record(small, [...solution, 'away']))).toBe('after-door');
        expect(problemOf(record(small, ['undo']))).toBe('nothing-to-undo');
    });

    it('accepts the cheat code only when it was really swiped', () => {
        const code = CHEAT_CODE.split('');
        const swiped = record(small, [...code.slice(0, -1), 'cheat']).map(event => (event.type === 'cheat' ? { ...event, dir: code[code.length - 1] } : event));
        expect(replayLog(level, swiped)).toMatchObject({ problem: null, ended: 'cheat' });
        expect(problemOf(record(small, ['cheat']).map(event => ({ ...event, dir: 'R' })))).toBe('no-code');
        // Reopening the game starts the code over.
        const reopened = record(small, [...code.slice(0, 4), 'resume', ...code.slice(4, -1), 'cheat']).map(event => (event.type === 'cheat' ? { ...event, dir: 'R' } : event));
        expect(problemOf(reopened)).toBe('no-code');
    });
});

describe('auditing a recorded game', () => {
    const level = MazeEngine.parseLevel(small);
    const solution = solveLevel(level)!;
    const par = solution.length;
    // A longer honest game: wander back and forth before solving, with a person's uneven rhythm.
    const wander = Array.from({ length: 8 }, () => ['R', 'undo']).flat();
    const human = (index: number) => 250 + ((index * 137) % 400);
    const game = (events: AuditEvent[], changes: Partial<AuditedGame> = {}): AuditedGame => {
        const startedAt = events[0]?.at ?? new Date(1_800_000_000_000);
        const finishedAt = events[events.length - 1]?.at ?? new Date(startedAt.getTime() + 60_000);
        // Recorded as the server records it: the path is what the actions add up to.
        const moves = replayLog(level, events).path;
        return { status: 'finished', cheat: false, endReason: 'solved', moves, moveCount: moves.length, startedAt, finishedAt, durationMs: finishedAt.getTime() - startedAt.getTime(), ...changes };
    };
    const codes = (events: AuditEvent[], changes: Partial<AuditedGame> = {}) => auditGame(level, par, game(events, changes), events).flags.map(flag => flag.code);

    it('verifies an honest game and counts what happened in it', () => {
        const events = record(small, [...wander, ...solution, 'solve'], { gapMs: human });
        const audit = auditGame(level, par, game(events), events);
        expect(audit).toMatchObject({ verification: 'verified', problem: null, flags: [] });
        expect(audit.stats).toMatchObject({ events: events.length, undos: 8, wallHits: 0, pauses: 0 });
    });

    it('flags a finished game with no action log, or one whose log does not give its result', () => {
        expect(auditGame(level, par, game([]), [])).toMatchObject({ verification: 'no-log', flags: [{ code: 'unverified', level: 'bad' }] });
        const events = record(small, [...wander, ...solution, 'solve'], { gapMs: human });
        // The recorded path is not the one the actions add up to.
        const audit = auditGame(level, par, game(events, { moves: solution + 'U' }), events);
        expect(audit).toMatchObject({ verification: 'failed', flags: [{ code: 'unverified' }] });
        // An unfinished game with a consistent log is fine, and never flagged.
        const open = record(small, ['R'], { gapMs: human });
        expect(auditGame(level, par, { ...game(open), status: 'playing', endReason: null, moves: 'R', moveCount: 1, finishedAt: null, durationMs: null }, open))
            .toMatchObject({ verification: 'verified', flags: [] });
    });

    it('flags moves no hand makes: too fast, or evenly spaced', () => {
        // Right and back left, eight times over, then the solution.
        const actions = [...Array.from({ length: 8 }, () => ['R', 'L']).flat(), ...solution, 'solve'];
        expect(codes(record(small, actions, { gapMs: 20 }))).toEqual(expect.arrayContaining(['fast', 'even-timing']));
        expect(codes(record(small, actions, { gapMs: 300 }))).toEqual(['even-timing']);
        expect(codes(record(small, actions, { gapMs: human }))).toEqual([]);
    });

    it('does not mistake a held key for a script', () => {
        // Human moves, but after each of the first ten a key held against the edge: a burst of wall hits 30 ms apart.
        const held = Array.from({ length: 10 }, () => ['R', 'R', 'R', 'R', 'R', 'R', 'L']).flat();
        const events = record(small, [...held, ...solution, 'solve'], { gapMs: human });
        let at = events[0].at.getTime();
        const timed = events.map((event, index) => {
            at += index ? (event.type === 'blocked' ? 30 : human(index)) : 0;
            return { ...event, at: new Date(at), createdAt: new Date(at) };
        });
        expect(timed.filter(event => event.type === 'blocked').length).toBeGreaterThan(40);
        expect(auditGame(level, par, game(timed), timed).flags).toEqual([]);
    });

    it('flags a time that leaves out play the server never saw', () => {
        const events = record(small, [...wander, ...solution, 'solve'], { gapMs: human });
        const finishedAt = events[events.length - 1].at;
        // The game reached the server two seconds before the end.
        const startedAt = new Date(finishedAt.getTime() - 2000);
        expect(codes(events, { startedAt, finishedAt, durationMs: 2000 })).toContain('short-time');
        // Counted from the first action, as new games are: nothing to flag.
        expect(codes(events, { startedAt, finishedAt, durationMs: finishedAt.getTime() - events[0].at.getTime() })).not.toContain('short-time');
    });

    it('points out the shortest solution played without a single correction', () => {
        expect(codes(record(small, [...solution, 'solve'], { gapMs: human }))).toEqual(['perfect']);
        expect(codes(record(small, [...solution, 'solve'], { gapMs: human }), { cheat: true, endReason: 'cheat' })).toContain('cheat-code');
    });
});
