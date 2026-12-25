import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { importJobs, playlistItems } from '../db/schema.js';
import { searchUnifiedTracks } from './sourceManager.js';

export type SupportedPlatform = 'spotify' | 'deezer' | 'youtube' | 'soundcloud' | 'apple_music' | 'liner';

export interface ExternalTrackEntry {
  title: string;
  artist: string;
}

export interface ExternalPlaylistPreview {
  platform: SupportedPlatform;
  name: string;
  tracks: ExternalTrackEntry[];
}

const ALLOWED_HOSTS: Record<SupportedPlatform, string[]> = {
  spotify: ['open.spotify.com'],
  deezer: ['www.deezer.com', 'deezer.com', 'api.deezer.com'],
  youtube: ['www.youtube.com', 'youtube.com', 'music.youtube.com', 'youtu.be'],
  soundcloud: ['soundcloud.com', 'www.soundcloud.com', 'm.soundcloud.com'],
  apple_music: ['music.apple.com'],
  liner: ['link.tryliner.fun', 'tryliner.fun', 'www.tryliner.fun', 'app.tryliner.fun'],
};

function normalizeExternalUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.toLowerCase().startsWith('liner://playlist')) {
    return trimmed.replace(/^liner:\/\//i, 'https://link.tryliner.fun/');
  }
  return trimmed;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)));
}

export function detectPlatform(rawUrl: string): SupportedPlatform | null {
  let parsed: URL;
  try {
    parsed = new URL(normalizeExternalUrl(rawUrl));
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();

  for (const [platform, hosts] of Object.entries(ALLOWED_HOSTS) as Array<
    [SupportedPlatform, string[]]
  >) {
    if (hosts.includes(host)) return platform;
  }
  return null;
}

async function fetchLinerPlaylist(rawUrl: string): Promise<ExternalPlaylistPreview> {
  const targetUrl = normalizeExternalUrl(rawUrl);
  const res = await fetch(targetUrl, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
  });
  if (!res.ok) throw new Error('Failed to fetch Liner playlist');
  const html = await res.text();

  const h1Match = html.match(/<h1[^>]*class="title"[^>]*>([\s\S]*?)<\/h1>/i);
  const ogTitleMatch = html.match(/<meta[^>]*property="og:title"[^>]*content="([^"]+)"/i);
  const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
  const rawName = h1Match?.[1] ?? ogTitleMatch?.[1] ?? titleMatch?.[1] ?? 'Liner Import';
  const name = decodeHtmlEntities(rawName.replace(/<[^>]+>/g, '')).trim() || 'Liner Import';

  const tracks: ExternalTrackEntry[] = [];
  const anchorRegex = /<a[^>]*class="row"[^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = anchorRegex.exec(html)) !== null) {
    // Strip nested Explicit badge <span class="e">E</span> before extracting .name and .by
    const rowHtml = m[1].replace(/<span[^>]*class="e"[^>]*>[\s\S]*?<\/span>/gi, '');
    const nameMatch = rowHtml.match(/<span[^>]*class="name"[^>]*>([\s\S]*?)<\/span>/i);
    const byMatch = rowHtml.match(/<span[^>]*class="by"[^>]*>([\s\S]*?)<\/span>/i);
    const cleanTitle = decodeHtmlEntities((nameMatch?.[1] ?? '').replace(/<[^>]+>/g, '')).trim();
    const cleanArtist = decodeHtmlEntities((byMatch?.[1] ?? '').replace(/<[^>]+>/g, '')).trim();
    if (cleanTitle) {
      tracks.push({ title: cleanTitle, artist: cleanArtist });
    }
  }

  return { platform: 'liner', name, tracks };
}

async function fetchDeezerPlaylist(url: string): Promise<ExternalPlaylistPreview> {
  const idMatch = url.match(/playlist\/(\d+)/);
  if (!idMatch) throw new Error('Invalid Deezer playlist URL');

  const res = await fetch(`https://api.deezer.com/playlist/${idMatch[1]}`);
  if (!res.ok) throw new Error('Failed to fetch Deezer playlist');
  const data = (await res.json()) as {
    title?: string;
    tracks?: { data?: Array<{ title?: string; artist?: { name?: string } }> };
  };

  return {
    platform: 'deezer',
    name: data.title ?? 'Deezer Import',
    tracks: (data.tracks?.data ?? [])
      .filter((t) => t.title)
      .map((t) => ({ title: t.title!, artist: t.artist?.name ?? '' })),
  };
}

async function fetchHtmlMetaPlaylist(
  url: string,
  platform: SupportedPlatform
): Promise<ExternalPlaylistPreview> {
  const targetUrl =
    platform === 'spotify'
      ? url.replace('open.spotify.com/playlist/', 'open.spotify.com/embed/playlist/')
      : url;

  const res = await fetch(targetUrl, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
  });
  if (!res.ok) throw new Error(`Failed to fetch ${platform} page`);
  const html = await res.text();

  const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
  const name = titleMatch?.[1]?.replace(/\s*[-|].*$/, '').trim() || `${platform} Import`;
  const tracks: ExternalTrackEntry[] = [];

  if (platform === 'spotify') {
    const trackRegex = /"name":"([^"]{1,120})","artists":\[\{"name":"([^"]{1,100})"/g;
    let m: RegExpExecArray | null;
    while ((m = trackRegex.exec(html)) !== null) {
      tracks.push({ title: m[1], artist: m[2] });
    }
    if (tracks.length === 0) {
      const altRegex = /"title":"([^"]{1,120})","subtitle":"([^"]{1,100})"/g;
      while ((m = altRegex.exec(html)) !== null) {
        tracks.push({ title: m[1], artist: m[2] });
      }
    }
  } else if (platform === 'apple_music') {
    const ldJson = html.match(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/);
    if (ldJson?.[1]) {
      try {
        const parsed = JSON.parse(ldJson[1]) as {
          track?: Array<{ name?: string; byArtist?: { name?: string } }>;
        };
        for (const t of parsed.track ?? []) {
          if (t.name) tracks.push({ title: t.name, artist: t.byArtist?.name ?? '' });
        }
      } catch {
        // Fallback below
      }
    }
  } else if (platform === 'youtube') {
    const ytRegex = /"title":\{"runs":\[\{"text":"([^"]{1,120})"\}\]/g;
    let m: RegExpExecArray | null;
    while ((m = ytRegex.exec(html)) !== null && tracks.length < 100) {
      tracks.push({ title: m[1], artist: '' });
    }
  } else if (platform === 'soundcloud') {
    const scRegex = /<a itemprop="url" href="[^"]+">([^<]+)<\/a>/g;
    let m: RegExpExecArray | null;
    while ((m = scRegex.exec(html)) !== null && tracks.length < 100) {
      tracks.push({ title: m[1].trim(), artist: '' });
    }
  }

  return { platform, name, tracks };
}

export async function previewExternalPlaylist(url: string): Promise<ExternalPlaylistPreview> {
  const platform = detectPlatform(url);
  if (!platform) throw new Error('Unsupported platform URL');
  if (platform === 'deezer') return fetchDeezerPlaylist(url);
  if (platform === 'liner') return fetchLinerPlaylist(url);
  return fetchHtmlMetaPlaylist(url, platform);
}

export async function runImportJob(
  jobId: string,
  playlistId: string,
  userId: string,
  entries: ExternalTrackEntry[]
): Promise<void> {
  await db
    .update(importJobs)
    .set({ status: 'processing', totalTracks: entries.length, updatedAt: new Date() })
    .where(eq(importJobs.id, jobId));

  let matched = 0;
  const failed: Array<{ title: string; artist: string }> = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const query = `${entry.title} ${entry.artist}`.trim();
    const results = await searchUnifiedTracks(query, 1, 0);
    if (results[0]) {
      await db.insert(playlistItems).values({
        playlistId,
        trackId: results[0].id,
        position: matched,
        addedBy: userId,
      });
      matched++;
    } else {
      failed.push(entry);
    }

    if (i % 3 === 0 || i === entries.length - 1) {
      await db
        .update(importJobs)
        .set({ matchedTracks: matched, failedTracks: failed, updatedAt: new Date() })
        .where(eq(importJobs.id, jobId));
    }
  }

  await db
    .update(importJobs)
    .set({
      status: 'completed',
      matchedTracks: matched,
      failedTracks: failed,
      updatedAt: new Date(),
    })
    .where(eq(importJobs.id, jobId));
}
