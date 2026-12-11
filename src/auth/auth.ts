import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { and, eq, gt } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { env } from '../config/env.js';
import { db } from '../db/index.js';
import { oauthAccounts, type OAuthProvider, sessions, users } from '../db/schema.js';

const scryptAsync = promisify(crypto.scrypt);
const SCRYPT_KEYLEN = 64;

export interface AuthUser {
  id: string;
  username: string;
  email: string | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AuthUser;
    authToken?: string;
  }
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt, SCRYPT_KEYLEN)) as Buffer;
  return `scrypt$${salt}$${derived.toString('hex')}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hexHash] = parts;
  if (!salt || !hexHash) return false;

  const expected = Buffer.from(hexHash, 'hex');
  const derived = (await scryptAsync(password, salt, expected.length)) as Buffer;
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export async function createLoomSession(
  userId: string,
  meta?: { userAgent?: string; ipAddress?: string }
): Promise<{ token: string; expiresAt: Date }> {
  const rawToken = `loom_${crypto.randomBytes(32).toString('hex')}`;
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + 1000 * 60 * 60 * 24 * env.SESSION_TTL_DAYS);

  await db.insert(sessions).values({
    userId,
    tokenHash,
    userAgent: meta?.userAgent?.slice(0, 255) ?? null,
    ipAddress: meta?.ipAddress?.slice(0, 64) ?? null,
    expiresAt,
  });

  return { token: rawToken, expiresAt };
}

export async function verifyLoomSession(rawToken: string): Promise<AuthUser | null> {
  if (!rawToken.startsWith('loom_')) return null;

  const tokenHash = hashToken(rawToken);
  const row = await db
    .select({
      sessionId: sessions.id,
      userId: users.id,
      username: users.username,
      email: users.email,
    })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .where(and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, new Date())))
    .limit(1);

  if (!row[0]) return null;

  void db
    .update(sessions)
    .set({ lastUsedAt: new Date() })
    .where(eq(sessions.id, row[0].sessionId))
    .catch(() => {});

  return {
    id: row[0].userId,
    username: row[0].username,
    email: row[0].email,
  };
}

export async function revokeLoomSession(rawToken: string): Promise<void> {
  if (!rawToken.startsWith('loom_')) return;
  const tokenHash = hashToken(rawToken);
  await db.delete(sessions).where(eq(sessions.tokenHash, tokenHash));
}

export async function requireAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const authHeader = request.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    return reply.status(401).send({ error: 'Missing Bearer token' });
  }

  const token = authHeader.slice(7).trim();
  try {
    const user = await verifyLoomSession(token);
    if (!user) {
      return reply.status(401).send({ error: 'Invalid or expired session token' });
    }
    request.authUser = user;
    request.authToken = token;
  } catch (err) {
    request.log.error({ err }, 'requireAuth failed');
    return reply.status(401).send({ error: 'Unauthorized' });
  }
}

export async function generateUniqueUsername(preferred: string): Promise<string> {
  const cleaned = preferred
    .toLowerCase()
    .replace(/[^a-z0-9_.-]/g, '')
    .slice(0, 24);
  const base = cleaned.length >= 3 ? cleaned : `user_${crypto.randomBytes(3).toString('hex')}`;

  const existing = await db.query.users.findFirst({
    where: eq(users.username, base),
    columns: { id: true },
  });
  if (!existing) return base;

  for (let i = 0; i < 10; i++) {
    const suffix = crypto.randomBytes(2).toString('hex');
    const candidate = `${base.slice(0, 25)}_${suffix}`;
    const taken = await db.query.users.findFirst({
      where: eq(users.username, candidate),
      columns: { id: true },
    });
    if (!taken) return candidate;
  }

  return `user_${crypto.randomBytes(5).toString('hex')}`;
}

export interface OAuthUserProfile {
  provider: OAuthProvider;
  providerAccountId: string;
  email: string | null;
  emailVerified?: boolean;
  username: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  accessToken?: string | null;
  refreshToken?: string | null;
  expiresAt?: Date | null;
  linkUserId?: string | null;
}

export async function findOrCreateOAuthUser(
  profile: OAuthUserProfile
): Promise<typeof users.$inferSelect> {
  const normalizedEmail = profile.email ? profile.email.trim().toLowerCase() : null;

  const existingAccount = await db.query.oauthAccounts.findFirst({
    where: and(
      eq(oauthAccounts.provider, profile.provider),
      eq(oauthAccounts.providerAccountId, profile.providerAccountId)
    ),
  });

  if (existingAccount) {
    await db
      .update(oauthAccounts)
      .set({
        providerEmail: normalizedEmail ?? existingAccount.providerEmail,
        providerUsername: profile.username ?? existingAccount.providerUsername,
        avatarUrl: profile.avatarUrl ?? existingAccount.avatarUrl,
        accessToken: profile.accessToken ?? existingAccount.accessToken,
        refreshToken: profile.refreshToken ?? existingAccount.refreshToken,
        expiresAt: profile.expiresAt ?? existingAccount.expiresAt,
        updatedAt: new Date(),
      })
      .where(eq(oauthAccounts.id, existingAccount.id));

    const linkedUser = await db.query.users.findFirst({
      where: eq(users.id, existingAccount.userId),
    });
    if (linkedUser) return linkedUser;
  }

  let targetUser: typeof users.$inferSelect | undefined;

  if (profile.linkUserId) {
    targetUser = await db.query.users.findFirst({
      where: eq(users.id, profile.linkUserId),
    });
  }

  if (!targetUser && normalizedEmail) {
    targetUser = await db.query.users.findFirst({
      where: eq(users.email, normalizedEmail),
    });
  }

  if (!targetUser) {
    const preferredUsername =
      profile.username ??
      (normalizedEmail ? normalizedEmail.split('@')[0] : null) ??
      `${profile.provider}_${profile.providerAccountId.slice(-6)}`;
    const username = await generateUniqueUsername(preferredUsername);

    const [created] = await db
      .insert(users)
      .values({
        username,
        email: normalizedEmail,
        emailVerified: Boolean(normalizedEmail && profile.emailVerified),
        displayName: profile.displayName ?? username,
        avatarUrl: profile.avatarUrl,
      })
      .returning();

    targetUser = created;
  } else if (profile.avatarUrl && !targetUser.avatarUrl) {
    const [updated] = await db
      .update(users)
      .set({ avatarUrl: profile.avatarUrl, updatedAt: new Date() })
      .where(eq(users.id, targetUser.id))
      .returning();
    if (updated) targetUser = updated;
  }

  if (!targetUser) {
    throw new Error('Failed to create or load user');
  }

  await db
    .insert(oauthAccounts)
    .values({
      userId: targetUser.id,
      provider: profile.provider,
      providerAccountId: profile.providerAccountId,
      providerEmail: normalizedEmail,
      providerUsername: profile.username,
      avatarUrl: profile.avatarUrl,
      accessToken: profile.accessToken ?? null,
      refreshToken: profile.refreshToken ?? null,
      expiresAt: profile.expiresAt ?? null,
    })
    .onConflictDoUpdate({
      target: [oauthAccounts.provider, oauthAccounts.providerAccountId],
      set: {
        userId: targetUser.id,
        providerEmail: normalizedEmail,
        providerUsername: profile.username,
        avatarUrl: profile.avatarUrl,
        accessToken: profile.accessToken ?? null,
        refreshToken: profile.refreshToken ?? null,
        expiresAt: profile.expiresAt ?? null,
        updatedAt: new Date(),
      },
    });

  return targetUser;
}
