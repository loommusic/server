import { eq } from 'drizzle-orm';
import { getCachedJson, setCachedJson } from '../cache/redis.js';
import { env } from '../config/env.js';
import { db } from '../db/index.js';
import { lyrics, tracks, } from '../db/schema.js';
const INTRO_GAP_MS = 3500;
const INTERLUDE_GAP_MS = 2500;
const INSTRUMENTAL_TEXT = '♪ ♪ ♪';
function parseTimestampMs(raw) {
    const m = raw.match(/(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?/);
    if (!m)
        return 0;
    const min = Number(m[1]);
    const sec = Number(m[2]);
    const frac = m[3] ? Number(m[3].padEnd(3, '0')) : 0;
    return min * 60_000 + sec * 1000 + frac;
}
function cleanTrackTitle(title) {
    return title
        .replace(/\s*[\(\[](?:official\s*(?:music\s*)?video|official\s*audio|lyrics?|audio|visualizer|clip\s*officiel|hd|4k|remastered.*?)[\)\]]/gi, '')
        .replace(/\s*[\(\[](?:feat\.?|ft\.?|with)\s+[^\)\]]+[\)\]]/gi, '')
        .replace(/\s+(?:feat\.?|ft\.?)\s+.+$/i, '')
        .trim();
}
function estimateVocalDurationMs(text) {
    const clean = text.trim();
    if (!clean)
        return 800;
    const words = clean.split(/\s+/).filter(Boolean).length;
    const chars = clean.length;
    const estimated = 300 + chars * 58 + words * 75;
    return Math.max(650, Math.min(4800, estimated));
}
function splitWordToSyllables(word, startMs, endMs) {
    const parts = word.match(/[^aeiouyAEIOUYàâäéèêëîïôöùûüœæ]*[aeiouyAEIOUYàâäéèêëîïôöùûüœæ]+(?:[^aeiouyAEIOUYàâäéèêëîïôöùûüœæ]*(?=$))?/g);
    if (!parts || parts.length <= 1) {
        return [{ text: word, startMs, endMs: Math.max(startMs + 1, endMs) }];
    }
    const totalLen = parts.reduce((acc, p) => acc + Math.max(1, p.length), 0);
    const span = Math.max(1, endMs - startMs);
    let cursor = startMs;
    return parts.map((p, idx) => {
        const share = Math.max(1, p.length) / totalLen;
        const sStart = Math.round(cursor);
        const sEnd = idx === parts.length - 1 ? endMs : Math.round(cursor + share * span);
        cursor += share * span;
        return { text: p, startMs: sStart, endMs: Math.max(sStart + 1, sEnd) };
    });
}
function buildWordsForLine(text, startMs, endMs) {
    const tokens = text.split(/\s+/).filter(Boolean);
    if (!tokens.length)
        return [];
    const span = Math.max(200, endMs - startMs);
    const totalChars = tokens.reduce((sum, t) => sum + Math.max(1, t.length), 0);
    let cursor = startMs;
    return tokens.map((token, idx) => {
        const share = Math.max(1, token.length) / totalChars;
        const wStart = Math.round(cursor);
        const wEnd = idx === tokens.length - 1 ? endMs : Math.round(cursor + share * span);
        cursor += share * span;
        const safeEnd = Math.max(wStart + 1, wEnd);
        return {
            text: token,
            startMs: wStart,
            endMs: safeEnd,
            syllables: splitWordToSyllables(token, wStart, safeEnd),
        };
    });
}
function finalizeSyncedLines(rawLines) {
    const sorted = rawLines
        .filter((l) => l.text.trim().length > 0 && !l.isInstrumental)
        .sort((a, b) => a.startMs - b.startMs);
    if (!sorted.length)
        return [];
    const result = [];
    if (sorted[0].startMs >= INTRO_GAP_MS) {
        result.push({
            text: INSTRUMENTAL_TEXT,
            startMs: 0,
            endMs: sorted[0].startMs,
            isInstrumental: true,
        });
    }
    for (let i = 0; i < sorted.length; i++) {
        const line = sorted[i];
        const next = sorted[i + 1];
        const maxEnd = next ? Math.max(line.startMs + 200, next.startMs) : line.startMs + estimateVocalDurationMs(line.text);
        let vocalEnd;
        if (line.endMs && line.endMs > line.startMs) {
            vocalEnd = Math.min(line.endMs, maxEnd);
        }
        else {
            vocalEnd = Math.min(line.startMs + estimateVocalDurationMs(line.text), maxEnd);
        }
        const words = line.words && line.words.length > 0
            ? line.words.map((w) => ({
                ...w,
                syllables: w.syllables && w.syllables.length > 0
                    ? w.syllables
                    : splitWordToSyllables(w.text, w.startMs, w.endMs),
            }))
            : buildWordsForLine(line.text, line.startMs, vocalEnd);
        result.push({
            text: line.text,
            startMs: line.startMs,
            endMs: vocalEnd,
            words,
        });
        if (next && next.startMs - vocalEnd >= INTERLUDE_GAP_MS) {
            result.push({
                text: INSTRUMENTAL_TEXT,
                startMs: vocalEnd,
                endMs: next.startMs,
                isInstrumental: true,
            });
        }
    }
    return result;
}
export function parseLrc(lrcContent) {
    const rawLines = lrcContent.split(/\r?\n/);
    const parsed = [];
    for (const raw of rawLines) {
        const lineMatch = raw.match(/^\[(\d{1,2}:\d{2}(?:\.\d{1,3})?)\](.*)$/);
        if (!lineMatch)
            continue;
        const startMs = parseTimestampMs(lineMatch[1]);
        const body = lineMatch[2].trim();
        if (!body)
            continue;
        // Detect explicit instrumental markers in LRC (e.g. "♪", "Instrumental", "...")
        if (/^[♪♫🎵🎶•.\s-]+$/u.test(body) || /^\[?instrumental\]?$/i.test(body)) {
            continue;
        }
        const wordTagRegex = /<(\d{1,2}:\d{2}(?:\.\d{1,3})?)>([^<]+)/g;
        const wordMatches = [...body.matchAll(wordTagRegex)];
        if (wordMatches.length > 0) {
            const words = wordMatches
                .map((wm, idx) => {
                const wStart = parseTimestampMs(wm[1]);
                const nextMatch = wordMatches[idx + 1];
                const text = wm[2].trim();
                const wEnd = nextMatch ? parseTimestampMs(nextMatch[1]) : wStart + Math.max(250, text.length * 70);
                return {
                    text,
                    startMs: wStart,
                    endMs: Math.max(wStart + 1, wEnd),
                    syllables: splitWordToSyllables(text, wStart, Math.max(wStart + 1, wEnd)),
                };
            })
                .filter((w) => w.text.length > 0);
            if (words.length > 0) {
                parsed.push({
                    text: words.map((w) => w.text).join(' '),
                    startMs,
                    endMs: words[words.length - 1]?.endMs,
                    words,
                });
            }
        }
        else {
            parsed.push({ text: body, startMs });
        }
    }
    const finalized = finalizeSyncedLines(parsed);
    return {
        syncType: finalized.length > 0 ? 'syllable' : 'line',
        lines: finalized,
    };
}
function parseLyricsPlus(data) {
    const rawList = data.lyrics ?? data.lines ?? [];
    if (!rawList.length)
        return null;
    let hasNativeSyllables = false;
    const parsed = [];
    for (const item of rawList) {
        const startMs = Math.round(item.time ?? item.startTime ?? 0);
        const endMs = item.endTime !== undefined
            ? Math.round(item.endTime)
            : item.duration !== undefined && item.duration > 0
                ? Math.round(startMs + item.duration)
                : undefined;
        const text = (item.text ?? '').trim();
        if (!text)
            continue;
        const rawSyls = item.syllabus ?? item.syllables ?? [];
        if (rawSyls.length > 0) {
            hasNativeSyllables = true;
            // Group consecutive syllable tokens into words (space at end/start marks word boundary)
            const words = [];
            let currentWordSyls = [];
            const flushWord = () => {
                if (!currentWordSyls.length)
                    return;
                const wordText = currentWordSyls.map((s) => s.text).join('').trim();
                if (wordText) {
                    words.push({
                        text: wordText,
                        startMs: currentWordSyls[0].startMs,
                        endMs: currentWordSyls[currentWordSyls.length - 1].endMs,
                        syllables: currentWordSyls.map((s) => ({
                            text: s.text.trim(),
                            startMs: s.startMs,
                            endMs: s.endMs,
                        })).filter((s) => s.text.length > 0),
                    });
                }
                currentWordSyls = [];
            };
            for (const s of rawSyls) {
                const sStart = Math.round(s.time ?? s.startTime ?? startMs);
                const sEnd = s.endTime !== undefined
                    ? Math.round(s.endTime)
                    : s.duration !== undefined && s.duration > 0
                        ? Math.round(sStart + s.duration)
                        : sStart + 180;
                const rawText = s.text ?? '';
                if (!rawText)
                    continue;
                if (rawText.startsWith(' '))
                    flushWord();
                const trimmed = rawText.trim();
                if (trimmed) {
                    // If LyricsPlus returned whole words as single syllabus entries, split them into syllables
                    const subSyls = trimmed.length > 4 && rawText.endsWith(' ')
                        ? splitWordToSyllables(trimmed, sStart, Math.max(sStart + 1, sEnd))
                        : [{ text: trimmed, startMs: sStart, endMs: Math.max(sStart + 1, sEnd) }];
                    currentWordSyls.push(...subSyls);
                }
                if (rawText.endsWith(' '))
                    flushWord();
            }
            flushWord();
            const lastWordEnd = words[words.length - 1]?.endMs;
            parsed.push({
                text,
                startMs,
                endMs: lastWordEnd ?? endMs,
                words: words.length ? words : undefined,
            });
        }
        else {
            // Line-only LyricsPlus sets item.duration = nextLine.time - item.time (stretching across melodies).
            // Leave endMs undefined so finalizeSyncedLines uses realistic vocal duration & inserts interludes.
            parsed.push({ text, startMs });
        }
    }
    const finalized = finalizeSyncedLines(parsed);
    if (!finalized.length)
        return null;
    const plainText = finalized
        .filter((l) => !l.isInstrumental)
        .map((l) => l.text)
        .join('\n');
    return { lines: finalized, plainText, hasNativeSyllables };
}
async function fetchFromLyricsPlus(title, artist, album, durationSec) {
    const mirrors = env.LYRICSPLUS_API_URLS.split(',')
        .map((u) => u.trim().replace(/\/$/, ''))
        .filter(Boolean);
    const cleanTitle = cleanTrackTitle(title);
    for (const base of mirrors) {
        try {
            const params = new URLSearchParams({
                title: cleanTitle,
                artist,
                source: 'apple,lyricsplus,musixmatch,spotify',
            });
            if (album)
                params.set('album', album);
            if (durationSec > 0)
                params.set('duration', String(Math.round(durationSec)));
            const res = await fetch(`${base}/v2/lyrics/get?${params.toString()}`, {
                headers: { 'User-Agent': 'LoomBackend/1.0' },
                signal: AbortSignal.timeout(5000),
            });
            if (!res.ok)
                continue;
            const json = (await res.json());
            const parsed = parseLyricsPlus(json);
            if (parsed && parsed.lines.length > 0) {
                return {
                    lines: parsed.lines,
                    plainText: parsed.plainText,
                    source: parsed.hasNativeSyllables ? 'lyricsplus_ttml' : 'lyricsplus',
                };
            }
        }
        catch {
            // Try next mirror
        }
    }
    return null;
}
function parseNetEaseYrc(yrcContent) {
    const parsed = [];
    for (const raw of yrcContent.split(/\r?\n/)) {
        const lineMatch = raw.match(/^\[(\d+),(\d+)\](.*)$/);
        if (!lineMatch)
            continue;
        const startMs = Number(lineMatch[1]);
        const durMs = Number(lineMatch[2]);
        const body = lineMatch[3];
        if (!body)
            continue;
        const tokenRegex = /\((\d+),(\d+),\d+\)([^(]*)/g;
        const matches = [...body.matchAll(tokenRegex)];
        if (!matches.length)
            continue;
        const words = [];
        let currentSyls = [];
        const flush = () => {
            if (!currentSyls.length)
                return;
            const wText = currentSyls.map((s) => s.text).join('').trim();
            if (wText) {
                words.push({
                    text: wText,
                    startMs: currentSyls[0].startMs,
                    endMs: currentSyls[currentSyls.length - 1].endMs,
                    syllables: currentSyls.map((s) => ({
                        text: s.text.trim(),
                        startMs: s.startMs,
                        endMs: s.endMs,
                    })).filter((s) => s.text.length > 0),
                });
            }
            currentSyls = [];
        };
        for (const m of matches) {
            const sStart = Number(m[1]);
            const sEnd = Math.max(sStart + 1, sStart + Number(m[2]));
            const txt = m[3] ?? '';
            if (txt.startsWith(' '))
                flush();
            if (txt.trim())
                currentSyls.push({ text: txt.trim(), startMs: sStart, endMs: sEnd });
            if (txt.endsWith(' '))
                flush();
        }
        flush();
        if (words.length > 0) {
            parsed.push({
                text: words.map((w) => w.text).join(' '),
                startMs,
                endMs: startMs + durMs,
                words,
            });
        }
    }
    return finalizeSyncedLines(parsed);
}
async function fetchFromNetEase(title, artist, durationMs) {
    try {
        const q = `${cleanTrackTitle(title)} ${artist}`.trim();
        const searchRes = await fetch(`https://music.163.com/api/search/get?s=${encodeURIComponent(q)}&type=1&limit=5`, {
            headers: {
                'User-Agent': 'Mozilla/5.0',
                Referer: 'https://music.163.com/',
            },
            signal: AbortSignal.timeout(4500),
        });
        if (!searchRes.ok)
            return null;
        const searchJson = (await searchRes.json());
        const songs = searchJson.result?.songs ?? [];
        if (!songs.length)
            return null;
        const best = songs.find((s) => durationMs > 0 && s.duration && Math.abs(s.duration - durationMs) < 5000) ??
            songs[0];
        const lyrRes = await fetch(`https://music.163.com/api/song/lyric?id=${best.id}&yv=1&lv=1&tv=-1`, {
            headers: {
                'User-Agent': 'Mozilla/5.0',
                Referer: 'https://music.163.com/',
            },
            signal: AbortSignal.timeout(4500),
        });
        if (!lyrRes.ok)
            return null;
        const lyrJson = (await lyrRes.json());
        if (lyrJson.yrc?.lyric) {
            const yrcLines = parseNetEaseYrc(lyrJson.yrc.lyric);
            if (yrcLines.length > 0) {
                return {
                    lines: yrcLines,
                    plainText: yrcLines.filter((l) => !l.isInstrumental).map((l) => l.text).join('\n'),
                    source: 'netease_yrc',
                };
            }
        }
        if (lyrJson.lrc?.lyric) {
            const lrcParsed = parseLrc(lyrJson.lrc.lyric);
            if (lrcParsed.lines.length > 0) {
                return {
                    lines: lrcParsed.lines,
                    plainText: lrcParsed.lines.filter((l) => !l.isInstrumental).map((l) => l.text).join('\n'),
                    source: 'netease_lrc',
                };
            }
        }
    }
    catch {
        // Fallback to next source
    }
    return null;
}
async function fetchFromLrcLib(title, artist, durationSec) {
    const cleanTitle = cleanTrackTitle(title);
    // 1. Exact match via /get
    try {
        const params = new URLSearchParams({
            track_name: cleanTitle,
            artist_name: artist,
        });
        if (durationSec > 0)
            params.set('duration', String(Math.round(durationSec)));
        const res = await fetch(`${env.LRCLIB_API_URL}/get?${params.toString()}`, {
            headers: { 'User-Agent': 'LoomBackend/1.0 (https://nordicproject.tech)' },
            signal: AbortSignal.timeout(5000),
        });
        if (res.ok) {
            const data = (await res.json());
            if (data.syncedLyrics || data.plainLyrics)
                return data;
        }
    }
    catch {
        // Fall through to /search
    }
    // 2. Fuzzy fallback via /search
    try {
        const params = new URLSearchParams({
            track_name: cleanTitle,
            artist_name: artist,
        });
        const res = await fetch(`${env.LRCLIB_API_URL}/search?${params.toString()}`, {
            headers: { 'User-Agent': 'LoomBackend/1.0 (https://nordicproject.tech)' },
            signal: AbortSignal.timeout(5000),
        });
        if (!res.ok)
            return null;
        const list = (await res.json());
        if (!Array.isArray(list) || !list.length)
            return null;
        const withSynced = list.filter((item) => Boolean(item.syncedLyrics));
        const pool = withSynced.length ? withSynced : list;
        const best = pool.find((item) => durationSec > 0 && item.duration && Math.abs(item.duration - durationSec) <= 4) ??
            pool[0];
        return best ?? null;
    }
    catch {
        return null;
    }
}
export async function getLyricsForTrack(trackId, options = {}) {
    const cacheKey = `lyrics:v3:${trackId}`;
    if (!options.forceRefresh) {
        const cached = await getCachedJson(cacheKey);
        if (cached)
            return cached;
        const existing = await db.query.lyrics.findFirst({
            where: eq(lyrics.trackId, trackId),
        });
        const hasModernSyllables = existing &&
            existing.syncType === 'syllable' &&
            existing.source !== 'lyricsplus' &&
            existing.syncedLines.some((l) => (l.words?.length ?? 0) > 0);
        if (existing && (hasModernSyllables || existing.syncType === 'none')) {
            const payload = {
                trackId: existing.trackId,
                syncType: existing.syncType,
                offsetMs: existing.offsetMs,
                plainText: existing.plainText,
                syncedLines: existing.syncedLines,
                source: existing.source,
            };
            await setCachedJson(cacheKey, payload, 60 * 60 * 6);
            return payload;
        }
    }
    const track = await db.query.tracks.findFirst({ where: eq(tracks.id, trackId) });
    if (!track)
        return null;
    const artist = track.artists[0] ?? '';
    const durationSec = track.durationMs / 1000;
    let syncType = 'none';
    let syncedLines = [];
    let plainText = null;
    let source = null;
    // Priority 1: LyricsPlus v2 (Apple Music TTML / Musixmatch / Spotify native syllable sync)
    const lpData = await fetchFromLyricsPlus(track.title, artist, track.album, durationSec);
    if (lpData) {
        syncType = 'syllable';
        syncedLines = lpData.lines;
        plainText = lpData.plainText;
        source = lpData.source;
    }
    // Priority 2: NetEase Cloud Music (YRC native syllable sync / LRC fallback)
    if (!syncedLines.length) {
        const neData = await fetchFromNetEase(track.title, artist, track.durationMs);
        if (neData) {
            syncType = 'syllable';
            syncedLines = neData.lines;
            plainText = neData.plainText;
            source = neData.source;
        }
    }
    // Priority 3: LRCLIB (/get exact + /search fuzzy)
    if (!syncedLines.length) {
        const lrcData = await fetchFromLrcLib(track.title, artist, durationSec);
        if (lrcData) {
            plainText = lrcData.plainLyrics ?? null;
            source = 'lrclib';
            if (lrcData.syncedLyrics) {
                const parsed = parseLrc(lrcData.syncedLyrics);
                syncType = parsed.syncType;
                syncedLines = parsed.lines;
            }
        }
    }
    const [saved] = await db
        .insert(lyrics)
        .values({
        trackId: track.id,
        plainText,
        syncedLines,
        syncType,
        source,
    })
        .onConflictDoUpdate({
        target: lyrics.trackId,
        set: { plainText, syncedLines, syncType, source, updatedAt: new Date() },
    })
        .returning();
    const payload = {
        trackId: saved.trackId,
        syncType: saved.syncType,
        offsetMs: saved.offsetMs,
        plainText: saved.plainText,
        syncedLines: saved.syncedLines,
        source: saved.source,
    };
    await setCachedJson(cacheKey, payload, 60 * 60 * 6);
    return payload;
}
//# sourceMappingURL=lyrics.js.map