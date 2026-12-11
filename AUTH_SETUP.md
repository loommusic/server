# Configuration Authentification Loom (Discord, Google, Email/Mot de passe)

Loom utilise son propre système d'authentification basé sur PostgreSQL (sessions `loom_...` valables 30 jours, mots de passe hashés avec `scrypt`, et OAuth2 natif Discord & Google).

---

## 1. Variables d'environnement (`server/.env`)

```env
PUBLIC_API_URL=https://api.nordicproject.tech/api/v1
SESSION_TTL_DAYS=30

DISCORD_CLIENT_ID=
DISCORD_CLIENT_SECRET=

GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
```

---

## 2. Configurer Discord OAuth2

1. Aller sur [Discord Developer Portal](https://discord.com/developers/applications) → **New Application** (ou sélectionner **Loom**).
2. Aller dans **OAuth2 → General**.
3. Copier **Client ID** → `DISCORD_CLIENT_ID`.
4. Copier / Reset **Client Secret** → `DISCORD_CLIENT_SECRET`.
5. Dans **Redirects**, ajouter :
   ```
   https://api.nordicproject.tech/api/v1/auth/oauth/discord/callback
   ```
   *(En local : `http://localhost:3000/api/v1/auth/oauth/discord/callback`)*

---

## 3. Configurer Google OAuth2

1. Aller sur [Google Cloud Console](https://console.cloud.google.com/apis/credentials).
2. Configurer **OAuth consent screen** (External, scopes `openid`, `email`, `profile`).
3. **Create Credentials → OAuth client ID** → type **Web application**.
4. Dans **Authorized redirect URIs**, ajouter :
   ```
   https://api.nordicproject.tech/api/v1/auth/oauth/google/callback
   ```
   *(En local : `http://localhost:3000/api/v1/auth/oauth/google/callback`)*
5. Copier **Client ID** → `GOOGLE_CLIENT_ID` et **Client Secret** → `GOOGLE_CLIENT_SECRET`.

---

## 4. Base de données PostgreSQL

Tables ajoutées/mises à jour dans `src/db/schema.ts` :
- `users` (`password_hash`, `email_verified`, `email` unique, `clerk_id` supprimé)
- `sessions` (`token_hash`, `user_agent`, `ip_address`, `last_used_at`, `expires_at`)
- `oauth_accounts` (`user_id`, `provider`, `provider_account_id`, `provider_email`, `provider_username`, `avatar_url`, `access_token`, `refresh_token`, `expires_at`)
- `oauth_states` (`state`, `provider`, `redirect_uri`, `user_id`, `expires_at` — protection CSRF 10 min)
- `password_reset_tokens` (`user_id`, `token_hash`, `expires_at`, `used_at`)

Appliquer le schéma sur la base :
```bash
npm run db:push
```

---

## 5. Endpoints disponibles

- `GET /api/v1/auth/providers` : liste les méthodes actives (`password`, `discord`, `google`).
- `POST /api/v1/auth/register` : inscription email + username + mot de passe.
- `POST /api/v1/auth/login` : connexion email/username + mot de passe.
- `POST /api/v1/auth/logout` : révoque la session courante.
- `GET /api/v1/auth/oauth/discord?redirect_uri=...` : démarre OAuth2 Discord.
- `GET /api/v1/auth/oauth/google?redirect_uri=...` : démarre OAuth2 Google.
- `GET /api/v1/auth/cli-login?redirect_uri=http://127.0.0.1:<port>/callback` : page de connexion complète (Discord, Google, Email/Mot de passe) pour le CLI.
- `GET /api/v1/auth/accounts` / `DELETE /api/v1/auth/accounts/:provider` : gestion des comptes OAuth liés.
