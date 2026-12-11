# Configuration Clerk Dashboard — Loom

## 1. Création Application
1. Créer une application **Loom** sur [dashboard.clerk.com](https://dashboard.clerk.com).

## 2. User & Authentication -> Email, Phone, Username
- **Email address** : `ON`
  - **Require email address** : `ON`
  - **Verify at sign-up** : `ON` (Email verification code ou link)
  - **Sign-in with email** : `ON`
- **Phone number** : `OFF` (gratuit) ou `ON` (**requiert Clerk Pro** pour SMS). Note : le backend Loom stocke aussi un champ `phone` optionnel en PostgreSQL via `PATCH /me`.
- **Username** : `ON`
  - **Require username** : `ON` (indispensable pour recherche comptes & profils publics Loom)
  - **Sign-in with username** : `ON`
- **Password** : `ON`
  - **Forgot password / Reset password** : `ON` (activé par défaut avec Email/Phone)

## 3. User & Authentication -> Social Connections (SSO)
- **Google** : `ON` (activer OAuth Google ; en prod, mettre tes propres Client ID/Secret Google Cloud).
- **Discord** : `ON` (activer OAuth Discord ; renseigner Client ID + Client Secret depuis Discord Developer Portal, avec la Redirect URI fournie par Clerk).

## 4. User & Authentication -> User Profile
- **Profile Image / Avatar** : `ON` (activé par défaut).
- **Name** : `ON` (optionnel).

## 5. Webhooks (Synchronisation PostgreSQL)
1. Aller dans **Configure -> Webhooks -> Add Endpoint**.
2. **Endpoint URL** : `https://<TON_DOMAINE_OU_NGROK>/api/v1/webhooks/clerk`
3. **Subscribe to events** (cocher exactement ces 3 événements) :
   - `user.created`
   - `user.updated`
   - `user.deleted`
4. Copier le **Signing Secret** (`whsec_...`) -> `CLERK_WEBHOOK_SECRET`.

## 6. Clés API à copier dans `.env`
Aller dans **Configure -> API Keys** :
- `CLERK_PUBLISHABLE_KEY` (`pk_test_...` ou `pk_live_...`)
- `CLERK_SECRET_KEY` (`sk_test_...` ou `sk_live_...`)
- `CLERK_WEBHOOK_SECRET` (`whsec_...`)
