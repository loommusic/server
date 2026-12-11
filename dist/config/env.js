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
    // Clé publique Clerk pour l'authentification client
    CLERK_PUBLISHABLE_KEY: z.string().default(''),
    // Clé secrète Clerk pour les appels Backend API et vérification JWT
    CLERK_SECRET_KEY: z.string().default(''),
    // Secret Svix pour valider l'authenticité des webhooks Clerk
    CLERK_WEBHOOK_SECRET: z.string().default(''),
    // Liste d'instances Piped fallback séparées par des virgules
    PIPED_API_URLS: z
        .string()
        .default('https://pipedapi.kavin.rocks,https://pipedapi.adminforge.de'),
    // URL de base de l'API LRCLIB pour les paroles synchronisées
    LRCLIB_API_URL: z.string().default('https://lrclib.net/api'),
});
// Valide process.env au démarrage et exporte l'objet typé
export const env = envSchema.parse(process.env);
//# sourceMappingURL=env.js.map