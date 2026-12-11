import { getCachedJson, setCachedJson } from '../../cache/redis.js';
const CLIENT_ID_CACHE_KEY = 'internal:sc:client_id';
async function getSoundCloudClientId() {
    const cached = await getCachedJson(CLIENT_ID_CACHE_KEY);
    if (cached)
        return cached;
    try {
        const htmlRes = await fetch('https://soundcloud.com', {
            headers: { 'User-Agent': 'Mozilla/5.0' },
        });
        if (!htmlRes.ok)
            return null;
        const html = await htmlRes.text();
        const scriptMatches = [...html.matchAll(/src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g)];
        for (const m of scriptMatches.slice(-4).reverse()) {
            const jsRes = await fetch(m[1]);
            if (!jsRes.ok)
                continue;
            const js = await jsRes.text();
            const cid = js.match(/client_id\s*:\s*"([a-zA-Z0-9]{20,40})"/);
            if (cid?.[1]) {
                await setCachedJson(CLIENT_ID_CACHE_KEY, cid[1], 60 * 60 * 12);
                return cid[1];
            }
        }
    }
    catch {
        return null;
    }
    return null;
}
export async function searchSoundCloud(query, limit = 10) {
    const clientId = await getSoundCloudClientId();
    if (!clientId)
        return [];
    try {
        const url = `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(query)}&client_id=${clientId}&limit=${limit}`;
        const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
        if (!res.ok)
            return [];
        const data = (await res.json());
        return (data.collection ?? [])
            .filter((t) => t.id && t.title)
            .map((t) => ({
            source: 'soundcloud',
            externalId: String(t.id),
            title: t.title,
            artists: [t.user?.username ?? 'SoundCloud Artist'],
            album: null,
            durationMs: t.duration ?? 0,
            coverUrl: t.artwork_url ? t.artwork_url.replace('-large', '-t500x500') : null,
            genres: t.genre ? [t.genre.toLowerCase()] : [],
        }));
    }
    catch {
        return [];
    }
}
export async function resolveSoundCloudStream(trackId) {
    const clientId = await getSoundCloudClientId();
    if (!clientId)
        return null;
    try {
        const res = await fetch(`https://api-v2.soundcloud.com/tracks/${encodeURIComponent(trackId)}?client_id=${clientId}`);
        if (!res.ok)
            return null;
        const track = (await res.json());
        const progressive = track.media?.transcodings?.find((t) => t.format?.protocol === 'progressive') ??
            track.media?.transcodings?.[0];
        if (!progressive?.url)
            return null;
        const streamRes = await fetch(`${progressive.url}?client_id=${clientId}`);
        if (!streamRes.ok)
            return null;
        const streamData = (await streamRes.json());
        if (!streamData.url)
            return null;
        return {
            url: streamData.url,
            mimeType: progressive.format?.mime_type ?? 'audio/mpeg',
            bitrate: 128000,
            expiresAt: Date.now() + 1000 * 60 * 30,
        };
    }
    catch {
        return null;
    }
}
//# sourceMappingURL=soundcloud.js.map