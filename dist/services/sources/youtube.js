import { env } from '../../config/env.js';
const pipedBases = env.PIPED_API_URLS.split(',')
    .map((s) => s.trim().replace(/\/$/, ''))
    .filter(Boolean);
async function fetchJsonWithTimeout(url, init, timeoutMs = 5000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, { ...init, signal: controller.signal });
        if (!res.ok)
            return null;
        return (await res.json());
    }
    catch {
        return null;
    }
    finally {
        clearTimeout(timer);
    }
}
export async function searchYouTube(query, limit = 15) {
    for (const base of pipedBases) {
        const data = await fetchJsonWithTimeout(`${base}/search?q=${encodeURIComponent(query)}&filter=music_songs`);
        if (data?.items?.length) {
            return data.items
                .filter((i) => i.url && i.title)
                .slice(0, limit)
                .map((i) => {
                const idMatch = i.url.match(/v=([^&]+)/);
                const externalId = idMatch?.[1] ?? i.url.split('/').pop() ?? '';
                return {
                    source: 'youtube',
                    externalId,
                    title: i.title,
                    artists: i.uploaderName ? [i.uploaderName.replace(/\s*-\s*Topic$/i, '')] : ['Unknown'],
                    album: null,
                    durationMs: (i.duration ?? 0) * 1000,
                    coverUrl: i.thumbnail ?? null,
                    genres: [],
                };
            })
                .filter((t) => t.externalId.length > 0);
        }
    }
    return searchYouTubeInnerTube(query, limit);
}
async function searchYouTubeInnerTube(query, limit) {
    const payload = {
        context: {
            client: {
                clientName: 'WEB_REMIX',
                clientVersion: '1.20240101.01.00',
                hl: 'en',
                gl: 'US',
            },
        },
        query,
        params: 'EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D',
    };
    const data = await fetchJsonWithTimeout('https://music.youtube.com/youtubei/v1/search?prettyPrint=false', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
        body: JSON.stringify(payload),
    }, 6000);
    if (!data)
        return [];
    const results = [];
    const jsonStr = JSON.stringify(data);
    const videoIdRegex = /"videoId":"([a-zA-Z0-9_-]{11})"/g;
    const seen = new Set();
    let match;
    while ((match = videoIdRegex.exec(jsonStr)) !== null && results.length < limit) {
        const videoId = match[1];
        if (seen.has(videoId))
            continue;
        seen.add(videoId);
        const windowSlice = jsonStr.slice(Math.max(0, match.index - 400), match.index + 400);
        const titleMatch = windowSlice.match(/"text":"([^"]{2,120})"/);
        results.push({
            source: 'youtube',
            externalId: videoId,
            title: titleMatch?.[1] ?? query,
            artists: ['YouTube Music'],
            album: null,
            durationMs: 0,
            coverUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
            genres: [],
        });
    }
    return results;
}
export async function resolveYouTubeStream(videoId, quality = 'high') {
    for (const base of pipedBases) {
        const data = await fetchJsonWithTimeout(`${base}/streams/${encodeURIComponent(videoId)}`);
        const streams = (data?.audioStreams ?? []).filter((s) => s.url && s.bitrate);
        if (streams.length > 0) {
            streams.sort((a, b) => (a.bitrate ?? 0) - (b.bitrate ?? 0));
            const picked = quality === 'low'
                ? streams[0]
                : quality === 'medium'
                    ? streams[Math.floor(streams.length / 2)]
                    : streams[streams.length - 1];
            if (picked?.url) {
                return {
                    url: picked.url,
                    mimeType: picked.mimeType ?? 'audio/webm',
                    bitrate: picked.bitrate ?? 128000,
                    expiresAt: Date.now() + 1000 * 60 * 60 * 4,
                };
            }
        }
    }
    return null;
}
export async function getYouTubeSuggestions(query) {
    const data = await fetchJsonWithTimeout(`https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&q=${encodeURIComponent(query)}`, undefined, 2500);
    return Array.isArray(data?.[1]) ? data[1].slice(0, 10) : [];
}
//# sourceMappingURL=youtube.js.map