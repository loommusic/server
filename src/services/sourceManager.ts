import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { getCachedJson, setCachedJson } from '../cache/redis.js';
import { db } from '../db/index.js';
import { tracks, type SourceMappings } from '../db/schema.js';
import {
  searchDeezerCatalog,
  searchItunesCatalog,
  type CatalogTrack,
} from './sources/catalog.js';
import {
  resolveSoundCloudStream,
  searchSoundCloud,
} from './sources/soundcloud.js';
import {
  getYouTubeSuggestions,
  resolveYouTubeStream,
  searchYouTube,
  type RawSourceTrack,
  type ResolvedStream,
} from './sources/youtube.js';

export interface PublicTrack {
  id: string;
  title: string;
  artists: string[];
  album: string | null;
  durationMs: number;
  coverUrl: string | null;
  genres: string[];
}

function toPublicTrack(row: typeof tracks.$inferSelect): PublicTrack {
  return {
    id: row.id,
    title: row.title,
    artists: row.artists,
    album: row.album,
    durationMs: row.durationMs,
    coverUrl: row.coverUrl,
    genres: row.genres,
  };
}

function normalizeKey(title: string, artist: string): string {
  return `${title}|${artist}`
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

export async function upsertSourceTrack(raw: RawSourceTrack): Promise<PublicTrack> {
  const mappingPatch: SourceMappings =
    raw.source === 'youtube' ? { youtube: raw.externalId } : { soundcloud: raw.externalId };

  const existingAll = await db.query.tracks.findMany({
    limit: 20,
    where: eq(tracks.title, raw.title),
  });

  const matched = existingAll.find((t) => {
    const sameMapping =
      (raw.source === 'youtube' && t.sourceMappings.youtube === raw.externalId) ||
      (raw.source === 'soundcloud' && t.sourceMappings.soundcloud === raw.externalId);
    const sameNorm =
      normalizeKey(t.title, t.artists[0] ?? '') === normalizeKey(raw.title, raw.artists[0] ?? '');
    return sameMapping || sameNorm;
  });

  if (matched) {
    const mergedMappings: SourceMappings = { ...matched.sourceMappings, ...mappingPatch };
    const [updated] = await db
      .update(tracks)
      .set({
        sourceMappings: mergedMappings,
        coverUrl: matched.coverUrl ?? raw.coverUrl,
        durationMs: matched.durationMs || raw.durationMs,
        genres: matched.genres.length ? matched.genres : raw.genres,
        updatedAt: new Date(),
      })
      .where(eq(tracks.id, matched.id))
      .returning();
    return toPublicTrack(updated ?? matched);
  }

  const [created] = await db
    .insert(tracks)
    .values({
      title: raw.title,
      artists: raw.artists,
      album: raw.album,
      durationMs: raw.durationMs,
      coverUrl: raw.coverUrl,
      genres: raw.genres,
      sourceMappings: mappingPatch,
    })
    .returning();

  return toPublicTrack(created);
}

export async function upsertCatalogTrack(raw: CatalogTrack): Promise<PublicTrack> {
  const existingAll = await db.query.tracks.findMany({
    limit: 20,
    where: eq(tracks.title, raw.title),
  });

  const matched = existingAll.find(
    (t) =>
      normalizeKey(t.title, t.artists[0] ?? '') === normalizeKey(raw.title, raw.artists[0] ?? '')
  );

  if (matched) {
    const [updated] = await db
      .update(tracks)
      .set({
        album: matched.album ?? raw.album,
        coverUrl: matched.coverUrl ?? raw.coverUrl,
        durationMs: matched.durationMs || raw.durationMs,
        genres: matched.genres.length ? matched.genres : raw.genres,
        isrc: matched.isrc ?? raw.isrc,
        updatedAt: new Date(),
      })
      .where(eq(tracks.id, matched.id))
      .returning();
    return toPublicTrack(updated ?? matched);
  }

  const [created] = await db
    .insert(tracks)
    .values({
      title: raw.title,
      artists: raw.artists,
      album: raw.album,
      durationMs: raw.durationMs,
      coverUrl: raw.coverUrl,
      genres: raw.genres,
      isrc: raw.isrc,
      sourceMappings: {},
    })
    .returning();

  return toPublicTrack(created);
}

export async function searchUnifiedTracks(
  query: string,
  limit = 20,
  offset = 0
): Promise<PublicTrack[]> {
  const hash = crypto.createHash('sha1').update(`v2:${query}:${limit}:${offset}`).digest('hex');
  const cacheKey = `search:tracks:${hash}`;
  const cached = await getCachedJson<PublicTrack[]>(cacheKey);
  if (cached) return cached;

  const [deezerResults, itunesResults] = await Promise.all([
    searchDeezerCatalog(query, limit),
    searchItunesCatalog(query, limit),
  ]);

  const dedupedCatalog = new Map<string, CatalogTrack>();
  for (const item of [...deezerResults, ...itunesResults]) {
    const key = normalizeKey(item.title, item.artists[0] ?? '');
    const prev = dedupedCatalog.get(key);
    if (!prev) {
      dedupedCatalog.set(key, item);
    } else if (!prev.genres.length && item.genres.length) {
      prev.genres = item.genres;
    }
  }

  if (dedupedCatalog.size > 0) {
    const sliced = Array.from(dedupedCatalog.values()).slice(offset, offset + limit);
    const saved = await Promise.all(sliced.map((item) => upsertCatalogTrack(item)));
    await setCachedJson(cacheKey, saved, 60 * 15);
    return saved;
  }

  const [ytResults, scResults] = await Promise.all([
    searchYouTube(query, limit),
    searchSoundCloud(query, Math.ceil(limit / 2)),
  ]);

  const combined = [...ytResults, ...scResults];
  const dedupedMap = new Map<string, RawSourceTrack>();
  for (const item of combined) {
    const key = normalizeKey(item.title, item.artists[0] ?? '');
    if (!dedupedMap.has(key)) {
      dedupedMap.set(key, item);
    }
  }

  const sliced = Array.from(dedupedMap.values()).slice(offset, offset + limit);
  const saved = await Promise.all(sliced.map((item) => upsertSourceTrack(item)));

  await setCachedJson(cacheKey, saved, 60 * 15);
  return saved;
}

export async function getSearchSuggestions(query: string): Promise<string[]> {
  const cacheKey = `search:suggest:${query.toLowerCase()}`;
  const cached = await getCachedJson<string[]>(cacheKey);
  if (cached) return cached;

  const suggestions = await getYouTubeSuggestions(query);
  await setCachedJson(cacheKey, suggestions, 60 * 60);
  return suggestions;
}

export async function resolveBestTrackStream(
  trackId: string,
  quality: 'low' | 'medium' | 'high' = 'high'
): Promise<ResolvedStream | null> {
  const cacheKey = `stream:resolved:${trackId}:${quality}`;
  const cached = await getCachedJson<ResolvedStream>(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 30_000) {
    return cached;
  }

  const track = await db.query.tracks.findFirst({
    where: eq(tracks.id, trackId),
  });
  if (!track) return null;

  let resolved: ResolvedStream | null = null;
  let mappings = { ...track.sourceMappings };

  if (mappings.youtube) {
    resolved = await resolveYouTubeStream(mappings.youtube, quality);
  }

  if (!resolved && mappings.soundcloud) {
    resolved = await resolveSoundCloudStream(mappings.soundcloud);
  }

  if (!resolved) {
    const query = `${track.title} ${track.artists.join(' ')}`.trim();
    const ytFallback = await searchYouTube(query, 3);
    for (const candidate of ytFallback) {
      const attempt = await resolveYouTubeStream(candidate.externalId, quality);
      if (attempt) {
        resolved = attempt;
        mappings.youtube = candidate.externalId;
        break;
      }
    }
  }

  if (!resolved) {
    const query = `${track.title} ${track.artists.join(' ')}`.trim();
    const scFallback = await searchSoundCloud(query, 3);
    for (const candidate of scFallback) {
      const attempt = await resolveSoundCloudStream(candidate.externalId);
      if (attempt) {
        resolved = attempt;
        mappings.soundcloud = candidate.externalId;
        break;
      }
    }
  }

  if (!resolved) return null;

  if (JSON.stringify(mappings) !== JSON.stringify(track.sourceMappings)) {
    await db
      .update(tracks)
      .set({ sourceMappings: mappings, updatedAt: new Date() })
      .where(eq(tracks.id, track.id));
  }

  const ttlSec = Math.max(60, Math.floor((resolved.expiresAt - Date.now()) / 1000) - 60);
  await setCachedJson(cacheKey, resolved, ttlSec);
  return resolved;
}

export async function getRadioForTrack(trackId: string, limit = 15): Promise<PublicTrack[]> {
  const track = await db.query.tracks.findFirst({ where: eq(tracks.id, trackId) });
  if (!track) return [];

  const artist = track.artists[0] ?? '';
  const genre = track.genres[0] ?? '';
  const query = `${artist} ${genre} mix`.trim() || track.title;
  const results = await searchUnifiedTracks(query, limit + 1, 0);
  return results.filter((t) => t.id !== trackId).slice(0, limit);
}
