import { getCachedJson, setCachedJson } from '../../cache/redis.js';
import type { RawSourceTrack, ResolvedStream } from './youtube.js';

const CLIENT_ID_CACHE_KEY = 'internal:sc:client_id';

async function getSoundCloudClientId(): Promise<string | null> {
  const cached = await getCachedJson<string>(CLIENT_ID_CACHE_KEY);
  if (cached) return cached;

  try {
    const htmlRes = await fetch('https://soundcloud.com', {
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (!htmlRes.ok) return null;
    const html = await htmlRes.text();
    const scriptMatches = [...html.matchAll(/src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g)];

    for (const m of scriptMatches.slice(-4).reverse()) {
      const jsRes = await fetch(m[1]);
      if (!jsRes.ok) continue;
      const js = await jsRes.text();
      const cid = js.match(/client_id\s*:\s*"([a-zA-Z0-9]{20,40})"/);
      if (cid?.[1]) {
        await setCachedJson(CLIENT_ID_CACHE_KEY, cid[1], 60 * 60 * 12);
        return cid[1];
      }
    }
  } catch {
    return null;
  }

  return null;
}

export async function searchSoundCloud(query: string, limit = 10): Promise<RawSourceTrack[]> {
  const clientId = await getSoundCloudClientId();
  if (!clientId) return [];

  try {
    const url = `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(query)}&client_id=${clientId}&limit=${limit}`;
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      collection?: Array<{
        id: number;
        title?: string;
        duration?: number;
        genre?: string;
        artwork_url?: string | null;
        user?: { username?: string };
      }>;
    };

    return (data.collection ?? [])
      .filter((t) => t.id && t.title)
      .map((t) => ({
        source: 'soundcloud' as const,
        externalId: String(t.id),
        title: t.title!,
        artists: [t.user?.username ?? 'SoundCloud Artist'],
        album: null,
        durationMs: t.duration ?? 0,
        coverUrl: t.artwork_url ? t.artwork_url.replace('-large', '-t500x500') : null,
        genres: t.genre ? [t.genre.toLowerCase()] : [],
      }));
  } catch {
    return [];
  }
}

export async function resolveSoundCloudStream(trackId: string): Promise<ResolvedStream | null> {
  const clientId = await getSoundCloudClientId();
  if (!clientId) return null;

  try {
    const res = await fetch(
      `https://api-v2.soundcloud.com/tracks/${encodeURIComponent(trackId)}?client_id=${clientId}`
    );
    if (!res.ok) return null;
    const track = (await res.json()) as {
      media?: {
        transcodings?: Array<{
          url: string;
          format?: { protocol?: string; mime_type?: string };
        }>;
      };
    };

    const progressive =
      track.media?.transcodings?.find((t) => t.format?.protocol === 'progressive') ??
      track.media?.transcodings?.[0];
    if (!progressive?.url) return null;

    const streamRes = await fetch(`${progressive.url}?client_id=${clientId}`);
    if (!streamRes.ok) return null;
    const streamData = (await streamRes.json()) as { url?: string };
    if (!streamData.url) return null;

    return {
      url: streamData.url,
      mimeType: progressive.format?.mime_type ?? 'audio/mpeg',
      bitrate: 128000,
      expiresAt: Date.now() + 1000 * 60 * 30,
    };
  } catch {
    return null;
  }
}
