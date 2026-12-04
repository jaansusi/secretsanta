import { MazeEngine, MazeState, Move, ParsedLevel } from './maze-engine';

const MOVES: Move[] = ['U', 'D', 'L', 'R'];

/**
 * Breadth-first search: the shortest solution as a move string, or null if there is none. Server only:
 * the browser gets the rules (public/js/maze-engine.js) but not the answer.
 */
export function solveLevel(level: ParsedLevel): string | null {
    const key = (s: MazeState) => `${s.ox},${s.oy},${s.bx},${s.by}`;
    const queue: MazeState[] = [level.start];
    const seen = new Map<string, string>([[key(level.start), '']]);
    for (let head = 0; head < queue.length; head++) {
        const state = queue[head];
        const path = seen.get(key(state))!;
        if (MazeEngine.solved(level, state)) return path;
        for (const move of MOVES) {
            const result = MazeEngine.step(level, state, move);
            if (result.blocked) continue;
            const k = key(result.state);
            if (!seen.has(k)) {
                seen.set(k, path + move);
                queue.push(result.state);
            }
        }
    }
    return null;
}
