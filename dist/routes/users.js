import { and, desc, eq, ilike, or } from 'drizzle-orm';
import { z } from 'zod';
import { clerkClient, requireAuth } from '../auth/clerk.js';
import { db } from '../db/index.js';
import { playlists, users } from '../db/schema.js';
const updateMeSchema = z.object({
    username: z
        .string()
        .min(3)
        .max(30)
        .regex(/^[a-zA-Z0-9_.-]+$/)
        .optional(),
    displayName: z.string().min(1).max(60).optional(),
    phone: z.string().min(6).max(25).nullable().optional(),
    bio: z.string().max(300).optional(),
    isPublic: z.boolean().optional(),
    preferences: z
        .object({
        language: z.string().min(2).max(10).optional(),
        audioQuality: z.enum(['low', 'medium', 'high']).optional(),
    })
        .optional(),
});
export async function userRoutes(app) {
    app.get('/me', { preHandler: [requireAuth] }, async (request, reply) => {
        const user = await db.query.users.findFirst({
            where: eq(users.id, request.authUser.id),
        });
        if (!user)
            return reply.status(404).send({ error: 'User not found' });
        return reply.send({ user });
    });
    app.patch('/me', { preHandler: [requireAuth] }, async (request, reply) => {
        const parsed = updateMeSchema.safeParse(request.body);
        if (!parsed.success) {
            return reply.status(400).send({ error: parsed.error.flatten() });
        }
        const current = await db.query.users.findFirst({
            where: eq(users.id, request.authUser.id),
        });
        if (!current)
            return reply.status(404).send({ error: 'User not found' });
        const data = parsed.data;
        if (data.username && data.username.toLowerCase() !== current.username) {
            const taken = await db.query.users.findFirst({
                where: eq(users.username, data.username.toLowerCase()),
            });
            if (taken) {
                return reply.status(409).send({ error: 'Username already taken' });
            }
            await clerkClient.users
                .updateUser(current.clerkId, { username: data.username.toLowerCase() })
                .catch(() => { });
        }
        const [updated] = await db
            .update(users)
            .set({
            username: data.username ? data.username.toLowerCase() : current.username,
            displayName: data.displayName ?? current.displayName,
            phone: data.phone !== undefined ? data.phone : current.phone,
            bio: data.bio ?? current.bio,
            isPublic: data.isPublic ?? current.isPublic,
            preferences: data.preferences
                ? {
                    language: data.preferences.language ?? current.preferences.language,
                    audioQuality: data.preferences.audioQuality ?? current.preferences.audioQuality,
                }
                : current.preferences,
            updatedAt: new Date(),
        })
            .where(eq(users.id, current.id))
            .returning();
        return reply.send({ user: updated });
    });
    app.post('/me/avatar', { preHandler: [requireAuth] }, async (request, reply) => {
        const file = await request.file();
        if (!file)
            return reply.status(400).send({ error: 'No image file provided' });
        const allowedMimes = ['image/jpeg', 'image/png', 'image/webp'];
        if (!allowedMimes.includes(file.mimetype)) {
            return reply.status(400).send({ error: 'Invalid image type (allowed: jpeg, png, webp)' });
        }
        const buffer = await file.toBuffer();
        const blob = new Blob([new Uint8Array(buffer)], { type: file.mimetype || 'image/png' });
        const clerkUser = await clerkClient.users.updateUserProfileImage(request.authUser.clerkId, {
            file: blob,
        });
        const [updated] = await db
            .update(users)
            .set({ avatarUrl: clerkUser.imageUrl, updatedAt: new Date() })
            .where(eq(users.id, request.authUser.id))
            .returning();
        return reply.send({ avatarUrl: updated?.avatarUrl ?? clerkUser.imageUrl });
    });
    app.delete('/me', { preHandler: [requireAuth] }, async (request, reply) => {
        const { id, clerkId } = request.authUser;
        await db.delete(users).where(eq(users.id, id));
        await clerkClient.users.deleteUser(clerkId).catch(() => { });
        return reply.send({ deleted: true });
    });
    app.get('/users/search', { preHandler: [requireAuth] }, async (request, reply) => {
        const query = z
            .object({
            q: z.string().min(1).max(60),
            limit: z.coerce.number().int().min(1).max(50).default(20),
        })
            .safeParse(request.query);
        if (!query.success)
            return reply.status(400).send({ error: query.error.flatten() });
        const pattern = `%${query.data.q}%`;
        const rows = await db
            .select({
            id: users.id,
            username: users.username,
            displayName: users.displayName,
            avatarUrl: users.avatarUrl,
            bio: users.bio,
            createdAt: users.createdAt,
        })
            .from(users)
            .where(and(eq(users.isPublic, true), or(ilike(users.username, pattern), ilike(users.displayName, pattern))))
            .limit(query.data.limit);
        return reply.send({ users: rows });
    });
    app.get('/users/:username', { preHandler: [requireAuth] }, async (request, reply) => {
        const { username } = request.params;
        const profile = await db.query.users.findFirst({
            where: and(eq(users.username, username.toLowerCase()), eq(users.isPublic, true)),
            columns: {
                id: true,
                username: true,
                displayName: true,
                avatarUrl: true,
                bio: true,
                createdAt: true,
            },
        });
        if (!profile)
            return reply.status(404).send({ error: 'User not found' });
        const publicPlaylists = await db
            .select({
            id: playlists.id,
            name: playlists.name,
            description: playlists.description,
            coverUrl: playlists.coverUrl,
            shareSlug: playlists.shareSlug,
            createdAt: playlists.createdAt,
        })
            .from(playlists)
            .where(and(eq(playlists.userId, profile.id), eq(playlists.isPublic, true)))
            .orderBy(desc(playlists.createdAt));
        return reply.send({ user: profile, playlists: publicPlaylists });
    });
}
//# sourceMappingURL=users.js.map