import { Redis } from 'ioredis';
import { env } from '../config/env.js';
export const redis = new Redis(env.REDIS_URL, {
    lazyConnect: true,
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
});
redis.on('error', () => {
    // Prevent unhandled error crashes when Redis is temporarily unreachable
});
export async function getCachedJson(key) {
    try {
        const raw = await redis.get(key);
        if (!raw)
            return null;
        return JSON.parse(raw);
    }
    catch {
        return null;
    }
}
export async function setCachedJson(key, value, ttlSeconds) {
    try {
        await redis.set(key, JSON.stringify(value), 'EX', ttlSeconds);
    }
    catch {
        // Cache write failure should never break request flow
    }
}
export async function checkRedisHealth() {
    try {
        if (redis.status === 'wait') {
            await redis.connect();
        }
        const pong = await redis.ping();
        return pong === 'PONG';
    }
    catch {
        return false;
    }
}
//# sourceMappingURL=redis.js.map