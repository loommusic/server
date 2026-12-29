# Loom Backend — API Routes Specification

Base URL: `/api/v1`  
Stack: Node.js + TypeScript + Fastify + PostgreSQL (Drizzle ORM) + Redis  
Auth: Bearer JWT (Clerk Session Token) sauf `/health` et `/webhooks/clerk`.  
Note: Zéro `yt-dlp` / `ffmpeg` côté serveur. Recherche et résolution de sources en pur HTTP/API ; lecture et moteur audio 100% côté client.

---

## 1. System & Health
| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | No | État API, PostgreSQL, Redis |
| `GET` | `/internal/sources` | Admin/Dev | État interne des connecteurs de recherche/résolution |

---

## 2. Auth, Profil & Utilisateurs Publics (Clerk)
| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/webhooks/clerk` | Svix Sig | Sync `user.created`, `user.updated`, `user.deleted` vers PostgreSQL (`username`, `createdAt`, etc.) |
| `GET` | `/me` | Yes | Profil complet (Clerk + `username`, préférences, `createdAt`) |
| `PATCH` | `/me` | Yes | Met à jour préférences, `username`, bio, visibilité profil |
| `POST` | `/me/avatar` | Yes | Upload photo de profil (sync Clerk) |
| `DELETE` | `/me` | Yes | Suppression compte (PostgreSQL + Clerk) |
| `GET` | `/users/search` | Yes | Recherche comptes par `username` (`?q=...&limit=20`) |
| `GET` | `/users/:username` | Yes | Profil public partageable (avatar, `username`, date d'inscription, playlists publiques) |

---

## 3. Search (Serveur Pur HTTP + Cache Redis)
> Recherche agrégée et dédupliquée côté serveur via APIs HTTP (YouTube/YTMusic InnerTube, SoundCloud, etc.), cachée dans Redis. Aucune source exposée au client.

| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/search` | Yes | Recherche globale (`?q=...&type=track,artist,album,playlist&limit=20&offset=0`) |
| `GET` | `/search/suggestions` | Yes | Autocomplétion rapide (Redis) |

---

## 4. Tracks & Source Resolution (Pour Moteur Audio Client)
> Le backend résout automatiquement en arrière-plan la meilleure source disponible et renvoie au client les métadonnées + infos/URL de flux pour son moteur audio.

| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/tracks/:trackId` | Yes | Métadonnées complètes (titre, artistes, album, durée, pochette) |
| `GET` | `/tracks/:trackId/resolve` | Yes | Résolution auto source audio (URL/manifest/headers/expiration cachés Redis) |
| `GET` | `/tracks/:trackId/radio` | Yes | File de titres similaires / Radio automatique |

---

## 5. Lyrics & Synchronization (Ligne / Mot / Syllabe)
Format unifié : `plain`, `synced_line` (LRC), `synced_word` / `synced_syllable` (JSON `startMs`, `endMs`, `text`, `words[]`, `syllables[]`).

| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/lyrics/:trackId` | Yes | Paroles + synchro (PostgreSQL + cache Redis, résolution multi-sources auto) |
| `POST` | `/lyrics/:trackId/offset` | Yes | Ajuste/sauvegarde offset de synchro (ms) |

---

## 6. Playlists (CRUD)
| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/playlists` | Yes | Liste playlists utilisateur |
| `POST` | `/playlists` | Yes | Crée playlist (`name`, `description`, `isPublic`, `coverUrl`) |
| `GET` | `/playlists/:id` | Yes | Détails + titres |
| `PATCH` | `/playlists/:id` | Yes | Modifie métadonnées |
| `DELETE` | `/playlists/:id` | Yes | Supprime playlist |
| `POST` | `/playlists/:id/tracks` | Yes | Ajoute titre(s) |
| `DELETE` | `/playlists/:id/tracks/:itemId` | Yes | Retire un titre |
| `PATCH` | `/playlists/:id/reorder` | Yes | Réordonne (`fromIndex`, `toIndex`) |

---

## 7. Playlist Importer (Externe -> Loom)
Plateformes : `spotify`, `deezer`, `youtube`, `soundcloud`, `apple_music`.

| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/import/preview` | Yes | Prévisualise titres d'une URL externe |
| `POST` | `/import/playlist` | Yes | Lance import asynchrone (`{ url, targetPlaylistId?, name? }`, `url` accepte aussi une liste de liens de titres Spotify) -> `jobId` |
| `GET` | `/import/jobs/:jobId` | Yes | Statut et progression (`matched/total`, non trouvés) |

---

## 8. Library, Historique & Loom Connect (Contrôle à distance PC/Mobile)
| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/me/likes` | Yes | Titres / albums / artistes likés (`?type=track|album|artist`) |
| `POST` | `/me/likes` | Yes | Like un élément (`{ type, targetId }`) |
| `DELETE` | `/me/likes/:type/:targetId` | Yes | Retire un like |
| `GET` | `/me/history` | Yes | Historique d'écoute récent |
| `POST` | `/me/history` | Yes | Enregistre écoute riche (`{ trackId, playedMs, trackDurationMs, skipped, genres, artists, deviceType, contextType, contextId }`) |
| `GET` | `/me/player` | Yes | État lecteur + file d'attente (reprise multi-appareils) |
| `PUT` | `/me/player` | Yes | Sauvegarde état lecteur + file d'attente |
| `WS` | `/connect/ws` | Yes | WebSocket temps réel Loom Connect (enregistrement appareil, sync état, contrôle téléphone -> PC) |
| `GET` | `/connect/devices` | Yes | Liste appareils connectés de l'utilisateur (`desktop`, `mobile`, `web`) |
| `POST` | `/connect/transfer` | Yes | Transfère la lecture active vers un autre appareil (`{ targetDeviceId, play }`) |
| `POST` | `/connect/command` | Yes | Envoie commande à un appareil (`play`, `pause`, `next`, `prev`, `seek`, `volume`, `shuffle`, `repeat`, `queue_add`) |

---

## 9. Loom Wrapped (À la demande, toute l'année)
> Données enregistrées en continu : durées d'écoute, genres/types de musique, centres d'intérêt, artistes, contexte, heures de pointe, streaks, ancienneté du compte (`createdAt`).

| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/me/wrapped` | Yes | Stats complètes à tout moment (`?period=7d|30d|90d|1y|all` ou `from`/`to`) : temps total, top titres, top artistes, top genres, centres d'intérêt, heures d'écoute, skips, streaks, date d'inscription |
| `GET` | `/me/recommendations` | Yes | Recommandations personnalisées basées sur likes, genres et historique |
