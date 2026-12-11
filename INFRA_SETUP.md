# Infrastructure, BDD, Cloudflare Tunnel & Audit Sécurité — Loom

---

## 1. Cloudflare & Tunnel (`nordicproject.tech`)
1. Importer [cloudflare-nordicproject.tech.txt](file:///f:/dev/loom/backend/cloudflare-nordicproject.tech.txt) (contient uniquement Clerk) dans **Cloudflare Dashboard -> `nordicproject.tech` -> DNS -> Records -> Import**.
2. **Clerk (`clerk.*`, `accounts.*`, `clkmail.*`, `clk._domainkey.*`, `clk2._domainkey.*`) :** Laisser **Proxy OFF (nuage gris / DNS Only)** obligatoire.
3. **Routes à créer manuellement dans Cloudflare Zero Trust -> Networks -> Tunnels -> Ton Tunnel -> Public Hostnames :**
   - **Backend API + WebSockets :**
     - Subdomain : `api` | Domain : `nordicproject.tech` | Path : *(vide)*
     - Service Type : `HTTP` | URL : `<IP_LOCALE_SERVEUR>:3000` (ex: `192.168.1.X:3000` ou `localhost:3000`)
     - Note : gère `/api/v1/*` ET `wss://api.nordicproject.tech/api/v1/connect/ws` (vérifier **Network -> WebSockets -> ON**).
   - **Frontend Web (optionnel, quand prêt) :**
     - Subdomain : `loom` (ou vide pour `@`) | Domain : `nordicproject.tech`
     - Service Type : `HTTP` | URL : `<IP_LOCALE_SERVEUR>:<PORT_FRONT>`

---

## 2. Installation PostgreSQL (Serveur Linux Ubuntu/Debian)
```bash
sudo apt update && sudo apt install -y postgresql postgresql-contrib
sudo systemctl enable --now postgresql

# Créer utilisateur et base Loom
sudo -u postgres psql -c "CREATE USER loom_user WITH PASSWORD 'MOT_DE_PASSE_FORT';"
sudo -u postgres psql -c "CREATE DATABASE loom OWNER loom_user;"
```
Dans `.env` :
```env
DATABASE_URL=postgres://loom_user:MOT_DE_PASSE_FORT@127.0.0.1:5432/loom
```
Pousser les tables :
```bash
npm run db:push
```

---

## 3. Installation Redis (Serveur Linux Ubuntu/Debian)
```bash
sudo apt install -y redis-server
sudo systemctl enable --now redis-server
```
Sécuriser Redis (`/etc/redis/redis.conf`) :
- Vérifier `bind 127.0.0.1 ::1` (jamais exposé sur `0.0.0.0`)
- Activer `requirepass MOT_DE_PASSE_REDIS_FORT`
- `sudo systemctl restart redis-server`

Dans `.env` :
```env
REDIS_URL=redis://:MOT_DE_PASSE_REDIS_FORT@127.0.0.1:6379
```

---

## 4. Démarrage avec PM2
```bash
mkdir -p logs
npm install
npm run build
npx pm2 start ecosystem.config.cjs --env production
npx pm2 save
npx pm2 startup
```

---

## 5. Audit de Sécurité (Résultats & Corrections Appliquées)

### Failles corrigées dans le code
1. **Rate-limit contourné derrière Cloudflare Tunnel (`src/app.ts`) :**
   - *Problème :* Sans `trustProxy: true`, Fastify voyait l'IP locale du tunnel (`127.0.0.1`) pour tous les utilisateurs -> 120 req/min partagé pour tout le monde (DoS facile).
   - *Fix :* `trustProxy: true` + `keyGenerator` utilisant `cf-connecting-ip` et connexion Redis effective avant enregistrement du rate-limit.
2. **SSRF sur l'importateur de playlists (`src/services/importer.ts`) :**
   - *Problème :* `url.includes('spotify.com')` acceptait `https://127.0.0.1/?spotify.com` ou `http://169.254.169.254/...`.
   - *Fix :* Parsing strict via `new URL()`, protocole `https:` obligatoire, whitelist exacte des `hostname` autorisés.
3. **Upload avatar sans contrôle MIME (`src/routes/users.ts`) :**
   - *Fix :* Whitelist stricte `image/jpeg`, `image/png`, `image/webp` (limite 5 Mo).

### Points à surveiller en Production
- **CORS (`CORS_ORIGINS`) :** Remplacer `*` par `https://loom.nordicproject.tech` (et schéma app mobile si besoin).
- **WebSocket Token :** Préférer l'en-tête `Authorization: Bearer ...` plutôt que `?token=...` en URL (évite fuite JWT dans logs proxy).
- **PM2 Scaling :** Garder `instances: 1` tant que la map `userDevices` WebSocket reste en RAM (passer par Redis Pub/Sub si tu veux monter à plusieurs instances).
- **Webhook Clerk :** Configurer l'URL finale `https://api.nordicproject.tech/api/v1/webhooks/clerk` dans Clerk Dashboard.
