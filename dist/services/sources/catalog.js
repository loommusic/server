async function fetchJson(url, timeoutMs = 4000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, {
            signal: controller.signal,
            headers: { 'User-Agent': 'LoomBackend/1.0' },
        });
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
export async function searchDeezerCatalog(query, limit = 15) {
    const data = await fetchJson(`https://api.deezer.com/search?q=${encodeURIComponent(query)}&limit=${limit}`);
    return (data?.data ?? [])
        .filter((t) => t.title && t.artist?.name)
        .map((t) => ({
        title: t.title,
        artists: [t.artist.name],
        album: t.album?.title ?? null,
        durationMs: (t.duration ?? 0) * 1000,
        coverUrl: t.album?.cover_xl ?? t.album?.cover_big ?? null,
        genres: [],
        isrc: t.isrc ?? null,
    }));
}
export async function searchItunesCatalog(query, limit = 15) {
    const data = await fetchJson(`https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&entity=song&limit=${limit}`);
    return (data?.results ?? [])
        .filter((t) => t.trackName && t.artistName)
        .map((t) => ({
        title: t.trackName,
        artists: [t.artistName],
        album: t.collectionName ?? null,
        durationMs: t.trackTimeMillis ?? 0,
        coverUrl: t.artworkUrl100 ? t.artworkUrl100.replace('100x100bb', '600x600bb') : null,
        genres: t.primaryGenreName ? [t.primaryGenreName.toLowerCase()] : [],
        isrc: null,
    }));
}
//# sourceMappingURL=catalog.js.map