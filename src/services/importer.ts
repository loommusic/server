import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { importJobs, playlistItems } from '../db/schema.js';
import { searchUnifiedTracks } from './sourceManager.js';

export type SupportedPlatform = 'spotify' | 'deezer' | 'youtube' | 'soundcloud' | 'apple_music' | 'liner';

export interface ExternalTrackEntry {
  title: string;
  artist: string;
  /** Set when only a Spotify track link is known; title and artist are read during the job. */
  spotifyId?: string;
}

export interface ExternalPlaylistPreview {
  platform: SupportedPlatform;
  name: string;
  tracks: ExternalTrackEntry[];
  /** Shown to the user when the import cannot be complete. */
  warning?: string;
}

const MAX_IMPORT_TRACKS = 5000;
const SPOTIFY_PUBLIC_LIMIT = 100;
const SPOTIFY_BATCH = 5;
const BROWSER_HEADERS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' };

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
  if (extractSpotifyTrackIds(rawUrl).length > 0) return 'spotify';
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
  const data = (await res.json()) as { title?: string };

  // The playlist endpoint stops at 400 tracks, so read the paginated one.
  const tracks: ExternalTrackEntry[] = [];
  for (let index = 0; index < MAX_IMPORT_TRACKS; index += 100) {
    const pageRes = await fetch(
      `https://api.deezer.com/playlist/${idMatch[1]}/tracks?limit=100&index=${index}`
    );
    if (!pageRes.ok) throw new Error('Failed to fetch Deezer playlist');
    const page = (await pageRes.json()) as {
      data?: Array<{ title?: string; artist?: { name?: string } }>;
      next?: string;
      error?: { message?: string };
    };
    if (page.error) throw new Error(page.error.message ?? 'Failed to fetch Deezer playlist');
    for (const t of page.data ?? []) {
      if (t.title) tracks.push({ title: t.title, artist: t.artist?.name ?? '' });
    }
    if (!page.next) break;
  }

  return { platform: 'deezer', name: data.title ?? 'Deezer Import', tracks };
}

interface SpotifyEmbedEntity {
  name?: string;
  artists?: Array<{ name?: string }>;
  trackList?: Array<{ title?: string; subtitle?: string }>;
}

function parseSpotifyEmbed(html: string): SpotifyEmbedEntity | null {
  const script = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!script) return null;
  try {
    const parsed = JSON.parse(script[1]) as {
      props?: { pageProps?: { state?: { data?: { entity?: SpotifyEmbedEntity } } } };
    };
    return parsed.props?.pageProps?.state?.data?.entity ?? null;
  } catch {
    return null;
  }
}

/** Extracts track IDs from links copied out of Spotify (Ctrl+A, Ctrl+C in a playlist). */
export function extractSpotifyTrackIds(input: string): string[] {
  const regex =
    /(?:open\.spotify\.com\/(?:intl-[a-z-]+\/)?track\/|spotify:track:)([A-Za-z0-9]{22})/gi;
  return Array.from(input.matchAll(regex), (m) => m[1]).slice(0, MAX_IMPORT_TRACKS);
}

async function fetchSpotifyTrack(id: string): Promise<ExternalTrackEntry | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(`https://open.spotify.com/embed/track/${id}`, {
        headers: BROWSER_HEADERS,
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        const entity = parseSpotifyEmbed(await res.text());
        if (!entity?.name) return null;
        const artist = (entity.artists ?? []).map((a) => a.name).filter(Boolean).join(', ');
        return { title: entity.name, artist };
      }
      if (res.status !== 429 && res.status < 500) return null;
    } catch {
      // Network error or timeout: retry below
    }
    await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
  }
  return null;
}

/** Real playlist size, or null when Spotify does not expose it. */
async function fetchSpotifyPlaylistSize(id: string): Promise<number | null> {
  try {
    const res = await fetch(`https://open.spotify.com/playlist/${id}`, {
      headers: BROWSER_HEADERS,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const count = (await res.text()).match(/name="music:song_count" content="(\d+)"/);
    return count ? Number(count[1]) : null;
  } catch {
    return null;
  }
}

async function fetchSpotifyPlaylist(url: string): Promise<ExternalPlaylistPreview> {
  const id = new URL(url.trim()).pathname.match(/\/playlist\/([A-Za-z0-9]{22})/)?.[1];
  if (!id) throw new Error('Invalid Spotify playlist URL');

  const res = await fetch(`https://open.spotify.com/embed/playlist/${id}`, {
    headers: BROWSER_HEADERS,
  });
  if (!res.ok) throw new Error('Failed to fetch spotify page');
  const entity = parseSpotifyEmbed(await res.text());
  if (!entity?.trackList) throw new Error('Could not read this Spotify playlist. Is it public?');

  const tracks = entity.trackList
    .filter((t) => t.title)
    .map((t) => ({ title: t.title!, artist: (t.subtitle ?? '').replace(/\u00a0/g, ' ') }));

  // Spotify's public page never lists more than 100 tracks.
  let warning: string | undefined;
  if (entity.trackList.length >= SPOTIFY_PUBLIC_LIMIT) {
    const size = await fetchSpotifyPlaylistSize(id);
    if (size === null || size > entity.trackList.length) {
      warning =
        `Spotify only shares the first ${entity.trackList.length} tracks of a playlist link` +
        `${size ? ` (this one has ${size})` : ''}. To import them all, open the playlist in Spotify ` +
        'on a computer, press Ctrl+A then Ctrl+C, and paste here instead of the link.';
    }
  }

  return { platform: 'spotify', name: entity.name ?? 'Spotify Import', tracks, warning };
}

async function fetchHtmlMetaPlaylist(
  url: string,
  platform: SupportedPlatform
): Promise<ExternalPlaylistPreview> {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
  });
  if (!res.ok) throw new Error(`Failed to fetch ${platform} page`);
  const html = await res.text();

  const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
  const name = titleMatch?.[1]?.replace(/\s*[-|].*$/, '').trim() || `${platform} Import`;
  const tracks: ExternalTrackEntry[] = [];

  if (platform === 'apple_music') {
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
  const spotifyIds = extractSpotifyTrackIds(url);
  if (spotifyIds.length > 0) {
    return {
      platform: 'spotify',
      name: 'Spotify Import',
      tracks: spotifyIds.map((spotifyId) => ({ title: '', artist: '', spotifyId })),
    };
  }
  const platform = detectPlatform(url);
  if (!platform) throw new Error('Unsupported platform URL');
  if (platform === 'deezer') return fetchDeezerPlaylist(url);
  if (platform === 'spotify') return fetchSpotifyPlaylist(url);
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
    // Read the next few Spotify links together, then match them one by one.
    if (i % SPOTIFY_BATCH === 0) {
      await Promise.all(
        entries.slice(i, i + SPOTIFY_BATCH).map(async (e, offset) => {
          if (!e.spotifyId) return;
          entries[i + offset] = (await fetchSpotifyTrack(e.spotifyId)) ?? {
            title: `https://open.spotify.com/track/${e.spotifyId}`,
            artist: '',
          };
        })
      );
    }

    const entry = entries[i];
    const query = `${entry.title} ${entry.artist}`.trim();
    const unresolved = entry.title.startsWith('https://open.spotify.com/track/');
    // One failed search must not abort the rest of the playlist.
    const results = unresolved ? [] : await searchUnifiedTracks(query, 1, 0).catch(() => []);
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
