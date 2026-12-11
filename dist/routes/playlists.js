import crypto from 'node:crypto';
import { and, asc, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { requireAuth } from '../auth/clerk.js';
import { db } from '../db/index.js';
import { playlistItems, playlists, tracks } from '../db/schema.js';
function makeSlug(name) {
    const base = name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 24);
    return `${base || 'playlist'}-${crypto.randomBytes(3).toString('hex')}`;
}
export async function playlistRoutes(app) {
    app.get('/playlists', { preHandler: [requireAuth] }, async (request, reply) => {
        const rows = await db
            .select()
            .from(playlists)
            .where(eq(playlists.userId, request.authUser.id))
            .orderBy(desc(playlists.updatedAt));
        return reply.send({ playlists: rows });
    });
    app.post('/playlists', { preHandler: [requireAuth] }, async (request, reply) => {
        const parsed = z
            .object({
            name: z.string().min(1).max(100),
            description: z.string().max(500).optional(),
            coverUrl: z.string().url().optional(),
            isPublic: z.boolean().default(true),
        })
            .safeParse(request.body);
        if (!parsed.success)
            return reply.status(400).send({ error: parsed.error.flatten() });
        const [created] = await db
            .insert(playlists)
            .values({
            userId: request.authUser.id,
            name: parsed.data.name,
            description: parsed.data.description ?? null,
            coverUrl: parsed.data.coverUrl ?? null,
            isPublic: parsed.data.isPublic,
            shareSlug: makeSlug(parsed.data.name),
        })
            .returning();
        return reply.status(201).send({ playlist: created });
    });
    app.get('/playlists/:id', { preHandler: [requireAuth] }, async (request, reply) => {
        const { id } = request.params;
        const playlist = await db.query.playlists.findFirst({ where: eq(playlists.id, id) });
        if (!playlist)
            return reply.status(404).send({ error: 'Playlist not found' });
        if (!playlist.isPublic && playlist.userId !== request.authUser.id) {
            return reply.status(403).send({ error: 'Private playlist' });
        }
        const items = await db
            .select({
            itemId: playlistItems.id,
            position: playlistItems.position,
            addedAt: playlistItems.addedAt,
            track: {
                id: tracks.id,
                title: tracks.title,
                artists: tracks.artists,
                album: tracks.album,
                durationMs: tracks.durationMs,
                coverUrl: tracks.coverUrl,
                genres: tracks.genres,
            },
        })
            .from(playlistItems)
            .innerJoin(tracks, eq(playlistItems.trackId, tracks.id))
            .where(eq(playlistItems.playlistId, playlist.id))
            .orderBy(asc(playlistItems.position));
        return reply.send({ playlist, items });
    });
    app.patch('/playlists/:id', { preHandler: [requireAuth] }, async (request, reply) => {
        const { id } = request.params;
        const parsed = z
            .object({
            name: z.string().min(1).max(100).optional(),
            description: z.string().max(500).nullable().optional(),
            coverUrl: z.string().url().nullable().optional(),
            isPublic: z.boolean().optional(),
        })
            .safeParse(request.body);
        if (!parsed.success)
            return reply.status(400).send({ error: parsed.error.flatten() });
        const [updated] = await db
            .update(playlists)
            .set({ ...parsed.data, updatedAt: new Date() })
            .where(and(eq(playlists.id, id), eq(playlists.userId, request.authUser.id)))
            .returning();
        if (!updated)
            return reply.status(404).send({ error: 'Playlist not found' });
        return reply.send({ playlist: updated });
    });
    app.delete('/playlists/:id', { preHandler: [requireAuth] }, async (request, reply) => {
        const { id } = request.params;
        const [deleted] = await db
            .delete(playlists)
            .where(and(eq(playlists.id, id), eq(playlists.userId, request.authUser.id)))
            .returning();
        if (!deleted)
            return reply.status(404).send({ error: 'Playlist not found' });
        return reply.send({ deleted: true });
    });
    app.post('/playlists/:id/tracks', { preHandler: [requireAuth] }, async (request, reply) => {
        const { id } = request.params;
        const parsed = z.object({ trackIds: z.array(z.string().uuid()).min(1).max(100) }).safeParse(request.body);
        if (!parsed.success)
            return reply.status(400).send({ error: parsed.error.flatten() });
        const playlist = await db.query.playlists.findFirst({
            where: and(eq(playlists.id, id), eq(playlists.userId, request.authUser.id)),
        });
        if (!playlist)
            return reply.status(404).send({ error: 'Playlist not found' });
        const currentItems = await db
            .select({ position: playlistItems.position })
            .from(playlistItems)
            .where(eq(playlistItems.playlistId, id))
            .orderBy(desc(playlistItems.position))
            .limit(1);
        let nextPos = (currentItems[0]?.position ?? -1) + 1;
        const inserted = await db
            .insert(playlistItems)
            .values(parsed.data.trackIds.map((trackId) => ({
            playlistId: id,
            trackId,
            position: nextPos++,
            addedBy: request.authUser.id,
        })))
            .returning();
        await db.update(playlists).set({ updatedAt: new Date() }).where(eq(playlists.id, id));
        return reply.status(201).send({ added: inserted.length, items: inserted });
    });
    app.delete('/playlists/:id/tracks/:itemId', { preHandler: [requireAuth] }, async (request, reply) => {
        const { id, itemId } = request.params;
        const playlist = await db.query.playlists.findFirst({
            where: and(eq(playlists.id, id), eq(playlists.userId, request.authUser.id)),
        });
        if (!playlist)
            return reply.status(404).send({ error: 'Playlist not found' });
        const [deleted] = await db
            .delete(playlistItems)
            .where(and(eq(playlistItems.id, itemId), eq(playlistItems.playlistId, id)))
            .returning();
        if (!deleted)
            return reply.status(404).send({ error: 'Item not found' });
        return reply.send({ deleted: true });
    });
    app.patch('/playlists/:id/reorder', { preHandler: [requireAuth] }, async (request, reply) => {
        const { id } = request.params;
        const parsed = z
            .object({ fromIndex: z.number().int().min(0), toIndex: z.number().int().min(0) })
            .safeParse(request.body);
        if (!parsed.success)
            return reply.status(400).send({ error: parsed.error.flatten() });
        const playlist = await db.query.playlists.findFirst({
            where: and(eq(playlists.id, id), eq(playlists.userId, request.authUser.id)),
        });
        if (!playlist)
            return reply.status(404).send({ error: 'Playlist not found' });
        const items = await db
            .select()
            .from(playlistItems)
            .where(eq(playlistItems.playlistId, id))
            .orderBy(asc(playlistItems.position));
        const { fromIndex, toIndex } = parsed.data;
        if (fromIndex >= items.length || toIndex >= items.length) {
            return reply.status(400).send({ error: 'Index out of bounds' });
        }
        const [moved] = items.splice(fromIndex, 1);
        items.splice(toIndex, 0, moved);
        await Promise.all(items.map((item, idx) => db.update(playlistItems).set({ position: idx }).where(eq(playlistItems.id, item.id))));
        return reply.send({ reordered: true });
    });
}
//# sourceMappingURL=playlists.js.map