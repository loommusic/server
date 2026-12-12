import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { requireAuth } from '../auth/auth.js';
import { redis } from '../cache/redis.js';
import { db } from '../db/index.js';
import { lyrics } from '../db/schema.js';
import { getLyricsForTrack } from '../services/lyrics.js';
export async function lyricsRoutes(app) {
    app.get('/lyrics/:trackId', { preHandler: [requireAuth] }, async (request, reply) => {
        const { trackId } = request.params;
        const query = request.query;
        const forceRefresh = query.refresh === 'true' || query.refresh === '1';
        const data = await getLyricsForTrack(trackId, { forceRefresh });
        if (!data)
            return reply.status(404).send({ error: 'Track or lyrics not found' });
        return reply.send({ lyrics: data });
    });
    app.post('/lyrics/:trackId/offset', { preHandler: [requireAuth] }, async (request, reply) => {
        const { trackId } = request.params;
        const parsed = z.object({ offsetMs: z.number().int().min(-30000).max(30000) }).safeParse(request.body);
        if (!parsed.success)
            return reply.status(400).send({ error: parsed.error.flatten() });
        const [updated] = await db
            .update(lyrics)
            .set({ offsetMs: parsed.data.offsetMs, updatedAt: new Date() })
            .where(eq(lyrics.trackId, trackId))
            .returning();
        if (!updated)
            return reply.status(404).send({ error: 'Lyrics record not found' });
        await redis.del(`lyrics:v3:${trackId}`, `lyrics:v2:${trackId}`, `lyrics:${trackId}`).catch(() => { });
        return reply.send({ trackId, offsetMs: updated.offsetMs });
    });
}
//# sourceMappingURL=lyrics.js.map