import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config/env.js';

export interface ReportTokenEntry {
  token: string;
  trackId: string;
  trackKey: string;
  title: string;
  artists: string[];
  album: string | null;
  durationMs: number;
  coverUrl: string | null;
  reason: string | null;
  reporter: string;
  createdAt: number;
  expiresAt: number;
}

export interface AudioOverrideEntry {
  trackKey: string;
  trackIds: string[];
  filename: string;
  mimeType: string;
  size: number;
  title: string;
  artists: string[];
  uploadedAt: number;
}

const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

function overridesDir(): string {
  const dir = path.resolve(env.AUDIO_OVERRIDES_DIR);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function tokensFile(): string {
  return path.join(overridesDir(), 'tokens.json');
}

function indexFile(): string {
  return path.join(overridesDir(), 'index.json');
}

function normalizePart(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split('(')[0]
    .split('[')[0]
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function buildTrackKey(title: string, primaryArtist: string): string {
  const t = normalizePart(title);
  const a = normalizePart(primaryArtist);
  return `${t}::${a}`;
}

function loadTokens(): Record<string, ReportTokenEntry> {
  try {
    const raw = fs.readFileSync(tokensFile(), 'utf8');
    return JSON.parse(raw) as Record<string, ReportTokenEntry>;
  } catch {
    return {};
  }
}

function saveTokens(map: Record<string, ReportTokenEntry>): void {
  const now = Date.now();
  for (const [k, v] of Object.entries(map)) {
    if (v.expiresAt < now) delete map[k];
  }
  fs.writeFileSync(tokensFile(), JSON.stringify(map, null, 2), 'utf8');
}

function loadIndex(): Record<string, AudioOverrideEntry> {
  try {
    const raw = fs.readFileSync(indexFile(), 'utf8');
    return JSON.parse(raw) as Record<string, AudioOverrideEntry>;
  } catch {
    return {};
  }
}

function saveIndex(map: Record<string, AudioOverrideEntry>): void {
  fs.writeFileSync(indexFile(), JSON.stringify(map, null, 2), 'utf8');
}

export function createReportToken(input: {
  trackId: string;
  title: string;
  artists: string[];
  album?: string | null;
  durationMs?: number;
  coverUrl?: string | null;
  reason?: string | null;
  reporter: string;
}): ReportTokenEntry {
  const token = crypto.randomBytes(32).toString('hex');
  const primaryArtist = input.artists[0] ?? '';
  const now = Date.now();
  const entry: ReportTokenEntry = {
    token,
    trackId: input.trackId,
    trackKey: buildTrackKey(input.title, primaryArtist),
    title: input.title,
    artists: input.artists,
    album: input.album ?? null,
    durationMs: input.durationMs ?? 0,
    coverUrl: input.coverUrl ?? null,
    reason: input.reason ?? null,
    reporter: input.reporter,
    createdAt: now,
    expiresAt: now + TOKEN_TTL_MS,
  };
  const map = loadTokens();
  map[token] = entry;
  saveTokens(map);
  return entry;
}

export function getReportToken(token: string): ReportTokenEntry | null {
  if (!/^[a-f0-9]{64}$/.test(token)) return null;
  const map = loadTokens();
  const entry = map[token];
  if (!entry || entry.expiresAt < Date.now()) return null;
  return entry;
}

export function findAudioOverride(params: {
  trackId?: string;
  title?: string;
  artist?: string;
}): { entry: AudioOverrideEntry; filePath: string } | null {
  const idx = loadIndex();
  let found: AudioOverrideEntry | undefined;

  if (params.trackId) {
    found = Object.values(idx).find((e) => e.trackIds.includes(params.trackId!));
  }
  if (!found && params.title && params.artist) {
    const key = buildTrackKey(params.title, params.artist);
    found = idx[key];
  }
  if (!found) return null;

  const filePath = path.join(overridesDir(), found.filename);
  if (!fs.existsSync(filePath)) return null;
  return { entry: found, filePath };
}

export function saveAudioOverrideFile(
  tokenEntry: ReportTokenEntry,
  buffer: Buffer,
  originalFilename: string,
  mimeType: string
): AudioOverrideEntry {
  const extMatch = originalFilename.toLowerCase().match(/\.(mp3|m4a|ogg|flac|wav|aac|opus)$/);
  const ext = extMatch ? extMatch[1] : 'mp3';
  const safeHash = crypto.createHash('sha256').update(tokenEntry.trackKey || tokenEntry.trackId).digest('hex').slice(0, 24);
  const filename = `${safeHash}.${ext}`;
  const fullPath = path.join(overridesDir(), filename);

  const idx = loadIndex();
  const prev = idx[tokenEntry.trackKey];
  if (prev && prev.filename !== filename) {
    const prevPath = path.join(overridesDir(), prev.filename);
    if (fs.existsSync(prevPath)) {
      try { fs.unlinkSync(prevPath); } catch { /* ignore */ }
    }
  }

  fs.writeFileSync(fullPath, buffer);

  const trackIds = new Set<string>(prev?.trackIds ?? []);
  if (tokenEntry.trackId) trackIds.add(tokenEntry.trackId);

  const resolvedMime =
    ext === 'mp3'
      ? 'audio/mpeg'
      : ext === 'm4a' || ext === 'aac'
        ? 'audio/mp4'
        : ext === 'ogg' || ext === 'opus'
          ? 'audio/ogg'
          : ext === 'flac'
            ? 'audio/flac'
            : ext === 'wav'
              ? 'audio/wav'
              : mimeType || 'audio/mpeg';

  const entry: AudioOverrideEntry = {
    trackKey: tokenEntry.trackKey,
    trackIds: [...trackIds],
    filename,
    mimeType: resolvedMime,
    size: buffer.length,
    title: tokenEntry.title,
    artists: tokenEntry.artists,
    uploadedAt: Date.now(),
  };

  idx[tokenEntry.trackKey] = entry;
  saveIndex(idx);
  return entry;
}

export async function sendDiscordReportWebhook(entry: ReportTokenEntry): Promise<void> {
  const webhookUrl = env.DISCORD_REPORT_WEBHOOK_URL.trim();
  if (!webhookUrl) return;

  const baseApi = env.PUBLIC_API_URL.replace(/\/+$/, '');
  const uploadUrl = `${baseApi}/admin/audio-override/${entry.token}`;
  const durSec = Math.round((entry.durationMs || 0) / 1000);
  const durStr = durSec > 0 ? `${Math.floor(durSec / 60)}:${String(durSec % 60).padStart(2, '0')}` : 'Unknown';

  const embed: Record<string, unknown> = {
    title: '⚠️ Wrong Audio Reported',
    color: 0xee7d52,
    description: `**${entry.title}** — ${entry.artists.join(', ') || 'Unknown artist'}\n\n[Upload Official MP3 Override](${uploadUrl})`,
    fields: [
      { name: 'Album', value: entry.album || '—', inline: true },
      { name: 'Duration', value: durStr, inline: true },
      { name: 'Reported by', value: entry.reporter, inline: true },
      { name: 'Track ID', value: `\`${entry.trackId}\``, inline: false },
      { name: 'Secret Upload Link (7 days)', value: uploadUrl, inline: false },
    ],
    timestamp: new Date(entry.createdAt).toISOString(),
  };
  if (entry.coverUrl) {
    embed.thumbnail = { url: entry.coverUrl };
  }

  try {
    await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'Loom Audio Reports',
        embeds: [embed],
      }),
    });
  } catch {
    // Do not fail user report if Discord is temporarily unreachable
  }
}

export function renderOverrideUploadHtml(
  entry: ReportTokenEntry,
  existing: AudioOverrideEntry | null
): string {
  const esc = (s: string) =>
    s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const artistStr = esc(entry.artists.join(', ') || 'Unknown artist');
  const titleStr = esc(entry.title);
  const albumStr = esc(entry.album || '');
  const coverHtml = entry.coverUrl
    ? `<img src="${esc(entry.coverUrl)}" alt="cover" class="cover" />`
    : `<div class="cover placeholder">♪</div>`;
  const existingBadge = existing
    ? `<div class="badge ok">Override active: ${esc(existing.filename)} (${(existing.size / 1024 / 1024).toFixed(2)} MB) — uploading replaces it</div>`
    : `<div class="badge warn">No override uploaded yet</div>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Loom Audio Override — ${titleStr}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #0f0f12; color: #f4f4f6; padding: 24px; }
  .card { width: 100%; max-width: 480px; background: #18181d; border: 1px solid #2b2b34; border-radius: 20px; padding: 28px; box-shadow: 0 24px 60px rgba(0,0,0,0.45); }
  .head { display: flex; gap: 16px; align-items: center; margin-bottom: 20px; }
  .cover { width: 72px; height: 72px; border-radius: 14px; object-fit: cover; flex-shrink: 0; background: #26262f; }
  .placeholder { display: flex; align-items: center; justify-content: center; font-size: 28px; color: #ee7d52; }
  h1 { margin: 0 0 4px; font-size: 20px; line-height: 1.25; }
  .sub { color: #a1a1aa; font-size: 14px; }
  .badge { font-size: 12px; padding: 8px 12px; border-radius: 10px; margin-bottom: 18px; }
  .badge.warn { background: rgba(238,125,82,0.12); color: #f6a07e; border: 1px solid rgba(238,125,82,0.28); }
  .badge.ok { background: rgba(34,197,94,0.12); color: #86efac; border: 1px solid rgba(34,197,94,0.28); }
  .drop { border: 2px dashed #353542; border-radius: 14px; padding: 28px 16px; text-align: center; cursor: pointer; transition: border-color .15s, background .15s; margin-bottom: 16px; }
  .drop:hover, .drop.drag { border-color: #ee7d52; background: rgba(238,125,82,0.06); }
  input[type=file] { display: none; }
  .btn { width: 100%; border: none; border-radius: 12px; padding: 13px 16px; font-size: 15px; font-weight: 600; background: #ee7d52; color: #fff; cursor: pointer; }
  .btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .status { margin-top: 14px; font-size: 13px; text-align: center; min-height: 20px; }
</style>
</head>
<body>
  <div class="card">
    <div class="head">
      ${coverHtml}
      <div>
        <h1>${titleStr}</h1>
        <div class="sub">${artistStr}${albumStr ? ' • ' + albumStr : ''}</div>
      </div>
    </div>
    ${existingBadge}
    <label class="drop" id="drop">
      <input type="file" id="file" accept=".mp3,.m4a,.ogg,.flac,.wav,audio/*" />
      <div id="label">Click or drop an MP3 / M4A file here (max 50 MB)</div>
    </label>
    <button class="btn" id="uploadBtn" disabled>Upload Audio Override</button>
    <div class="status" id="status"></div>
  </div>
<script>
  const fileInput = document.getElementById('file');
  const drop = document.getElementById('drop');
  const label = document.getElementById('label');
  const btn = document.getElementById('uploadBtn');
  const status = document.getElementById('status');
  let selected = null;
  function pick(f) {
    if (!f) return;
    selected = f;
    label.textContent = f.name + ' (' + (f.size / 1024 / 1024).toFixed(2) + ' MB)';
    btn.disabled = false;
  }
  fileInput.addEventListener('change', e => pick(e.target.files[0]));
  drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('drag'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
  drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('drag'); pick(e.dataTransfer.files[0]); });
  btn.addEventListener('click', async () => {
    if (!selected) return;
    btn.disabled = true;
    status.style.color = '#a1a1aa';
    status.textContent = 'Uploading...';
    try {
      const fd = new FormData();
      fd.append('file', selected);
      const res = await fetch(window.location.href, { method: 'POST', body: fd });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Upload failed');
      status.style.color = '#86efac';
      status.textContent = 'Uploaded! Loom will now stream this file for this track.';
    } catch (err) {
      status.style.color = '#fca5a5';
      status.textContent = err.message || 'Upload failed';
      btn.disabled = false;
    }
  });
</script>
</body>
</html>`;
}
