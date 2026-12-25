import fs from 'node:fs';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth, verifyLoomSession } from '../auth/auth.js';
import { db } from '../db/index.js';
import { tracks } from '../db/schema.js';
import {
  createReportToken,
  findAudioOverride,
  getReportToken,
  renderOverrideUploadHtml,
  saveAudioOverrideFile,
  sendDiscordReportWebhook,
} from '../services/audioOverrides.js';
import { getCachedJson, setCachedJson } from '../cache/redis.js';
import { getRadioForTrack, resolveBestTrackStream } from '../services/sourceManager.js';
import { searchYouTube } from '../services/sources/youtube.js';

export async function trackRoutes(app: FastifyInstance): Promise<void> {
  // Fast existence check for manually uploaded MP3/M4A override (0 audio bytes transferred)
  app.head('/tracks/override', async (request, reply) => {
    const q = z
      .object({
        token: z.string().optional(),
        trackId: z.string().optional(),
        title: z.string().optional(),
        artist: z.string().optional(),
      })
      .safeParse(request.query);
    if (!q.success) return reply.status(400).send();
    const authHeader = request.headers.authorization;
    const rawToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : q.data.token?.trim();
    if (!rawToken || !(await verifyLoomSession(rawToken))) return reply.status(401).send();

    const found = findAudioOverride(q.data);
    if (!found) return reply.status(404).send();
    return reply.status(200).header('Content-Type', found.entry.mimeType).send();
  });

  // Stream a manually uploaded MP3/M4A override for a track (accepts Bearer header OR ?token= for iOS <audio>)
  app.get('/tracks/override', async (request, reply) => {
    const q = z
      .object({
        token: z.string().optional(),
        trackId: z.string().optional(),
        title: z.string().optional(),
        artist: z.string().optional(),
      })
      .safeParse(request.query);
    if (!q.success) return reply.status(400).send({ error: 'Invalid query' });

    const authHeader = request.headers.authorization;
    const rawToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : q.data.token?.trim();
    if (!rawToken || !(await verifyLoomSession(rawToken))) {
      return reply.status(401).send({ error: 'Unauthorized' });
    }

    const found = findAudioOverride(q.data);
    if (!found) return reply.status(404).send({ error: 'No override' });

    const { entry, filePath } = found;
    const stat = fs.statSync(filePath);
    const total = stat.size;
    const rangeHeader = request.headers.range;

    reply.header('Content-Type', entry.mimeType);
    reply.header('Accept-Ranges', 'bytes');
    reply.header('Cache-Control', 'private, max-age=300');

    if (rangeHeader && rangeHeader.startsWith('bytes=')) {
      const [startStr, endStr] = rangeHeader.replace(/^bytes=/, '').split('-');
      const start = Math.max(0, Number.parseInt(startStr, 10) || 0);
      const end = endStr ? Math.min(total - 1, Number.parseInt(endStr, 10)) : total - 1;
      if (start >= total || end < start) {
        return reply.status(416).header('Content-Range', `bytes */${total}`).send();
      }
      reply
        .status(206)
        .header('Content-Range', `bytes ${start}-${end}/${total}`)
        .header('Content-Length', end - start + 1);
      return reply.send(fs.createReadStream(filePath, { start, end }));
    }

    reply.header('Content-Length', total);
    return reply.send(fs.createReadStream(filePath));
  });

  // Report a track as playing the wrong audio -> generates secret token + sends Discord webhook
  app.post('/tracks/:trackId/report', { preHandler: [requireAuth] }, async (request, reply) => {
    const { trackId } = request.params as { trackId: string };
    const bodySchema = z.object({
      title: z.string().min(1).max(300),
      artists: z.array(z.string()).default([]),
      album: z.string().nullable().optional(),
      durationMs: z.number().nonnegative().optional(),
      coverUrl: z.string().nullable().optional(),
      reason: z.string().max(300).nullable().optional(),
    });
    const parsed = bodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid report payload' });
    }

    const reporter = request.authUser?.username ?? 'unknown';
    const tokenEntry = createReportToken({
      trackId,
      title: parsed.data.title,
      artists: parsed.data.artists,
      album: parsed.data.album ?? null,
      durationMs: parsed.data.durationMs ?? 0,
      coverUrl: parsed.data.coverUrl ?? null,
      reason: parsed.data.reason ?? 'Wrong audio playing',
      reporter,
    });

    await sendDiscordReportWebhook(tokenEntry);
    return reply.send({ ok: true });
  });

  // Secret token-gated mini upload page (inaccessible without the exact 256-bit token from Discord webhook)
  app.get('/admin/audio-override/:token', async (request, reply) => {
    const { token } = request.params as { token: string };
    const entry = getReportToken(token);
    if (!entry) {
      return reply.status(404).type('text/plain').send('Not Found');
    }
    const existing = findAudioOverride({
      trackId: entry.trackId,
      title: entry.title,
      artist: entry.artists[0],
    });
    return reply
      .type('text/html; charset=utf-8')
      .header('Cache-Control', 'no-store')
      .send(renderOverrideUploadHtml(entry, existing?.entry ?? null));
  });

  app.post('/admin/audio-override/:token', async (request, reply) => {
    const { token } = request.params as { token: string };
    const entry = getReportToken(token);
    if (!entry) {
      return reply.status(404).send({ error: 'Invalid or expired token' });
    }

    const file = await request.file();
    if (!file) {
      return reply.status(400).send({ error: 'No audio file uploaded' });
    }
    const buf = await file.toBuffer();
    if (buf.length < 4096) {
      return reply.status(400).send({ error: 'Uploaded file is too small to be valid audio' });
    }

    const saved = saveAudioOverrideFile(entry, buf, file.filename || 'override.mp3', file.mimetype || 'audio/mpeg');
    return reply.send({ ok: true, filename: saved.filename, size: saved.size });
  });

  // Lightweight 25-byte JSON lookup returning ONLY a YouTube videoId for client-side YT IFrame playback
  // (ZERO audio bytes ever touch the Loom server; cached 24h in Redis)
  app.get('/tracks/:trackId/yt-id', { preHandler: [requireAuth] }, async (request, reply) => {
    const { trackId } = request.params as { trackId: string };
    const q = z
      .object({
        title: z.string().optional(),
        artist: z.string().optional(),
      })
      .safeParse(request.query);
    if (!q.success) return reply.status(400).send({ error: 'Invalid query' });

    if (trackId.startsWith('yt:') && trackId.length === 14) {
      return reply.send({ videoId: trackId.slice(3) });
    }

    const cacheKey = `ytid:v1:${trackId}`;
    const cached = await getCachedJson<{ videoId: string }>(cacheKey);
    if (cached?.videoId) return reply.send(cached);

    let title = q.data.title?.trim() ?? '';
    let artist = q.data.artist?.trim() ?? '';
    if (!title) {
      const row = await db.query.tracks.findFirst({
        where: eq(tracks.id, trackId),
        columns: { title: true, artists: true, sourceMappings: true },
      });
      if (row?.sourceMappings?.youtube) {
        const res = { videoId: row.sourceMappings.youtube };
        await setCachedJson(cacheKey, res, 60 * 60 * 24);
        return reply.send(res);
      }
      if (row) {
        title = row.title;
        artist = row.artists[0] ?? '';
      }
    }
    if (!title) return reply.status(404).send({ error: 'Track not found' });

    const matches = await searchYouTube(`${title} ${artist}`.trim(), 5);
    const best = matches[0];
    if (!best?.externalId) {
      return reply.status(404).send({ error: 'No YouTube match found' });
    }
    const payload = { videoId: best.externalId };
    await setCachedJson(cacheKey, payload, 60 * 60 * 24);
    return reply.send(payload);
  });

  app.get('/tracks/:trackId', { preHandler: [requireAuth] }, async (request, reply) => {
    const { trackId } = request.params as { trackId: string };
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
    if (!track) return reply.status(404).send({ error: 'Track not found' });
    return reply.send({ track });
  });

  app.get('/tracks/:trackId/resolve', { preHandler: [requireAuth] }, async (request, reply) => {
    const { trackId } = request.params as { trackId: string };
    const q = z
      .object({ quality: z.enum(['low', 'medium', 'high']).default('high') })
      .safeParse(request.query);
    const quality = q.success ? q.data.quality : 'high';

    const resolved = await resolveBestTrackStream(trackId, quality);
    if (!resolved) return reply.status(404).send({ error: 'No playable stream available' });
    return reply.send({ stream: resolved });
  });

  app.get('/tracks/:trackId/radio', { preHandler: [requireAuth] }, async (request, reply) => {
    const { trackId } = request.params as { trackId: string };
    const q = z.object({ limit: z.coerce.number().int().min(1).max(30).default(15) }).safeParse(request.query);
    const limit = q.success ? q.data.limit : 15;

    const radio = await getRadioForTrack(trackId, limit);
    return reply.send({ tracks: radio });
  });
}
