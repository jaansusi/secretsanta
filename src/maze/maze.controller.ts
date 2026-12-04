import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Post, Req, Res, UnauthorizedException } from '@nestjs/common';
import { Request, Response } from 'express';
import { SessionService } from 'src/auth/session.service';
import { AnalyticsService } from 'src/analytics/analytics.service';
import { User } from 'src/user/entities/user.entity';
import { EventLog, MazeRejection, MazeService } from './maze.service';

/** A save from the browser: the new part of the event log, and on a finish the path it claims to have solved with. */
type SaveBody = { moves?: unknown } & EventLog;

/**
 * The maze minigame's API (the game itself is a section of the main page, see views/partials/maze.hbs).
 * The browser plays on its own; every game is recorded: it starts on the first move and its actions are
 * saved as the agent plays. The server replays those actions through the rules on every save, and a
 * result counts only if they add up to it. A save that fails that check is refused and recorded.
 */
@Controller('labyrint')
export class MazeController {
    constructor(
        private readonly mazeService: MazeService,
        private readonly sessionService: SessionService,
        private readonly analyticsService: AnalyticsService,
    ) { }

    /** The maze lives on the main page now; old links and bookmarks land there with the maze open. */
    @Get()
    page(@Res() response: Response) {
        return response.redirect(303, '/#labyrint');
    }

    @Get('api/state')
    async state(@Req() request: Request) {
        const user = await this.requireUser(request);
        const [results, board] = await Promise.all([this.mazeService.myResults(user.id), this.mazeService.board(user.groupId, user.id)]);
        return { levels: this.mazeService.levels(), results, board };
    }

    @Post('api/games')
    @HttpCode(200)
    async start(@Req() request: Request, @Body() body: { level?: unknown }) {
        const user = await this.requireUser(request);
        const started = await this.mazeService.start(user.id, body?.level);
        await this.analyticsService.track('maze_start', request, { userId: user.id, meta: { level: body.level, gameId: started.gameId } });
        return started;
    }

    @Post('api/games/:id/progress')
    @HttpCode(200)
    async progress(@Req() request: Request, @Param('id', ParseIntPipe) id: number, @Body() body: SaveBody) {
        const user = await this.requireUser(request);
        return this.checked(request, user, id, 'progress', body, () => this.mazeService.progress(user.id, id, body ?? {}));
    }

    @Post('api/games/:id/finish')
    @HttpCode(200)
    async finish(@Req() request: Request, @Param('id', ParseIntPipe) id: number, @Body() body: SaveBody) {
        const user = await this.requireUser(request);
        const { attempt, improved } = await this.checked(request, user, id, 'finish', body, () => this.mazeService.finish(user.id, id, body?.moves, body ?? {}));
        await this.analyticsService.track('maze_complete', request, {
            userId: user.id,
            meta: { gameId: id, moves: attempt.moves, par: attempt.par },
        });
        const [results, board] = await Promise.all([this.mazeService.myResults(user.id), this.mazeService.board(user.groupId, user.id)]);
        return { attempt, improved, results, board };
    }

    /** The hidden cheat code; answers like finish so the page shows the usual win card. */
    @Post('api/games/:id/cheat')
    @HttpCode(200)
    async cheat(@Req() request: Request, @Param('id', ParseIntPipe) id: number, @Body() body: SaveBody) {
        const user = await this.requireUser(request);
        const { attempt, improved } = await this.checked(request, user, id, 'cheat', body, () => this.mazeService.cheat(user.id, id, body ?? {}));
        await this.analyticsService.track('maze_complete', request, {
            userId: user.id,
            meta: { gameId: id, moves: attempt.moves, par: attempt.par, cheat: true },
        });
        const [results, board] = await Promise.all([this.mazeService.myResults(user.id), this.mazeService.board(user.groupId, user.id)]);
        return { attempt, improved, results, board };
    }

    /**
     * Runs a save; one that fails the check (MazeRejection) is recorded for the organiser, with what
     * was sent and from what, before the player gets the refusal. Scripts are recorded too.
     */
    private async checked<T>(request: Request, user: User, gameId: number, action: string, body: SaveBody | undefined, save: () => Promise<T>): Promise<T> {
        try {
            return await save();
        } catch (err) {
            if (err instanceof MazeRejection) {
                await this.analyticsService.track('maze_rejected', request, {
                    userId: user.id,
                    includeBots: true,
                    meta: {
                        gameId,
                        action,
                        code: err.code,
                        message: err.detail,
                        moves: typeof body?.moves === 'string' ? body.moves.slice(0, 300) : null,
                        events: Array.isArray(body?.events) ? body.events.length : 0,
                        userAgent: String(request.headers['user-agent'] ?? '').slice(0, 300),
                    },
                });
            }
            throw err;
        }
    }

    private async requireUser(request: Request): Promise<User> {
        const user = await this.sessionService.getUser(request);
        if (!user) {
            throw new UnauthorizedException('Logi sisse oma koodi või Google kontoga.');
        }
        return user;
    }
}
