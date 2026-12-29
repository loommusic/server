import crypto from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../auth/auth.js';
import { db } from '../db/index.js';
import { importJobs, playlists } from '../db/schema.js';
import {
  detectPlatform,
  previewExternalPlaylist,
  runImportJob,
  type ExternalPlaylistPreview,
} from '../services/importer.js';

// A playlist URL, or a list of track links copied from Spotify.
const importSource = z.string().trim().min(1).max(500_000);

export async function importerRoutes(app: FastifyInstance): Promise<void> {
  app.post('/import/preview', { preHandler: [requireAuth] }, async (request, reply) => {
    const parsed = z.object({ url: importSource }).safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.flatten() });

    try {
      const preview = await previewExternalPlaylist(parsed.data.url);
      return reply.send({ preview });
    } catch (err) {
      return reply.status(400).send({ error: (err as Error).message });
    }
  });

  app.post('/import/playlist', { preHandler: [requireAuth] }, async (request, reply) => {
    const parsed = z
      .object({
        url: importSource,
        name: z.string().min(1).max(100).optional(),
        targetPlaylistId: z.string().uuid().optional(),
      })
      .safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.flatten() });

    const platform = detectPlatform(parsed.data.url);
    if (!platform) return reply.status(400).send({ error: 'Unsupported platform URL' });

    let preview: ExternalPlaylistPreview;
    try {
      preview = await previewExternalPlaylist(parsed.data.url);
    } catch (err) {
      return reply.status(400).send({ error: (err as Error).message });
    }
    let playlistId = parsed.data.targetPlaylistId;

    if (!playlistId) {
      const playlistName = parsed.data.name ?? preview.name;
      const slug = `${playlistName.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 20)}-${crypto.randomBytes(3).toString('hex')}`;
      const [created] = await db
        .insert(playlists)
        .values({
          userId: request.authUser!.id,
          name: playlistName,
          isPublic: true,
          shareSlug: slug,
        })
        .returning();
      playlistId = created.id;
    }

    const [job] = await db
      .insert(importJobs)
      .values({
        userId: request.authUser!.id,
        platform,
        sourceUrl: parsed.data.url.slice(0, 500),
        targetPlaylistId: playlistId,
        status: 'pending',
        totalTracks: preview.tracks.length,
        error: preview.warning,
      })
      .returning();

    void runImportJob(job.id, playlistId, request.authUser!.id, preview.tracks).catch(async (err) => {
      await db
        .update(importJobs)
        .set({ status: 'failed', error: (err as Error).message, updatedAt: new Date() })
        .where(eq(importJobs.id, job.id));
    });

    return reply.status(202).send({ job });
  });

  app.get('/import/jobs/:jobId', { preHandler: [requireAuth] }, async (request, reply) => {
    const { jobId } = request.params as { jobId: string };
    const job = await db.query.importJobs.findFirst({
      where: and(eq(importJobs.id, jobId), eq(importJobs.userId, request.authUser!.id)),
    });
    if (!job) return reply.status(404).send({ error: 'Import job not found' });
    return reply.send({ job });
  });
}
