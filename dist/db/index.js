import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { env } from '../config/env.js';
import * as schema from './schema.js';
export const pgClient = postgres(env.DATABASE_URL, {
    max: 20,
    idle_timeout: 20,
    connect_timeout: 10,
});
export const db = drizzle(pgClient, { schema });
export async function checkPostgresHealth() {
    try {
        await pgClient `SELECT 1`;
        return true;
    }
    catch {
        return false;
    }
}
//# sourceMappingURL=index.js.map