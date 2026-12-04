import { MazeEngine, MazeState, Move, ParsedLevel } from './maze-engine';
import type { MazeEventType } from './maze-events';

/**
 * Hidden cheat: swiping (or pressing) up, up, down, down, left, right, left, right finishes the game
 * with CHEAT_MOVES moves. Nothing in the participant UI mentions it; the admin panel flags such games.
 */
export const CHEAT_CODE = 'UUDDLRLR';
export const CHEAT_MOVES = 67;

/** The part of a recorded action (maze_game_event) that the rules care about. */
export interface LogEvent {
    seq: number;
    type: MazeEventType;
    dir: string | null;
    reason: string | null;
    ballX: number | null;
    ballY: number | null;
    mazeX: number | null;
    mazeY: number | null;
}

export type ReplayEnd = 'solved' | 'cheat' | 'restarted';

/** Why an action log cannot have come from a real game: the first action that breaks the rules. */
export interface ReplayProblem {
    seq: number;
    code: string;
    message: string;
}

export interface ReplayStep {
    seq: number;
    /** Where everything is after this action. */
    state: MazeState;
    /** Moves on the path after this action (undone moves are off it). */
    pathLength: number;
}

export interface ReplayResult {
    /** Null when every action is possible, in order, from the start of the level. */
    problem: ReplayProblem | null;
    /** The path the actions add up to (up to the problem, if there is one). */
    path: string;
    /** Moves made, including ones taken back later. */
    actions: number;
    ended: ReplayEnd | null;
    state: MazeState;
    /** One per action that checked out, in order. */
    steps: ReplayStep[];
}

const DIRS = new Set(['U', 'D', 'L', 'R']);

/**
 * Plays a game's whole action log through the rules, from the start of the level: every move must be
 * possible, every wall hit must really be one, an undo must take back the move before it, the positions
 * the browser reported must be the ones the rules give, and nothing may follow the end of the game.
 * This is what makes a submitted result count: the path is what these actions add up to, not what
 * the browser says it is.
 */
export function replayLog(level: ParsedLevel, events: LogEvent[]): ReplayResult {
    let state = level.start;
    const history: MazeState[] = [];
    let path = '';
    let actions = 0;
    // Every swipe since the game was (re)opened, wall hits included: what the cheat code is read from.
    let swipes = '';
    let ended: ReplayEnd | null = null;
    const steps: ReplayStep[] = [];

    const apply = (event: LogEvent, index: number): [string, string] | null => {
        if (event.seq !== index) {
            return ['gap', `expected action #${index} but got #${event.seq}: the log has a hole or does not start at the beginning`];
        }
        if (ended) return ['after-end', `"${event.type}" after the game had ended (${ended})`];
        const atDoor = MazeEngine.solved(level, state);
        if (atDoor && event.type !== 'solve') return ['after-door', `"${event.type}" after Santa had reached the chimney`];
        const dir = event.dir;
        const needsDir = event.type === 'move' || event.type === 'blocked' || event.type === 'cheat';
        if (needsDir && (!dir || !DIRS.has(dir))) return ['bad-event', `"${event.type}" without a direction`];
        switch (event.type) {
            case 'move': {
                const result = MazeEngine.step(level, state, dir as Move);
                if (result.blocked) return ['impossible-move', `move ${dir} is not possible here (${result.blocked === 'edge' ? 'the maze would leave the board' : 'Santa would be pushed off the board'})`];
                history.push(state);
                state = result.state;
                path += dir;
                actions++;
                swipes += dir;
                break;
            }
            case 'blocked': {
                const result = MazeEngine.step(level, state, dir as Move);
                if (!result.blocked) return ['not-blocked', `claims move ${dir} was blocked, but it is possible here`];
                if (event.reason !== result.blocked) return ['wrong-block', `claims move ${dir} was blocked by "${event.reason}", but it is blocked by "${result.blocked}"`];
                swipes += dir;
                break;
            }
            case 'undo': {
                if (!path) return ['nothing-to-undo', 'undo with no move to take back'];
                if (dir && dir !== path[path.length - 1]) return ['wrong-undo', `undo of ${dir}, but the last move was ${path[path.length - 1]}`];
                state = history.pop()!;
                path = path.slice(0, -1);
                break;
            }
            case 'resume':
                swipes = '';
                break;
            case 'away':
            case 'back':
                break;
            case 'restart':
                ended = 'restarted';
                break;
            case 'cheat': {
                const code = (swipes + dir).slice(-CHEAT_CODE.length);
                if (code !== CHEAT_CODE) return ['no-code', `cheat code claimed, but the last swipes were ${code || 'none'}`];
                ended = 'cheat';
                break;
            }
            case 'solve':
                if (!atDoor) return ['not-solved', 'claims the level was solved, but Santa is not in the chimney'];
                ended = 'solved';
                break;
            default:
                return ['bad-event', `unknown action "${String(event.type)}"`];
        }
        if (event.ballX !== null || event.ballY !== null || event.mazeX !== null || event.mazeY !== null) {
            if (event.ballX !== state.bx || event.ballY !== state.by || event.mazeX !== state.ox || event.mazeY !== state.oy) {
                return ['position', `reports Santa at (${event.ballX}, ${event.ballY}) and the maze at (${event.mazeX}, ${event.mazeY}), `
                    + `but the rules put them at (${state.bx}, ${state.by}) and (${state.ox}, ${state.oy})`];
            }
        }
        return null;
    };

    let problem: ReplayProblem | null = null;
    for (let index = 0; index < events.length; index++) {
        const failed = apply(events[index], index);
        if (failed) {
            problem = { seq: events[index].seq, code: failed[0], message: failed[1] };
            break;
        }
        steps.push({ seq: events[index].seq, state, pathLength: path.length });
    }
    return { problem, path, actions, ended, state, steps };
}
