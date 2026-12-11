import { and, desc, eq, gte, lte } from 'drizzle-orm';
import { z } from 'zod';
import { requireAuth } from '../auth/clerk.js';
import { getCachedJson, setCachedJson } from '../cache/redis.js';
import { db } from '../db/index.js';
import { likes, listeningHistory, tracks, users } from '../db/schema.js';
import { searchUnifiedTracks } from '../services/sourceManager.js';
function resolvePeriodStart(period) {
    const now = Date.now();
    const day = 86_400_000;
    if (period === '7d')
        return new Date(now - 7 * day);
    if (period === '30d')
        return new Date(now - 30 * day);
    if (period === '90d')
        return new Date(now - 90 * day);
    if (period === '1y')
        return new Date(now - 365 * day);
    return null;
}
export async function wrappedRoutes(app) {
    app.get('/me/wrapped', { preHandler: [requireAuth] }, async (request, reply) => {
        const parsed = z
            .object({
            period: z.enum(['7d', '30d', '90d', '1y', 'all']).default('all'),
            from: z.string().datetime().optional(),
            to: z.string().datetime().optional(),
        })
            .safeParse(request.query);
        if (!parsed.success)
            return reply.status(400).send({ error: parsed.error.flatten() });
        const userId = request.authUser.id;
        const cacheKey = `wrapped:${userId}:${parsed.data.period}:${parsed.data.from ?? ''}:${parsed.data.to ?? ''}`;
        const cached = await getCachedJson(cacheKey);
        if (cached)
            return reply.send({ wrapped: cached });
        const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
        const conditions = [eq(listeningHistory.userId, userId)];
        const fromDate = parsed.data.from
            ? new Date(parsed.data.from)
            : resolvePeriodStart(parsed.data.period);
        if (fromDate)
            conditions.push(gte(listeningHistory.listenedAt, fromDate));
        if (parsed.data.to)
            conditions.push(lte(listeningHistory.listenedAt, new Date(parsed.data.to)));
        const events = await db
            .select({
            trackId: listeningHistory.trackId,
            playedMs: listeningHistory.playedMs,
            skipped: listeningHistory.skipped,
            genres: listeningHistory.genres,
            artists: listeningHistory.artists,
            deviceType: listeningHistory.deviceType,
            listenedAt: listeningHistory.listenedAt,
            trackTitle: tracks.title,
            trackCover: tracks.coverUrl,
        })
            .from(listeningHistory)
            .innerJoin(tracks, eq(listeningHistory.trackId, tracks.id))
            .where(and(...conditions))
            .orderBy(desc(listeningHistory.listenedAt));
        let totalPlayedMs = 0;
        let skippedCount = 0;
        const trackCounts = new Map();
        const artistCounts = new Map();
        const genreCounts = new Map();
        const deviceCounts = new Map();
        const hourCounts = new Array(24).fill(0);
        const activeDays = new Set();
        for (const ev of events) {
            totalPlayedMs += ev.playedMs;
            if (ev.skipped)
                skippedCount++;
            const tPrev = trackCounts.get(ev.trackId) ?? {
                title: ev.trackTitle,
                coverUrl: ev.trackCover,
                plays: 0,
                ms: 0,
            };
            tPrev.plays++;
            tPrev.ms += ev.playedMs;
            trackCounts.set(ev.trackId, tPrev);
            for (const a of ev.artists) {
                const aPrev = artistCounts.get(a) ?? { plays: 0, ms: 0 };
                aPrev.plays++;
                aPrev.ms += ev.playedMs;
                artistCounts.set(a, aPrev);
            }
            for (const g of ev.genres) {
                const gPrev = genreCounts.get(g) ?? { plays: 0, ms: 0 };
                gPrev.plays++;
                gPrev.ms += ev.playedMs;
                genreCounts.set(g, gPrev);
            }
            const dev = ev.deviceType ?? 'unknown';
            deviceCounts.set(dev, (deviceCounts.get(dev) ?? 0) + 1);
            const d = new Date(ev.listenedAt);
            hourCounts[d.getHours()]++;
            activeDays.add(d.toISOString().slice(0, 10));
        }
        const topTracks = [...trackCounts.entries()]
            .sort((a, b) => b[1].ms - a[1].ms)
            .slice(0, 10)
            .map(([id, v]) => ({ trackId: id, ...v }));
        const topArtists = [...artistCounts.entries()]
            .sort((a, b) => b[1].ms - a[1].ms)
            .slice(0, 10)
            .map(([name, v]) => ({ name, ...v }));
        const topGenres = [...genreCounts.entries()]
            .sort((a, b) => b[1].ms - a[1].ms)
            .slice(0, 10)
            .map(([genre, v]) => ({ genre, ...v }));
        const peakHour = hourCounts.indexOf(Math.max(...hourCounts));
        const wrapped = {
            period: parsed.data.period,
            memberSince: user?.createdAt ?? null,
            totalPlays: events.length,
            totalMinutes: Math.round(totalPlayedMs / 60_000),
            totalHours: Number((totalPlayedMs / 3_600_000).toFixed(1)),
            skipRate: events.length ? Number((skippedCount / events.length).toFixed(2)) : 0,
            activeDaysCount: activeDays.size,
            peakListeningHour: events.length ? peakHour : null,
            topTracks,
            topArtists,
            topGenres,
            interests: topGenres.slice(0, 5).map((g) => g.genre),
            devices: Object.fromEntries(deviceCounts),
        };
        await setCachedJson(cacheKey, wrapped, 60 * 5);
        return reply.send({ wrapped });
    });
    app.get('/me/recommendations', { preHandler: [requireAuth] }, async (request, reply) => {
        const userId = request.authUser.id;
        const cacheKey = `recs:${userId}`;
        const cached = await getCachedJson(cacheKey);
        if (cached)
            return reply.send({ tracks: cached });
        const recent = await db
            .select({ artists: listeningHistory.artists, genres: listeningHistory.genres })
            .from(listeningHistory)
            .where(eq(listeningHistory.userId, userId))
            .orderBy(desc(listeningHistory.listenedAt))
            .limit(10);
        const userLikes = await db
            .select({ targetId: likes.targetId })
            .from(likes)
            .where(eq(likes.userId, userId))
            .limit(5);
        const seedTerms = new Set();
        for (const r of recent) {
            if (r.artists[0])
                seedTerms.add(r.artists[0]);
            if (r.genres[0])
                seedTerms.add(r.genres[0]);
        }
        const query = seedTerms.size > 0
            ? [...seedTerms].slice(0, 3).join(' ')
            : userLikes.length > 0
                ? 'top hits mix'
                : 'popular music 2026';
        const recs = await searchUnifiedTracks(query, 20, 0);
        await setCachedJson(cacheKey, recs, 60 * 15);
        return reply.send({ tracks: recs });
    });
}
//# sourceMappingURL=wrapped.js.map