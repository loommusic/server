import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import Fastify from 'fastify';
import { checkRedisHealth, redis } from './cache/redis.js';
import { env } from './config/env.js';
import { checkPostgresHealth } from './db/index.js';
import { authCliRoutes } from './routes/authCli.js';
import { connectRoutes } from './routes/connect.js';
import { importerRoutes } from './routes/importer.js';
import { libraryRoutes } from './routes/library.js';
import { lyricsRoutes } from './routes/lyrics.js';
import { playlistRoutes } from './routes/playlists.js';
import { searchRoutes } from './routes/search.js';
import { trackRoutes } from './routes/tracks.js';
import { userRoutes } from './routes/users.js';
import { webhookRoutes } from './routes/webhooks.js';
import { wrappedRoutes } from './routes/wrapped.js';
export async function buildApp() {
    const app = Fastify({
        logger: env.NODE_ENV !== 'test',
        trustProxy: true,
    });
    await app.register(cors, {
        origin: env.CORS_ORIGINS === '*' ? true : env.CORS_ORIGINS.split(',').map((s) => s.trim()),
        credentials: true,
    });
    await app.register(multipart, { limits: { fileSize: 5 * 1024 * 1024 } });
    await app.register(websocket);
    const redisReady = await checkRedisHealth();
    await app.register(rateLimit, {
        max: 120,
        timeWindow: '1 minute',
        redis: redisReady ? redis : undefined,
        keyGenerator: (req) => req.headers['cf-connecting-ip'] ?? req.ip,
    });
    await app.register(async (api) => {
        api.get('/health', async (_request, reply) => {
            const [postgresOk, redisOk] = await Promise.all([
                checkPostgresHealth(),
                checkRedisHealth(),
            ]);
            return reply.status(postgresOk ? 200 : 503).send({
                status: postgresOk && redisOk ? 'ok' : 'degraded',
                services: {
                    postgres: postgresOk ? 'up' : 'down',
                    redis: redisOk ? 'up' : 'down',
                },
                timestamp: new Date().toISOString(),
            });
        });
        api.get('/internal/sources', async (_request, reply) => {
            return reply.send({
                connectors: ['youtube_innertube', 'piped_fallback', 'soundcloud_v2', 'lrclib'],
                clientPlaybackOnly: true,
            });
        });
        await api.register(authCliRoutes);
        await api.register(webhookRoutes);
        await api.register(userRoutes);
        await api.register(searchRoutes);
        await api.register(trackRoutes);
        await api.register(lyricsRoutes);
        await api.register(playlistRoutes);
        await api.register(importerRoutes);
        await api.register(libraryRoutes);
        await api.register(wrappedRoutes);
        await api.register(connectRoutes);
    }, { prefix: '/api/v1' });
    return app;
}
//# sourceMappingURL=app.js.map