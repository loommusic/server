import { eq } from 'drizzle-orm';
import { env } from '../config/env.js';
import { getCachedJson, setCachedJson } from '../cache/redis.js';
import { db } from '../db/index.js';
import { lyrics, tracks, } from '../db/schema.js';
function parseTimestampMs(raw) {
    const m = raw.match(/(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?/);
    if (!m)
        return 0;
    const min = Number(m[1]);
    const sec = Number(m[2]);
    const frac = m[3] ? Number(m[3].padEnd(3, '0')) : 0;
    return min * 60_000 + sec * 1000 + frac;
}
function splitWordToSyllables(word, startMs, endMs) {
    const parts = word.match(/[^aeiouyAEIOUYàâäéèêëîïôöùûü]*[aeiouyAEIOUYàâäéèêëîïôöùûü]+(?:[^aeiouyAEIOUYàâäéèêëîïôöùûü]*(?=$))?/g);
    if (!parts || parts.length <= 1) {
        return [{ text: word, startMs, endMs }];
    }
    const step = Math.max(1, Math.floor((endMs - startMs) / parts.length));
    return parts.map((p, idx) => ({
        text: p,
        startMs: startMs + idx * step,
        endMs: idx === parts.length - 1 ? endMs : startMs + (idx + 1) * step,
    }));
}
export function parseLrc(lrcContent) {
    const rawLines = lrcContent.split(/\r?\n/);
    const parsed = [];
    let hasWordTags = false;
    for (const raw of rawLines) {
        const lineMatch = raw.match(/^\[(\d{1,2}:\d{2}(?:\.\d{1,3})?)\](.*)$/);
        if (!lineMatch)
            continue;
        const startMs = parseTimestampMs(lineMatch[1]);
        const body = lineMatch[2].trim();
        if (!body)
            continue;
        const wordTagRegex = /<(\d{1,2}:\d{2}(?:\.\d{1,3})?)>([^<]+)/g;
        const wordMatches = [...body.matchAll(wordTagRegex)];
        if (wordMatches.length > 0) {
            hasWordTags = true;
            const words = wordMatches.map((wm, idx) => {
                const wStart = parseTimestampMs(wm[1]);
                const nextMatch = wordMatches[idx + 1];
                const wEnd = nextMatch ? parseTimestampMs(nextMatch[1]) : wStart + 450;
                const text = wm[2].trim();
                return {
                    text,
                    startMs: wStart,
                    endMs: wEnd,
                    syllables: splitWordToSyllables(text, wStart, wEnd),
                };
            });
            parsed.push({
                text: words.map((w) => w.text).join(' '),
                startMs,
                endMs: words[words.length - 1]?.endMs,
                words,
            });
        }
        else {
            parsed.push({ text: body, startMs });
        }
    }
    for (let i = 0; i < parsed.length; i++) {
        const line = parsed[i];
        const next = parsed[i + 1];
        if (!line.endMs) {
            line.endMs = next ? next.startMs : line.startMs + 4000;
        }
        if (!line.words || line.words.length === 0) {
            const tokens = line.text.split(/\s+/).filter(Boolean);
            if (tokens.length > 0) {
                const lineDur = Math.max(200, Math.min(line.endMs - line.startMs, 12_000));
                const totalChars = tokens.reduce((sum, t) => sum + Math.max(1, t.length), 0);
                let cursor = line.startMs;
                line.words = tokens.map((token, idx) => {
                    const share = Math.max(1, token.length) / totalChars;
                    const wStart = Math.round(cursor);
                    const wEnd = idx === tokens.length - 1
                        ? line.startMs + lineDur
                        : Math.round(cursor + share * lineDur);
                    cursor += share * lineDur;
                    return {
                        text: token,
                        startMs: wStart,
                        endMs: Math.max(wStart + 1, wEnd),
                        syllables: splitWordToSyllables(token, wStart, Math.max(wStart + 1, wEnd)),
                    };
                });
            }
        }
    }
    return {
        syncType: parsed.length > 0 ? 'syllable' : 'line',
        lines: parsed,
    };
}
async function fetchFromLrcLib(title, artist, durationSec) {
    try {
        const params = new URLSearchParams({
            track_name: title,
            artist_name: artist,
        });
        if (durationSec > 0)
            params.set('duration', String(Math.round(durationSec)));
        const res = await fetch(`${env.LRCLIB_API_URL}/get?${params.toString()}`, {
            headers: { 'User-Agent': 'LoomBackend/1.0' },
        });
        if (!res.ok)
            return null;
        return (await res.json());
    }
    catch {
        return null;
    }
}
export async function getLyricsForTrack(trackId) {
    const cacheKey = `lyrics:${trackId}`;
    const cached = await getCachedJson(cacheKey);
    if (cached)
        return cached;
    const existing = await db.query.lyrics.findFirst({
        where: eq(lyrics.trackId, trackId),
    });
    if (existing) {
        const payload = {
            trackId: existing.trackId,
            syncType: existing.syncType,
            offsetMs: existing.offsetMs,
            plainText: existing.plainText,
            syncedLines: existing.syncedLines,
        };
        await setCachedJson(cacheKey, payload, 60 * 60 * 6);
        return payload;
    }
    const track = await db.query.tracks.findFirst({ where: eq(tracks.id, trackId) });
    if (!track)
        return null;
    const lrcData = await fetchFromLrcLib(track.title, track.artists[0] ?? '', track.durationMs / 1000);
    let syncType = 'none';
    let syncedLines = [];
    const plainText = lrcData?.plainLyrics ?? null;
    if (lrcData?.syncedLyrics) {
        const parsed = parseLrc(lrcData.syncedLyrics);
        syncType = parsed.syncType;
        syncedLines = parsed.lines;
    }
    const [saved] = await db
        .insert(lyrics)
        .values({
        trackId: track.id,
        plainText,
        syncedLines,
        syncType,
        source: lrcData ? 'lrclib' : null,
    })
        .onConflictDoUpdate({
        target: lyrics.trackId,
        set: { plainText, syncedLines, syncType, updatedAt: new Date() },
    })
        .returning();
    const payload = {
        trackId: saved.trackId,
        syncType: saved.syncType,
        offsetMs: saved.offsetMs,
        plainText: saved.plainText,
        syncedLines: saved.syncedLines,
    };
    await setCachedJson(cacheKey, payload, 60 * 60 * 6);
    return payload;
}
//# sourceMappingURL=lyrics.js.map