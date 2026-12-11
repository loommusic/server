import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { requireAuth } from '../auth/clerk.js';
import { db } from '../db/index.js';
import { tracks } from '../db/schema.js';
import { getRadioForTrack, resolveBestTrackStream } from '../services/sourceManager.js';
export async function trackRoutes(app) {
    app.get('/tracks/:trackId', { preHandler: [requireAuth] }, async (request, reply) => {
        const { trackId } = request.params;
        const track = await db.query.tracks.findFirst({
            where: eq(tracks.id, trackId),
            columns: {
                id: true,
                title: true,
                artists: true,
                album: true,
                durationMs: true,
                coverUrl: true,
                genres: true,
            },
        });
        if (!track)
            return reply.status(404).send({ error: 'Track not found' });
        return reply.send({ track });
    });
    app.get('/tracks/:trackId/resolve', { preHandler: [requireAuth] }, async (request, reply) => {
        const { trackId } = request.params;
        const q = z
            .object({ quality: z.enum(['low', 'medium', 'high']).default('high') })
            .safeParse(request.query);
        const quality = q.success ? q.data.quality : 'high';
        const resolved = await resolveBestTrackStream(trackId, quality);
        if (!resolved)
            return reply.status(404).send({ error: 'No playable stream available' });
        return reply.send({ stream: resolved });
    });
    app.get('/tracks/:trackId/radio', { preHandler: [requireAuth] }, async (request, reply) => {
        const { trackId } = request.params;
        const q = z.object({ limit: z.coerce.number().int().min(1).max(30).default(15) }).safeParse(request.query);
        const limit = q.success ? q.data.limit : 15;
        const radio = await getRadioForTrack(trackId, limit);
        return reply.send({ tracks: radio });
    });
}
//# sourceMappingURL=tracks.js.map