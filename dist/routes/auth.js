import crypto from 'node:crypto';
import { and, eq, gt, lt, or } from 'drizzle-orm';
import { z } from 'zod';
import { createLoomSession, findOrCreateOAuthUser, hashPassword, requireAuth, revokeLoomSession, verifyPassword, } from '../auth/auth.js';
import { env } from '../config/env.js';
import { db } from '../db/index.js';
import { oauthAccounts, oauthStates, users } from '../db/schema.js';
const registerSchema = z.object({
    email: z.string().email().max(255),
    username: z
        .string()
        .min(3)
        .max(30)
        .regex(/^[a-zA-Z0-9_.-]+$/, 'Caractères autorisés : lettres, chiffres, _, ., -'),
    password: z.string().min(8).max(128),
    displayName: z.string().min(1).max(60).optional(),
});
const loginSchema = z.object({
    identifier: z.string().min(1).max(255),
    password: z.string().min(1).max(128),
});
function isAllowedRedirectUri(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol === 'http:' &&
            (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
            return true;
        }
        if (env.CORS_ORIGINS !== '*') {
            const allowedOrigins = env.CORS_ORIGINS.split(',').map((o) => o.trim());
            if (allowedOrigins.includes(parsed.origin))
                return true;
        }
        return false;
    }
    catch {
        return false;
    }
}
function getCallbackUrl(provider) {
    const base = env.PUBLIC_API_URL.replace(/\/$/, '');
    return `${base}/auth/oauth/${provider}/callback`;
}
function isProviderConfigured(provider) {
    if (provider === 'discord') {
        return Boolean(env.DISCORD_CLIENT_ID && env.DISCORD_CLIENT_SECRET);
    }
    return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
}
function getSessionMeta(request) {
    return {
        userAgent: request.headers['user-agent'],
        ipAddress: request.headers['cf-connecting-ip'] ?? request.ip,
    };
}
function buildResultPage(title, message, isError = false) {
    const accent = isError ? '#ef4444' : '#22c55e';
    return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title}</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0f0f12; color: #f4f4f5; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
    .card { background: #18181b; border: 1px solid #27272a; border-radius: 12px; padding: 28px 32px; max-width: 420px; text-align: center; }
    h2 { margin: 0 0 12px; color: ${accent}; }
    p { margin: 0; color: #a1a1aa; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <h2>${title}</h2>
    <p>${message}</p>
  </div>
</body>
</html>`;
}
export async function authRoutes(app) {
    app.get('/auth/providers', async (_request, reply) => {
        return reply.send({
            password: true,
            discord: isProviderConfigured('discord'),
            google: isProviderConfigured('google'),
        });
    });
    app.post('/auth/register', async (request, reply) => {
        const parsed = registerSchema.safeParse(request.body);
        if (!parsed.success) {
            return reply.status(400).send({ error: parsed.error.flatten() });
        }
        const email = parsed.data.email.trim().toLowerCase();
        const username = parsed.data.username.trim().toLowerCase();
        const existing = await db.query.users.findFirst({
            where: or(eq(users.email, email), eq(users.username, username)),
            columns: { id: true, email: true, username: true },
        });
        if (existing) {
            const field = existing.email === email ? 'Email déjà utilisé' : 'Username déjà pris';
            return reply.status(409).send({ error: field });
        }
        const passwordHash = await hashPassword(parsed.data.password);
        const [created] = await db
            .insert(users)
            .values({
            email,
            username,
            passwordHash,
            displayName: parsed.data.displayName?.trim() || username,
        })
            .returning();
        if (!created) {
            return reply.status(500).send({ error: 'Impossible de créer le compte' });
        }
        const session = await createLoomSession(created.id, getSessionMeta(request));
        return reply.status(201).send({
            token: session.token,
            expiresAt: session.expiresAt.toISOString(),
            user: {
                id: created.id,
                username: created.username,
                email: created.email,
                displayName: created.displayName,
                avatarUrl: created.avatarUrl,
            },
        });
    });
    app.post('/auth/login', async (request, reply) => {
        const parsed = loginSchema.safeParse(request.body);
        if (!parsed.success) {
            return reply.status(400).send({ error: parsed.error.flatten() });
        }
        const identifier = parsed.data.identifier.trim().toLowerCase();
        const user = await db.query.users.findFirst({
            where: or(eq(users.email, identifier), eq(users.username, identifier)),
        });
        if (!user || !user.passwordHash) {
            return reply.status(401).send({ error: 'Identifiants invalides' });
        }
        const valid = await verifyPassword(parsed.data.password, user.passwordHash);
        if (!valid) {
            return reply.status(401).send({ error: 'Identifiants invalides' });
        }
        const session = await createLoomSession(user.id, getSessionMeta(request));
        return reply.send({
            token: session.token,
            expiresAt: session.expiresAt.toISOString(),
            user: {
                id: user.id,
                username: user.username,
                email: user.email,
                displayName: user.displayName,
                avatarUrl: user.avatarUrl,
            },
        });
    });
    app.post('/auth/logout', { preHandler: [requireAuth] }, async (request, reply) => {
        if (request.authToken) {
            await revokeLoomSession(request.authToken);
        }
        return reply.send({ ok: true });
    });
    app.post('/auth/session', { preHandler: [requireAuth] }, async (request, reply) => {
        const session = await createLoomSession(request.authUser.id, getSessionMeta(request));
        return reply.send({
            token: session.token,
            expiresAt: session.expiresAt.toISOString(),
            user: request.authUser,
        });
    });
    app.get('/auth/accounts', { preHandler: [requireAuth] }, async (request, reply) => {
        const accounts = await db
            .select({
            id: oauthAccounts.id,
            provider: oauthAccounts.provider,
            providerEmail: oauthAccounts.providerEmail,
            providerUsername: oauthAccounts.providerUsername,
            avatarUrl: oauthAccounts.avatarUrl,
            createdAt: oauthAccounts.createdAt,
        })
            .from(oauthAccounts)
            .where(eq(oauthAccounts.userId, request.authUser.id));
        return reply.send({ accounts });
    });
    app.delete('/auth/accounts/:provider', { preHandler: [requireAuth] }, async (request, reply) => {
        const providerParsed = z
            .enum(['discord', 'google'])
            .safeParse(request.params.provider);
        if (!providerParsed.success) {
            return reply.status(400).send({ error: 'Provider invalide' });
        }
        const user = await db.query.users.findFirst({
            where: eq(users.id, request.authUser.id),
            columns: { id: true, passwordHash: true },
        });
        const linked = await db
            .select({ provider: oauthAccounts.provider })
            .from(oauthAccounts)
            .where(eq(oauthAccounts.userId, request.authUser.id));
        const remaining = linked.filter((a) => a.provider !== providerParsed.data);
        if (!user?.passwordHash && remaining.length === 0) {
            return reply
                .status(400)
                .send({ error: 'Impossible de délier la seule méthode de connexion du compte' });
        }
        await db
            .delete(oauthAccounts)
            .where(and(eq(oauthAccounts.userId, request.authUser.id), eq(oauthAccounts.provider, providerParsed.data)));
        return reply.send({ unlinked: providerParsed.data });
    });
    app.get('/auth/oauth/:provider', async (request, reply) => {
        const providerParsed = z
            .enum(['discord', 'google'])
            .safeParse(request.params.provider);
        if (!providerParsed.success) {
            return reply.status(400).send({ error: 'Unsupported OAuth provider' });
        }
        const provider = providerParsed.data;
        if (!isProviderConfigured(provider)) {
            return reply.status(503).send({ error: `OAuth ${provider} non configuré sur le serveur` });
        }
        const query = request.query;
        let redirectUri = null;
        if (query.redirect_uri) {
            if (!isAllowedRedirectUri(query.redirect_uri)) {
                return reply.status(400).send({ error: 'Invalid redirect_uri' });
            }
            redirectUri = query.redirect_uri;
        }
        // Nettoyage Opportuniste des states expirés
        void db.delete(oauthStates).where(lt(oauthStates.expiresAt, new Date())).catch(() => { });
        const state = crypto.randomBytes(24).toString('hex');
        const expiresAt = new Date(Date.now() + 1000 * 60 * 10);
        await db.insert(oauthStates).values({
            state,
            provider,
            redirectUri,
            expiresAt,
        });
        const callbackUrl = getCallbackUrl(provider);
        if (provider === 'discord') {
            const params = new URLSearchParams({
                client_id: env.DISCORD_CLIENT_ID,
                redirect_uri: callbackUrl,
                response_type: 'code',
                scope: 'identify email',
                state,
            });
            return reply.redirect(`https://discord.com/oauth2/authorize?${params.toString()}`);
        }
        const params = new URLSearchParams({
            client_id: env.GOOGLE_CLIENT_ID,
            redirect_uri: callbackUrl,
            response_type: 'code',
            scope: 'openid email profile',
            access_type: 'offline',
            prompt: 'select_account',
            state,
        });
        return reply.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
    });
    app.get('/auth/oauth/:provider/callback', async (request, reply) => {
        const providerParsed = z
            .enum(['discord', 'google'])
            .safeParse(request.params.provider);
        if (!providerParsed.success) {
            return reply.status(400).send({ error: 'Unsupported OAuth provider' });
        }
        const provider = providerParsed.data;
        const query = request.query;
        if (query.error) {
            return reply
                .status(400)
                .type('text/html; charset=utf-8')
                .send(buildResultPage('Connexion annulée', `Erreur OAuth : ${query.error}`, true));
        }
        if (!query.code || !query.state) {
            return reply
                .status(400)
                .type('text/html; charset=utf-8')
                .send(buildResultPage('Erreur OAuth', 'Paramètres code ou state manquants.', true));
        }
        const storedState = await db.query.oauthStates.findFirst({
            where: and(eq(oauthStates.state, query.state), eq(oauthStates.provider, provider), gt(oauthStates.expiresAt, new Date())),
        });
        if (!storedState) {
            return reply
                .status(400)
                .type('text/html; charset=utf-8')
                .send(buildResultPage('Session OAuth expirée', 'Relance la connexion depuis Loom.', true));
        }
        await db.delete(oauthStates).where(eq(oauthStates.id, storedState.id));
        const callbackUrl = getCallbackUrl(provider);
        try {
            let user;
            if (provider === 'discord') {
                const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: new URLSearchParams({
                        client_id: env.DISCORD_CLIENT_ID,
                        client_secret: env.DISCORD_CLIENT_SECRET,
                        grant_type: 'authorization_code',
                        code: query.code,
                        redirect_uri: callbackUrl,
                    }),
                });
                if (!tokenRes.ok) {
                    const text = await tokenRes.text();
                    request.log.error({ status: tokenRes.status, text }, 'Discord token exchange failed');
                    throw new Error('Échec échange token Discord');
                }
                const tokens = (await tokenRes.json());
                const userRes = await fetch('https://discord.com/api/users/@me', {
                    headers: { Authorization: `Bearer ${tokens.access_token}` },
                });
                if (!userRes.ok) {
                    throw new Error('Impossible de récupérer le profil Discord');
                }
                const discordUser = (await userRes.json());
                const avatarUrl = discordUser.avatar
                    ? `https://cdn.discordapp.com/avatars/${discordUser.id}/${discordUser.avatar}.png?size=256`
                    : null;
                user = await findOrCreateOAuthUser({
                    provider: 'discord',
                    providerAccountId: discordUser.id,
                    email: discordUser.email ?? null,
                    emailVerified: Boolean(discordUser.verified),
                    username: discordUser.username,
                    displayName: discordUser.global_name ?? discordUser.username,
                    avatarUrl,
                    accessToken: tokens.access_token,
                    refreshToken: tokens.refresh_token ?? null,
                    expiresAt: tokens.expires_in
                        ? new Date(Date.now() + tokens.expires_in * 1000)
                        : null,
                    linkUserId: storedState.userId,
                });
            }
            else {
                const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: new URLSearchParams({
                        client_id: env.GOOGLE_CLIENT_ID,
                        client_secret: env.GOOGLE_CLIENT_SECRET,
                        grant_type: 'authorization_code',
                        code: query.code,
                        redirect_uri: callbackUrl,
                    }),
                });
                if (!tokenRes.ok) {
                    const text = await tokenRes.text();
                    request.log.error({ status: tokenRes.status, text }, 'Google token exchange failed');
                    throw new Error('Échec échange token Google');
                }
                const tokens = (await tokenRes.json());
                const userRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
                    headers: { Authorization: `Bearer ${tokens.access_token}` },
                });
                if (!userRes.ok) {
                    throw new Error('Impossible de récupérer le profil Google');
                }
                const googleUser = (await userRes.json());
                user = await findOrCreateOAuthUser({
                    provider: 'google',
                    providerAccountId: googleUser.sub,
                    email: googleUser.email ?? null,
                    emailVerified: Boolean(googleUser.email_verified),
                    username: googleUser.email ? googleUser.email.split('@')[0] ?? null : null,
                    displayName: googleUser.name ?? googleUser.given_name ?? null,
                    avatarUrl: googleUser.picture ?? null,
                    accessToken: tokens.access_token,
                    refreshToken: tokens.refresh_token ?? null,
                    expiresAt: tokens.expires_in
                        ? new Date(Date.now() + tokens.expires_in * 1000)
                        : null,
                    linkUserId: storedState.userId,
                });
            }
            const session = await createLoomSession(user.id, getSessionMeta(request));
            if (storedState.redirectUri) {
                const target = new URL(storedState.redirectUri);
                target.searchParams.set('token', session.token);
                return reply.redirect(target.toString());
            }
            return reply
                .type('text/html; charset=utf-8')
                .send(buildResultPage(`Connecté en tant que @${user.username}`, 'Tu peux fermer cet onglet et retourner dans Loom.'));
        }
        catch (err) {
            request.log.error({ err, provider }, 'OAuth callback failed');
            return reply
                .status(500)
                .type('text/html; charset=utf-8')
                .send(buildResultPage('Erreur de connexion', err instanceof Error ? err.message : 'Erreur interne OAuth', true));
        }
    });
    app.get('/auth/cli-login', async (request, reply) => {
        const parsed = z
            .object({
            redirect_uri: z.string().url(),
        })
            .safeParse(request.query);
        if (!parsed.success || !isAllowedRedirectUri(parsed.data.redirect_uri)) {
            return reply.status(400).send({ error: 'redirect_uri must be localhost/127.0.0.1' });
        }
        const redirectUri = parsed.data.redirect_uri;
        const encodedRedirect = encodeURIComponent(redirectUri);
        const hasDiscord = isProviderConfigured('discord');
        const hasGoogle = isProviderConfigured('google');
        const html = `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Loom — Connexion</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: system-ui, -apple-system, sans-serif; background: #0b0b0f; color: #f4f4f5; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 20px; }
    .card { width: 100%; max-width: 400px; background: #14141a; border: 1px solid #262632; border-radius: 16px; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,0.45); }
    h1 { margin: 0 0 6px; font-size: 22px; text-align: center; letter-spacing: -0.02em; }
    .subtitle { margin: 0 0 22px; text-align: center; color: #a1a1aa; font-size: 14px; }
    .oauth-list { display: flex; flex-direction: column; gap: 10px; margin-bottom: 18px; }
    .oauth-btn { display: flex; align-items: center; justify-content: center; gap: 10px; width: 100%; padding: 11px 14px; border-radius: 10px; text-decoration: none; font-weight: 600; font-size: 14px; transition: opacity .15s; }
    .oauth-btn:hover { opacity: 0.9; }
    .discord { background: #5865F2; color: #fff; }
    .google { background: #fff; color: #111827; }
    .divider { display: flex; align-items: center; gap: 12px; color: #71717a; font-size: 12px; margin: 16px 0; }
    .divider::before, .divider::after { content: ""; flex: 1; height: 1px; background: #262632; }
    .tabs { display: flex; gap: 6px; background: #0f0f14; padding: 4px; border-radius: 10px; margin-bottom: 16px; }
    .tab { flex: 1; padding: 8px; border: 0; border-radius: 8px; background: transparent; color: #a1a1aa; font-weight: 600; font-size: 13px; cursor: pointer; }
    .tab.active { background: #232332; color: #fff; }
    label { display: block; font-size: 12px; color: #a1a1aa; margin-bottom: 6px; }
    input { width: 100%; padding: 10px 12px; border-radius: 9px; border: 1px solid #2a2a38; background: #0f0f14; color: #f4f4f5; font-size: 14px; margin-bottom: 12px; }
    input:focus { outline: none; border-color: #8b5cf6; }
    .submit { width: 100%; padding: 11px; border: 0; border-radius: 10px; background: #8b5cf6; color: #fff; font-weight: 600; font-size: 14px; cursor: pointer; }
    .submit:hover { background: #7c3aed; }
    .submit:disabled { opacity: 0.6; cursor: not-allowed; }
    .msg { margin-top: 12px; font-size: 13px; text-align: center; min-height: 18px; color: #f87171; }
    .msg.ok { color: #4ade80; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Loom</h1>
    <p class="subtitle">Connecte-toi pour autoriser Loom CLI</p>

    ${hasDiscord || hasGoogle
            ? `<div class="oauth-list">
      ${hasDiscord ? `<a class="oauth-btn discord" href="/api/v1/auth/oauth/discord?redirect_uri=${encodedRedirect}">Continuer avec Discord</a>` : ''}
      ${hasGoogle ? `<a class="oauth-btn google" href="/api/v1/auth/oauth/google?redirect_uri=${encodedRedirect}">Continuer avec Google</a>` : ''}
    </div>
    <div class="divider">ou par email</div>`
            : ''}

    <div class="tabs">
      <button type="button" class="tab active" id="tab-login">Connexion</button>
      <button type="button" class="tab" id="tab-register">Créer un compte</button>
    </div>

    <form id="login-form">
      <label for="login-id">Email ou nom d'utilisateur</label>
      <input id="login-id" type="text" required autocomplete="username" />
      <label for="login-pw">Mot de passe</label>
      <input id="login-pw" type="password" required autocomplete="current-password" />
      <button class="submit" type="submit">Se connecter</button>
    </form>

    <form id="register-form" class="hidden">
      <label for="reg-email">Email</label>
      <input id="reg-email" type="email" required autocomplete="email" />
      <label for="reg-user">Nom d'utilisateur</label>
      <input id="reg-user" type="text" required minlength="3" maxlength="30" autocomplete="username" />
      <label for="reg-pw">Mot de passe (8 caractères min.)</label>
      <input id="reg-pw" type="password" required minlength="8" autocomplete="new-password" />
      <button class="submit" type="submit">Créer mon compte</button>
    </form>

    <div class="msg" id="msg"></div>
  </div>

  <script>
    const redirectUri = ${JSON.stringify(redirectUri)};
    const tabLogin = document.getElementById('tab-login');
    const tabRegister = document.getElementById('tab-register');
    const loginForm = document.getElementById('login-form');
    const registerForm = document.getElementById('register-form');
    const msg = document.getElementById('msg');

    function setMsg(text, ok = false) {
      msg.textContent = text;
      msg.className = ok ? 'msg ok' : 'msg';
    }

    tabLogin.addEventListener('click', () => {
      tabLogin.classList.add('active');
      tabRegister.classList.remove('active');
      loginForm.classList.remove('hidden');
      registerForm.classList.add('hidden');
      setMsg('');
    });

    tabRegister.addEventListener('click', () => {
      tabRegister.classList.add('active');
      tabLogin.classList.remove('active');
      registerForm.classList.remove('hidden');
      loginForm.classList.add('hidden');
      setMsg('');
    });

    function finishWithToken(token) {
      setMsg('Connecté ! Redirection vers Loom CLI...', true);
      const target = new URL(redirectUri);
      target.searchParams.set('token', token);
      window.location.href = target.toString();
    }

    loginForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      setMsg('');
      const btn = loginForm.querySelector('button');
      btn.disabled = true;
      try {
        const res = await fetch('/api/v1/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            identifier: document.getElementById('login-id').value.trim(),
            password: document.getElementById('login-pw').value,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : 'Identifiants invalides');
        finishWithToken(data.token);
      } catch (err) {
        setMsg(err.message || 'Erreur de connexion');
        btn.disabled = false;
      }
    });

    registerForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      setMsg('');
      const btn = registerForm.querySelector('button');
      btn.disabled = true;
      try {
        const res = await fetch('/api/v1/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: document.getElementById('reg-email').value.trim(),
            username: document.getElementById('reg-user').value.trim(),
            password: document.getElementById('reg-pw').value,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : 'Impossible de créer le compte');
        finishWithToken(data.token);
      } catch (err) {
        setMsg(err.message || 'Erreur inscription');
        btn.disabled = false;
      }
    });
  </script>
</body>
</html>`;
        return reply.type('text/html; charset=utf-8').send(html);
    });
}
//# sourceMappingURL=auth.js.map