import { z } from 'zod';
import { requireAuth } from '../auth/clerk.js';
import { getSearchSuggestions, searchUnifiedTracks } from '../services/sourceManager.js';
export async function searchRoutes(app) {
    app.get('/search', { preHandler: [requireAuth] }, async (request, reply) => {
        const parsed = z
            .object({
            q: z.string().min(1).max(200),
            limit: z.coerce.number().int().min(1).max(50).default(20),
            offset: z.coerce.number().int().min(0).max(200).default(0),
        })
            .safeParse(request.query);
        if (!parsed.success)
            return reply.status(400).send({ error: parsed.error.flatten() });
        const tracks = await searchUnifiedTracks(parsed.data.q, parsed.data.limit, parsed.data.offset);
        return reply.send({ query: parsed.data.q, tracks });
    });
    app.get('/search/suggestions', { preHandler: [requireAuth] }, async (request, reply) => {
        const parsed = z.object({ q: z.string().min(1).max(100) }).safeParse(request.query);
        if (!parsed.success)
            return reply.status(400).send({ error: parsed.error.flatten() });
        const suggestions = await getSearchSuggestions(parsed.data.q);
        return reply.send({ suggestions });
    });
}
//# sourceMappingURL=search.js.map