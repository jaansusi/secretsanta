import { Injectable, Logger } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/sequelize';
import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { Request } from 'express';
import { randomBytes } from 'crypto';
import { AnalyticsEvent } from './entities/analytics-event.entity';
import { EventType, VISIT_TYPES } from './event-types';
import { isBot, parseUserAgent } from './user-agent';
import { User } from 'src/user/entities/user.entity';

const VISITOR_COOKIE = 'santa_vid';
const VISITOR_COOKIE_MAX_AGE = 400 * 24 * 60 * 60 * 1000;

/** Days and hours in reports are counted in this time zone. */
export const REPORT_TIME_ZONE = process.env.ADMIN_TIME_ZONE || 'Europe/Tallinn';

export interface TrackOptions {
    userId?: number | null;
    /** Defaults to the participant's group; events without a participant have no group. */
    groupId?: number | null;
    meta?: Record<string, unknown>;
    /** Record the event even when the request looks automated (curl, scripts), which is otherwise ignored. */
    includeBots?: boolean;
}

export interface ReportRange {
    groupId: number;
    from: Date;
    to: Date;
    excludeAdmins: boolean;
}

export interface ParticipantActivity {
    userId: number;
    lastSeen: string | null;
    firstReveal: string | null;
    reveals: number;
    visits: number;
    briefingComplete: boolean;
    device: string | null;
}

@Injectable()
export class AnalyticsService {
    constructor(
        @InjectModel(AnalyticsEvent)
        private readonly eventRepository: typeof AnalyticsEvent,
        @InjectModel(User)
        private readonly userRepository: typeof User,
        @InjectConnection()
        private readonly sequelize: Sequelize,
        private readonly logger: Logger,
    ) { }

    /** Records an event. Never throws: analytics must not break the site. */
    public async track(type: EventType, request: Request | null, options: TrackOptions = {}): Promise<void> {
        try {
            const userAgent = request?.headers['user-agent'];
            if (request && !options.includeBots && isBot(userAgent)) {
                return;
            }
            const parsed = parseUserAgent(userAgent);
            const userId = options.userId ?? null;
            const groupId = options.groupId !== undefined ? options.groupId
                : userId ? (await this.userRepository.findByPk(userId, { attributes: ['groupId'] }))?.groupId ?? null : null;
            await this.eventRepository.create({
                type,
                userId,
                groupId,
                visitorId: request ? this.visitorId(request) : null,
                path: request ? request.path : null,
                device: parsed.device,
                browser: parsed.browser,
                os: parsed.os,
                meta: options.meta ?? null,
            });
        } catch (err) {
            this.logger.warn(`Could not record analytics event ${type}: ${err.message}`);
        }
    }

    /** Reads the anonymous visitor cookie, creating it on the response when missing. */
    private visitorId(request: Request): string | null {
        const existing = request.cookies?.[VISITOR_COOKIE];
        if (typeof existing === 'string' && /^[a-f0-9]{16,64}$/.test(existing)) {
            return existing;
        }
        const id = randomBytes(12).toString('hex');
        const response = request.res;
        if (response && !response.headersSent) {
            response.cookie(VISITOR_COOKIE, id, { maxAge: VISITOR_COOKIE_MAX_AGE, httpOnly: true, sameSite: 'lax' });
            // Later events in the same request reuse it.
            request.cookies = { ...(request.cookies ?? {}), [VISITOR_COOKIE]: id };
        }
        return id;
    }

    /** Per-participant activity of one group since a point in time (normally the group's latest draw). */
    public async participantActivity(groupId: number, since: Date | null): Promise<Map<number, ParticipantActivity>> {
        const rows = await this.sequelize.query<any>(`
            SELECT "userId",
                   MAX("createdAt") AS "lastSeen",
                   MIN("createdAt") FILTER (WHERE type = 'reveal') AS "firstReveal",
                   COUNT(*) FILTER (WHERE type = 'reveal')::int AS reveals,
                   COUNT(*) FILTER (WHERE type IN (:visitTypes))::int AS visits,
                   BOOL_OR(type = 'briefing_complete') AS "briefingComplete",
                   (ARRAY_AGG(device ORDER BY "createdAt" DESC))[1] AS device
            FROM analytics_event
            WHERE "groupId" = :groupId AND "userId" IS NOT NULL AND "createdAt" >= :since
            GROUP BY "userId"`, {
            replacements: { groupId, since: since ?? new Date(0), visitTypes: VISIT_TYPES },
            type: QueryTypes.SELECT,
        });
        const result = new Map<number, ParticipantActivity>();
        for (const row of rows) {
            result.set(row.userId, {
                userId: row.userId,
                lastSeen: row.lastSeen,
                firstReveal: row.firstReveal,
                reveals: row.reveals,
                visits: row.visits,
                briefingComplete: !!row.briefingComplete,
                device: row.device,
            });
        }
        return result;
    }

    /** Every event of the given types in one group, oldest first (for data downloads). */
    public async eventsOfTypes(groupId: number, types: EventType[]) {
        const events = await this.eventRepository.findAll({
            where: { groupId, type: types },
            attributes: ['id', 'type', 'userId', 'visitorId', 'device', 'browser', 'os', 'meta', 'createdAt'],
            order: [['createdAt', 'ASC'], ['id', 'ASC']],
            raw: true,
        });
        return events as unknown as Pick<AnalyticsEvent, 'id' | 'type' | 'userId' | 'visitorId' | 'device' | 'browser' | 'os' | 'meta' | 'createdAt'>[];
    }

    public async recentEvents(options: { groupId: number; limit: number; offset: number; type?: string; userId?: number }) {
        const where: string[] = ['e."groupId" = :groupId'];
        const replacements: Record<string, unknown> = { groupId: options.groupId, limit: options.limit, offset: options.offset };
        if (options.type) {
            where.push('e.type = :type');
            replacements.type = options.type;
        }
        if (options.userId) {
            where.push('e."userId" = :userId');
            replacements.userId = options.userId;
        }
        const whereSql = `WHERE ${where.join(' AND ')}`;
        const items = await this.sequelize.query<any>(`
            SELECT e.id, e.type, e."userId", u.name AS "userName", e.device, e.browser, e.os, e.path, e.meta, e."createdAt"
            FROM analytics_event e LEFT JOIN "user" u ON u.id = e."userId"
            ${whereSql}
            ORDER BY e."createdAt" DESC, e.id DESC
            LIMIT :limit OFFSET :offset`, { replacements, type: QueryTypes.SELECT });
        const [{ total }] = await this.sequelize.query<any>(
            `SELECT COUNT(*)::int AS total FROM analytics_event e ${whereSql}`,
            { replacements, type: QueryTypes.SELECT },
        );
        return { items, total };
    }

    /** Everything the analytics page shows, scoped to one date range. */
    public async report(range: ReportRange) {
        const replacements = {
            groupId: range.groupId,
            from: range.from,
            to: range.to,
            tz: REPORT_TIME_ZONE,
            visitTypes: VISIT_TYPES,
        };
        const scope = `"groupId" = :groupId AND "createdAt" >= :from AND "createdAt" < :to` +
            (range.excludeAdmins ? ` AND ("userId" IS NULL OR "userId" NOT IN (SELECT id FROM "user" WHERE "isAdmin" = true))` : '');
        const select = (sql: string): Promise<any[]> => this.sequelize.query<any>(sql, { replacements, type: QueryTypes.SELECT });

        const [byType, daily, hourly, devices, browsers, totals, participants, participantRows] = await Promise.all([
            select(`SELECT type, COUNT(*)::int AS count, COUNT(DISTINCT "userId")::int AS users
                    FROM analytics_event WHERE ${scope} GROUP BY type`),
            select(`SELECT to_char(("createdAt" AT TIME ZONE :tz)::date, 'YYYY-MM-DD') AS day,
                           COUNT(DISTINCT COALESCE("userId"::text, "visitorId")) FILTER (WHERE type IN (:visitTypes))::int AS visitors,
                           COUNT(*) FILTER (WHERE type = 'reveal')::int AS reveals
                    FROM analytics_event WHERE ${scope} GROUP BY 1 ORDER BY 1`),
            select(`SELECT EXTRACT(HOUR FROM "createdAt" AT TIME ZONE :tz)::int AS hour, COUNT(*)::int AS count
                    FROM analytics_event WHERE ${scope} AND type IN (:visitTypes) GROUP BY 1`),
            select(`SELECT device AS name, COUNT(DISTINCT COALESCE("userId"::text, "visitorId"))::int AS count
                    FROM analytics_event WHERE ${scope} AND type IN (:visitTypes) GROUP BY 1 ORDER BY 2 DESC`),
            select(`SELECT browser AS name, COUNT(DISTINCT COALESCE("userId"::text, "visitorId"))::int AS count
                    FROM analytics_event WHERE ${scope} AND type IN (:visitTypes) GROUP BY 1 ORDER BY 2 DESC`),
            select(`SELECT COUNT(DISTINCT COALESCE("userId"::text, "visitorId")) FILTER (WHERE type IN (:visitTypes))::int AS visitors,
                           COUNT(DISTINCT "userId") FILTER (WHERE type IN (:visitTypes))::int AS "participantsVisited",
                           COUNT(DISTINCT "userId") FILTER (WHERE type = 'reveal')::int AS "participantsRevealed",
                           COUNT(DISTINCT "userId") FILTER (WHERE type = 'briefing_complete')::int AS "participantsHeardSanta",
                           COUNT(*) FILTER (WHERE type IN (:visitTypes))::int AS visits
                    FROM analytics_event WHERE ${scope}`),
            select(`SELECT COUNT(*)::int AS count FROM "user" WHERE "groupId" = :groupId` + (range.excludeAdmins ? ` AND "isAdmin" = false` : '')),
            select(`SELECT u.id AS "userId", u.name,
                           COUNT(e.id) FILTER (WHERE e.type IN (:visitTypes))::int AS visits,
                           COUNT(e.id) FILTER (WHERE e.type = 'reveal')::int AS reveals,
                           BOOL_OR(e.type = 'briefing_complete') AS "heardSanta",
                           MIN(e."createdAt") FILTER (WHERE e.type = 'reveal') AS "firstReveal",
                           MAX(e."createdAt") AS "lastSeen",
                           (ARRAY_AGG(e.device ORDER BY e."createdAt" DESC) FILTER (WHERE e.id IS NOT NULL))[1] AS device
                    FROM "user" u
                    LEFT JOIN analytics_event e ON e."userId" = u.id AND e."createdAt" >= :from AND e."createdAt" < :to
                    WHERE u."groupId" = :groupId ${range.excludeAdmins ? 'AND u."isAdmin" = false' : ''}
                    GROUP BY u.id, u.name ORDER BY u.name`),
        ]);

        return {
            range: { from: range.from.toISOString(), to: range.to.toISOString(), timeZone: REPORT_TIME_ZONE },
            totals: { ...totals[0], participants: participants[0].count },
            byType,
            daily: this.fillDays(daily, range),
            hourly: Array.from({ length: 24 }, (_, hour) => ({ hour, count: hourly.find((row: any) => row.hour === hour)?.count ?? 0 })),
            devices,
            browsers,
            participants: participantRows.map((row: any) => ({ ...row, heardSanta: !!row.heardSanta })),
        };
    }

    /** Adds the days without any events, so a chart's x-axis is continuous. */
    private fillDays(rows: any[], range: ReportRange) {
        const byDay = new Map(rows.map(row => [row.day, row]));
        const days: { day: string; visitors: number; reveals: number }[] = [];
        const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: REPORT_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
        const seen = new Set<string>();
        for (let t = range.from.getTime(); t < range.to.getTime(); t += 60 * 60 * 1000) {
            const day = formatter.format(new Date(t));
            if (seen.has(day)) continue;
            seen.add(day);
            const row = byDay.get(day);
            days.push({ day, visitors: row?.visitors ?? 0, reveals: row?.reveals ?? 0 });
        }
        return days;
    }
}
