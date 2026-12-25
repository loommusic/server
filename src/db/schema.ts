import {
  boolean,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export interface UserPreferences {
  language: string;
  audioQuality: 'low' | 'medium' | 'high';
}

export interface SourceMappings {
  youtube?: string;
  soundcloud?: string;
  piped?: string;
}

export interface LyricSyllable {
  text: string;
  startMs: number;
  endMs: number;
}

export interface LyricWord {
  text: string;
  startMs: number;
  endMs: number;
  syllables?: LyricSyllable[];
}

export interface LyricLine {
  text: string;
  startMs: number;
  endMs?: number;
  words?: LyricWord[];
  isInstrumental?: boolean;
}

export const users = pgTable('users', {
  id: uuid('id').defaultRandom().primaryKey(),
  username: text('username').notNull().unique(),
  email: text('email').unique(),
  passwordHash: text('password_hash'),
  emailVerified: boolean('email_verified').notNull().default(false),
  phone: text('phone'),
  displayName: text('display_name'),
  avatarUrl: text('avatar_url'),
  bio: text('bio'),
  isPublic: boolean('is_public').notNull().default(true),
  preferences: jsonb('preferences')
    .$type<UserPreferences>()
    .notNull()
    .default({ language: 'fr', audioQuality: 'high' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const tracks = pgTable('tracks', {
  id: uuid('id').defaultRandom().primaryKey(),
  title: text('title').notNull(),
  artists: jsonb('artists').$type<string[]>().notNull().default([]),
  album: text('album'),
  durationMs: integer('duration_ms').notNull().default(0),
  coverUrl: text('cover_url'),
  genres: jsonb('genres').$type<string[]>().notNull().default([]),
  isrc: text('isrc'),
  sourceMappings: jsonb('source_mappings').$type<SourceMappings>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const lyrics = pgTable('lyrics', {
  id: uuid('id').defaultRandom().primaryKey(),
  trackId: uuid('track_id')
    .notNull()
    .unique()
    .references(() => tracks.id, { onDelete: 'cascade' }),
  plainText: text('plain_text'),
  syncedLines: jsonb('synced_lines').$type<LyricLine[]>().notNull().default([]),
  syncType: text('sync_type').$type<'none' | 'line' | 'word' | 'syllable'>().notNull().default('none'),
  source: text('source'),
  offsetMs: integer('offset_ms').notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const playlists = pgTable('playlists', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  description: text('description'),
  coverUrl: text('cover_url'),
  isPublic: boolean('is_public').notNull().default(true),
  shareSlug: text('share_slug').notNull().unique(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const playlistItems = pgTable('playlist_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  playlistId: uuid('playlist_id')
    .notNull()
    .references(() => playlists.id, { onDelete: 'cascade' }),
  trackId: uuid('track_id')
    .notNull()
    .references(() => tracks.id, { onDelete: 'cascade' }),
  position: integer('position').notNull(),
  addedBy: uuid('added_by').references(() => users.id, { onDelete: 'set null' }),
  addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
});

export const likes = pgTable(
  'likes',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    targetType: text('target_type').$type<'track' | 'album' | 'artist'>().notNull(),
    targetId: text('target_id').notNull(),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('likes_user_target_idx').on(table.userId, table.targetType, table.targetId),
  ]
);

export const listeningHistory = pgTable('listening_history', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  trackId: uuid('track_id')
    .notNull()
    .references(() => tracks.id, { onDelete: 'cascade' }),
  playedMs: integer('played_ms').notNull().default(0),
  trackDurationMs: integer('track_duration_ms').notNull().default(0),
  skipped: boolean('skipped').notNull().default(false),
  genres: jsonb('genres').$type<string[]>().notNull().default([]),
  artists: jsonb('artists').$type<string[]>().notNull().default([]),
  deviceType: text('device_type').default('unknown'),
  contextType: text('context_type'),
  contextId: text('context_id'),
  listenedAt: timestamp('listened_at', { withTimezone: true }).notNull().defaultNow(),
});

export const playerStates = pgTable('player_states', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  activeDeviceId: text('active_device_id'),
  currentTrackId: uuid('current_track_id'),
  positionMs: integer('position_ms').notNull().default(0),
  isPlaying: boolean('is_playing').notNull().default(false),
  volume: integer('volume').notNull().default(100),
  shuffle: boolean('shuffle').notNull().default(false),
  repeatMode: text('repeat_mode').$type<'off' | 'track' | 'context'>().notNull().default('off'),
  queue: jsonb('queue').$type<string[]>().notNull().default([]),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const importJobs = pgTable('import_jobs', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  platform: text('platform')
    .$type<'spotify' | 'deezer' | 'youtube' | 'soundcloud' | 'apple_music' | 'liner'>()
    .notNull(),
  sourceUrl: text('source_url').notNull(),
  targetPlaylistId: uuid('target_playlist_id').references(() => playlists.id, {
    onDelete: 'set null',
  }),
  status: text('status')
    .$type<'pending' | 'processing' | 'completed' | 'failed'>()
    .notNull()
    .default('pending'),
  totalTracks: integer('total_tracks').notNull().default(0),
  matchedTracks: integer('matched_tracks').notNull().default(0),
  failedTracks: jsonb('failed_tracks').$type<Array<{ title: string; artist: string }>>().notNull().default([]),
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const sessions = pgTable('sessions', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  userAgent: text('user_agent'),
  ipAddress: text('ip_address'),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export type OAuthProvider = 'discord' | 'google';

export const oauthAccounts = pgTable(
  'oauth_accounts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider').$type<OAuthProvider>().notNull(),
    providerAccountId: text('provider_account_id').notNull(),
    providerEmail: text('provider_email'),
    providerUsername: text('provider_username'),
    avatarUrl: text('avatar_url'),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('oauth_accounts_provider_account_idx').on(
      table.provider,
      table.providerAccountId
    ),
  ]
);

export const oauthStates = pgTable('oauth_states', {
  id: uuid('id').defaultRandom().primaryKey(),
  state: text('state').notNull().unique(),
  provider: text('provider').$type<OAuthProvider>().notNull(),
  redirectUri: text('redirect_uri'),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const passwordResetTokens = pgTable('password_reset_tokens', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
