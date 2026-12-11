// Importe l'helper de configuration Drizzle Kit
import { defineConfig } from 'drizzle-kit';

// Exporte la configuration de migration et génération de schéma
export default defineConfig({
  // Chemin vers le fichier définissant les tables PostgreSQL
  schema: './src/db/schema.ts',
  // Dossier de sortie des fichiers SQL de migration
  out: './drizzle',
  // SGBD cible utilisé par le projet
  dialect: 'postgresql',
  // Paramètres de connexion à la base PostgreSQL
  dbCredentials: {
    // Lit l'URL de connexion depuis la variable d'environnement DATABASE_URL
    url: process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/loom',
  },
});
