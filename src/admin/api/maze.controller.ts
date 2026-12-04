import { Body, Controller, Delete, Get, Param, ParseIntPipe, Put, UseGuards } from '@nestjs/common';
import { AdminGuard } from 'src/auth/admin.guard';
import { AdminContext, CurrentAdmin, CurrentAdminContext, CurrentGroupId } from 'src/auth/admin-session';
import { AnalyticsService, REPORT_TIME_ZONE } from 'src/analytics/analytics.service';
import { User } from 'src/user/entities/user.entity';
import { AuditService } from 'src/audit/audit.service';
import { MazeService } from 'src/maze/maze.service';
import { MazeAdminService } from 'src/maze/maze-admin.service';
import { readString } from './input';

/**
 * Admin side of the maze minigame: the leaderboard, every game with its actions and what the check says
 * about it, taking a game off the scoreboard, the data download and a reset (e.g. after testing).
 */
@Controller('api/admin/maze')
@UseGuards(AdminGuard)
export class MazeAdminController {
    constructor(
        private readonly mazeService: MazeService,
        private readonly mazeAdminService: MazeAdminService,
        private readonly auditService: AuditService,
        private readonly analyticsService: AnalyticsService,
    ) { }

    @Get()
    async summary(@CurrentGroupId() groupId: number) {
        const [summary, board] = await Promise.all([this.mazeAdminService.summary(groupId), this.mazeService.board(groupId, null, { detailed: true })]);
        return { ...summary, board };
    }

    /** Every game of the group (archived and disqualified ones too) and every save the server refused. */
    @Get('games')
    games(@CurrentGroupId() groupId: number) {
        return this.mazeAdminService.list(groupId);
    }

    @Get('games/:id')
    game(@CurrentGroupId() groupId: number, @Param('id', ParseIntPipe) id: number) {
        return this.mazeAdminService.detail(groupId, id);
    }

    /** Takes a finished game off the scoreboard. It is kept, with its actions, and can be put back. */
    @Put('games/:id/disqualification')
    async disqualify(@CurrentAdmin() admin: User, @CurrentGroupId() groupId: number, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
        const note = readString(body, 'note') ?? '';
        const game = await this.mazeAdminService.setDisqualified(groupId, id, note);
        await this.auditService.log(admin, {
            groupId,
            action: 'maze.disqualify',
            summary: `Took ${game.name}'s maze game #${game.id} (${game.moves} moves) off the scoreboard${note ? `: ${note}` : ''}`,
            entityType: 'participant',
            entityId: game.userId,
            details: { gameId: game.id, note },
        });
        return game;
    }

    @Delete('games/:id/disqualification')
    async reinstate(@CurrentAdmin() admin: User, @CurrentGroupId() groupId: number, @Param('id', ParseIntPipe) id: number) {
        const game = await this.mazeAdminService.setDisqualified(groupId, id, null);
        await this.auditService.log(admin, {
            groupId,
            action: 'maze.reinstate',
            summary: `Put ${game.name}'s maze game #${game.id} (${game.moves} moves) back on the scoreboard`,
            entityType: 'participant',
            entityId: game.userId,
            details: { gameId: game.id },
        });
        return game;
    }

    /**
     * Everything recorded about the maze in this group: all games (archived ones too) with their event logs,
     * and the maze analytics events (opened, started, finished, refused) with device details.
     */
    @Get('export')
    async export(@CurrentAdminContext() context: AdminContext) {
        const groupId = context.group.id;
        const [data, analytics] = await Promise.all([
            this.mazeAdminService.exportData(groupId),
            this.analyticsService.eventsOfTypes(groupId, ['maze_open', 'maze_start', 'maze_complete', 'maze_rejected']),
        ]);
        return {
            exportedAt: new Date(),
            timeZone: REPORT_TIME_ZONE,
            group: { id: groupId, name: context.group.name },
            ...data,
            analytics,
        };
    }

    /** Clears the scoreboard. The games are archived, not deleted (see MazeAdminService.reset). */
    @Delete()
    async reset(@CurrentAdmin() admin: User, @CurrentGroupId() groupId: number) {
        const archived = await this.mazeAdminService.reset(groupId);
        await this.auditService.log(admin, {
            groupId,
            action: 'maze.reset',
            summary: `Reset the maze scoreboard (${archived} games archived)`,
            details: { archived },
        });
        return { archived };
    }
}
