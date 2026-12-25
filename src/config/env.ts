// Importe Zod pour valider et typer les variables d'environnement
import { z } from 'zod';

// Définit le schéma de validation complet de la configuration serveur
const envSchema = z.object({
  // Environnement d'exécution Node
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  // Port TCP sur lequel Fastify écoute
  PORT: z.coerce.number().int().positive().default(3000),
  // Adresse IP d'écoute réseau
  HOST: z.string().default('0.0.0.0'),
  // Liste des origines CORS autorisées
  CORS_ORIGINS: z.string().default('*'),
  // Chaîne de connexion PostgreSQL
  DATABASE_URL: z.string().default('postgres://postgres:postgres@localhost:5432/loom'),
  // URL de connexion au serveur Redis
  REDIS_URL: z.string().default('redis://localhost:6379'),
  // URL publique du backend (ex: https://api.nordicproject.tech/api/v1) pour les callbacks OAuth
  PUBLIC_API_URL: z.string().default('http://localhost:3000/api/v1'),
  // Durée de vie des sessions Loom en jours
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  // OAuth Discord (Discord Developer Portal)
  DISCORD_CLIENT_ID: z.string().default(''),
  DISCORD_CLIENT_SECRET: z.string().default(''),
  // OAuth Google (Google Cloud Console)
  GOOGLE_CLIENT_ID: z.string().default(''),
  GOOGLE_CLIENT_SECRET: z.string().default(''),
  // Liste d'instances Piped fallback séparées par des virgules
  PIPED_API_URLS: z
    .string()
    .default('https://pipedapi.kavin.rocks,https://pipedapi.adminforge.de'),
  // URL de base de l'API LRCLIB pour les paroles synchronisées
  LRCLIB_API_URL: z.string().default('https://lrclib.net/api'),
  // Miroirs LyricsPlus v2 (Apple Music TTML / Musixmatch / Spotify syllabe par syllabe)
  LYRICSPLUS_API_URLS: z
    .string()
    .default(
      'https://lyricsplus.binimum.org,https://lyricsplus.prjktla.my.id,https://lyricsplus.atomix.one,https://lyricsplus-seven.vercel.app'
    ),
  // Webhook Discord privé pour les signalements de mauvaise piste audio (ne jamais commiter en dur)
  DISCORD_REPORT_WEBHOOK_URL: z.string().default(''),
  // Dossier de stockage persistant des fichiers MP3/M4A uploadés manuellement
  AUDIO_OVERRIDES_DIR: z.string().default('./data/audio-overrides'),
});

// Valide process.env au démarrage et exporte l'objet typé
export const env = envSchema.parse(process.env);
