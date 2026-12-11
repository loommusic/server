import crypto from 'node:crypto';
import { createClerkClient, verifyToken } from '@clerk/backend';
import { and, eq, gt } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { env } from '../config/env.js';
import { db } from '../db/index.js';
import { sessions, users } from '../db/schema.js';

export const clerkClient = createClerkClient({
  secretKey: env.CLERK_SECRET_KEY || undefined,
  publishableKey: env.CLERK_PUBLISHABLE_KEY || undefined,
});

export interface AuthUser {
  id: string;
  clerkId: string;
  username: string;
  email: string | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AuthUser;
  }
}

export async function syncClerkUserToDb(clerkUserId: string): Promise<typeof users.$inferSelect | null> {
  const existing = await db.query.users.findFirst({
    where: eq(users.clerkId, clerkUserId),
  });
  if (existing) return existing;

  if (!env.CLERK_SECRET_KEY) return null;

  const cu = await clerkClient.users.getUser(clerkUserId);
  const primaryEmail =
    cu.emailAddresses.find((e) => e.id === cu.primaryEmailAddressId)?.emailAddress ??
    cu.emailAddresses[0]?.emailAddress ??
    null;
  const primaryPhone =
    cu.phoneNumbers.find((p) => p.id === cu.primaryPhoneNumberId)?.phoneNumber ??
    cu.phoneNumbers[0]?.phoneNumber ??
    null;

  const fallbackUsername =
    cu.username ??
    (primaryEmail ? primaryEmail.split('@')[0] : `user_${clerkUserId.slice(-6)}`).toLowerCase();

  const [created] = await db
    .insert(users)
    .values({
      clerkId: cu.id,
      username: fallbackUsername,
      email: primaryEmail,
      phone: primaryPhone,
      displayName: [cu.firstName, cu.lastName].filter(Boolean).join(' ') || fallbackUsername,
      avatarUrl: cu.imageUrl,
    })
    .onConflictDoUpdate({
      target: users.clerkId,
      set: {
        email: primaryEmail,
        phone: primaryPhone,
        avatarUrl: cu.imageUrl,
        updatedAt: new Date(),
      },
    })
    .returning();

  return created ?? null;
}

export async function createLoomSession(userId: string): Promise<{ token: string; expiresAt: Date }> {
  const rawToken = `loom_${crypto.randomBytes(32).toString('hex')}`;
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const expiresAt = new Date(Date.now() + 1000 * 60 * 60 * 24 * 30);

  await db.insert(sessions).values({ userId, tokenHash, expiresAt });
  return { token: rawToken, expiresAt };
}

export async function verifyLoomSession(rawToken: string): Promise<AuthUser | null> {
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const row = await db
    .select({
      userId: users.id,
      clerkId: users.clerkId,
      username: users.username,
      email: users.email,
    })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .where(and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, new Date())))
    .limit(1);

  if (!row[0]) return null;
  return {
    id: row[0].userId,
    clerkId: row[0].clerkId,
    username: row[0].username,
    email: row[0].email,
  };
}

export async function verifyClerkJwt(token: string): Promise<AuthUser | null> {
  if (token.startsWith('loom_')) {
    return verifyLoomSession(token);
  }
  if (!env.CLERK_SECRET_KEY) return null;
  const payload = await verifyToken(token, {
    secretKey: env.CLERK_SECRET_KEY,
    clockSkewInMs: 60_000,
  });
  if (!payload?.sub) return null;

  const dbUser = await syncClerkUserToDb(payload.sub);
  if (!dbUser) return null;

  return {
    id: dbUser.id,
    clerkId: dbUser.clerkId,
    username: dbUser.username,
    email: dbUser.email,
  };
}

export async function requireAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const authHeader = request.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    return reply.status(401).send({ error: 'Missing Bearer token' });
  }

  const token = authHeader.slice(7).trim();
  try {
    const user = await verifyClerkJwt(token);
    if (!user) {
      return reply.status(401).send({ error: 'Invalid or unverified token' });
    }
    request.authUser = user;
  } catch (err) {
    request.log.error({ err }, 'requireAuth failed');
    return reply.status(401).send({
      error: 'Unauthorized',
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}
