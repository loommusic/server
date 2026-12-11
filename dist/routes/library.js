import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { requireAuth } from '../auth/clerk.js';
import { redis } from '../cache/redis.js';
import { db } from '../db/index.js';
import { likes, listeningHistory, playerStates, tracks } from '../db/schema.js';
export async function libraryRoutes(app) {
    app.get('/me/likes', { preHandler: [requireAuth] }, async (request, reply) => {
        const q = z
            .object({ type: z.enum(['track', 'album', 'artist']).optional() })
            .safeParse(request.query);
        const filterType = q.success ? q.data.type : undefined;
        const rows = await db
            .select()
            .from(likes)
            .where(filterType
            ? and(eq(likes.userId, request.authUser.id), eq(likes.targetType, filterType))
            : eq(likes.userId, request.authUser.id))
            .orderBy(desc(likes.createdAt));
        return reply.send({ likes: rows });
    });
    app.post('/me/likes', { preHandler: [requireAuth] }, async (request, reply) => {
        const parsed = z
            .object({
            type: z.enum(['track', 'album', 'artist']),
            targetId: z.string().min(1).max(200),
            metadata: z.record(z.unknown()).optional(),
        })
            .safeParse(request.body);
        if (!parsed.success)
            return reply.status(400).send({ error: parsed.error.flatten() });
        const [created] = await db
            .insert(likes)
            .values({
            userId: request.authUser.id,
            targetType: parsed.data.type,
            targetId: parsed.data.targetId,
            metadata: parsed.data.metadata ?? {},
        })
            .onConflictDoNothing()
            .returning();
        return reply.status(201).send({ liked: true, item: created ?? null });
    });
    app.delete('/me/likes/:type/:targetId', { preHandler: [requireAuth] }, async (request, reply) => {
        const { type, targetId } = request.params;
        await db
            .delete(likes)
            .where(and(eq(likes.userId, request.authUser.id), eq(likes.targetType, type), eq(likes.targetId, targetId)));
        return reply.send({ liked: false });
    });
    app.get('/me/history', { preHandler: [requireAuth] }, async (request, reply) => {
        const q = z.object({ limit: z.coerce.number().int().min(1).max(100).default(30) }).safeParse(request.query);
        const limit = q.success ? q.data.limit : 30;
        const rows = await db
            .select({
            id: listeningHistory.id,
            playedMs: listeningHistory.playedMs,
            trackDurationMs: listeningHistory.trackDurationMs,
            skipped: listeningHistory.skipped,
            deviceType: listeningHistory.deviceType,
            listenedAt: listeningHistory.listenedAt,
            track: {
                id: tracks.id,
                title: tracks.title,
                artists: tracks.artists,
                coverUrl: tracks.coverUrl,
                genres: tracks.genres,
            },
        })
            .from(listeningHistory)
            .innerJoin(tracks, eq(listeningHistory.trackId, tracks.id))
            .where(eq(listeningHistory.userId, request.authUser.id))
            .orderBy(desc(listeningHistory.listenedAt))
            .limit(limit);
        return reply.send({ history: rows });
    });
    app.post('/me/history', { preHandler: [requireAuth] }, async (request, reply) => {
        const parsed = z
            .object({
            trackId: z.string().uuid(),
            playedMs: z.number().int().min(0),
            trackDurationMs: z.number().int().min(0).default(0),
            skipped: z.boolean().default(false),
            genres: z.array(z.string()).default([]),
            artists: z.array(z.string()).default([]),
            deviceType: z.string().max(40).default('unknown'),
            contextType: z.string().max(40).optional(),
            contextId: z.string().max(120).optional(),
        })
            .safeParse(request.body);
        if (!parsed.success)
            return reply.status(400).send({ error: parsed.error.flatten() });
        const track = await db.query.tracks.findFirst({ where: eq(tracks.id, parsed.data.trackId) });
        if (!track)
            return reply.status(404).send({ error: 'Track not found' });
        const [entry] = await db
            .insert(listeningHistory)
            .values({
            userId: request.authUser.id,
            trackId: parsed.data.trackId,
            playedMs: parsed.data.playedMs,
            trackDurationMs: parsed.data.trackDurationMs || track.durationMs,
            skipped: parsed.data.skipped,
            genres: parsed.data.genres.length ? parsed.data.genres : track.genres,
            artists: parsed.data.artists.length ? parsed.data.artists : track.artists,
            deviceType: parsed.data.deviceType,
            contextType: parsed.data.contextType ?? null,
            contextId: parsed.data.contextId ?? null,
        })
            .returning();
        const keys = await redis.keys(`wrapped:${request.authUser.id}:*`).catch(() => []);
        if (keys.length)
            await redis.del(...keys).catch(() => { });
        return reply.status(201).send({ entry });
    });
    app.get('/me/player', { preHandler: [requireAuth] }, async (request, reply) => {
        const state = await db.query.playerStates.findFirst({
            where: eq(playerStates.userId, request.authUser.id),
        });
        return reply.send({ state: state ?? null });
    });
    app.put('/me/player', { preHandler: [requireAuth] }, async (request, reply) => {
        const parsed = z
            .object({
            activeDeviceId: z.string().max(120).nullable().optional(),
            currentTrackId: z.string().uuid().nullable().optional(),
            positionMs: z.number().int().min(0).default(0),
            isPlaying: z.boolean().default(false),
            volume: z.number().int().min(0).max(100).default(100),
            shuffle: z.boolean().default(false),
            repeatMode: z.enum(['off', 'track', 'context']).default('off'),
            queue: z.array(z.string().uuid()).default([]),
        })
            .safeParse(request.body);
        if (!parsed.success)
            return reply.status(400).send({ error: parsed.error.flatten() });
        const [saved] = await db
            .insert(playerStates)
            .values({
            userId: request.authUser.id,
            ...parsed.data,
            updatedAt: new Date(),
        })
            .onConflictDoUpdate({
            target: playerStates.userId,
            set: { ...parsed.data, updatedAt: new Date() },
        })
            .returning();
        return reply.send({ state: saved });
    });
}
//# sourceMappingURL=library.js.map