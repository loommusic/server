import { z } from 'zod';
import { createLoomSession, requireAuth } from '../auth/clerk.js';
import { env } from '../config/env.js';
function decodeClerkFrontendApi(publishableKey) {
    const parts = publishableKey.split('_');
    if (parts.length < 3)
        return null;
    try {
        const decoded = Buffer.from(parts.slice(2).join('_'), 'base64').toString('utf8');
        return decoded.replace(/\$$/, '');
    }
    catch {
        return null;
    }
}
export async function authCliRoutes(app) {
    app.post('/auth/session', { preHandler: [requireAuth] }, async (request, reply) => {
        const session = await createLoomSession(request.authUser.id);
        return reply.send({
            token: session.token,
            expiresAt: session.expiresAt.toISOString(),
            user: request.authUser,
        });
    });
    app.get('/auth/cli-login', async (request, reply) => {
        const parsed = z
            .object({
            redirect_uri: z.string().url(),
        })
            .safeParse(request.query);
        if (!parsed.success) {
            return reply.status(400).send({ error: 'Invalid redirect_uri' });
        }
        const redirectUrl = new URL(parsed.data.redirect_uri);
        const isLocalhost = redirectUrl.protocol === 'http:' &&
            (redirectUrl.hostname === '127.0.0.1' || redirectUrl.hostname === 'localhost');
        if (!isLocalhost) {
            return reply.status(400).send({ error: 'redirect_uri must be localhost/127.0.0.1' });
        }
        const frontendApi = decodeClerkFrontendApi(env.CLERK_PUBLISHABLE_KEY);
        if (!env.CLERK_PUBLISHABLE_KEY || !frontendApi) {
            return reply.status(500).send({ error: 'CLERK_PUBLISHABLE_KEY not configured' });
        }
        const html = `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Loom CLI — Connexion Clerk</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0f0f12; color: #f4f4f5; display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
    #status { margin-bottom: 16px; color: #a1a1aa; }
  </style>
</head>
<body>
  <div id="status">Chargement Clerk...</div>
  <div id="sign-in"></div>
  <script
    async
    crossorigin="anonymous"
    src="https://${frontendApi}/npm/@clerk/ui@1/dist/ui.browser.js"
    type="text/javascript"
  ></script>
  <script
    async
    crossorigin="anonymous"
    data-clerk-publishable-key="${env.CLERK_PUBLISHABLE_KEY}"
    src="https://${frontendApi}/npm/@clerk/clerk-js@6/dist/clerk.browser.js"
    type="text/javascript"
  ></script>
  <script>
    const redirectUri = ${JSON.stringify(parsed.data.redirect_uri)};
    async function getCliToken(session) {
      try {
        const longToken = await session.getToken({ template: 'loom-cli' });
        if (longToken) return longToken;
      } catch {}
      return session.getToken();
    }
    window.addEventListener('load', async () => {
      const status = document.getElementById('status');
      try {
        await window.Clerk.load(
          window.__internal_ClerkUICtor
            ? { ui: { ClerkUI: window.__internal_ClerkUICtor } }
            : undefined
        );
        if (window.Clerk.session) {
          status.textContent = 'Connecté, redirection vers Loom CLI...';
          const token = await getCliToken(window.Clerk.session);
          const target = new URL(redirectUri);
          target.searchParams.set('token', token);
          window.location.href = target.toString();
          return;
        }
        status.textContent = 'Connecte-toi pour autoriser Loom CLI :';
        window.Clerk.mountSignIn(document.getElementById('sign-in'), {
          forceRedirectUrl: window.location.href,
          fallbackRedirectUrl: window.location.href,
          signUpForceRedirectUrl: window.location.href,
          signUpFallbackRedirectUrl: window.location.href,
        });
        window.Clerk.addListener(async ({ session }) => {
          if (session) {
            status.textContent = 'Connecté, redirection vers Loom CLI...';
            const token = await getCliToken(session);
            const target = new URL(redirectUri);
            target.searchParams.set('token', token);
            window.location.href = target.toString();
          }
        });
      } catch (err) {
        status.textContent = 'Erreur Clerk: ' + (err && err.message ? err.message : err);
      }
    });
  </script>
</body>
</html>`;
        return reply.type('text/html; charset=utf-8').send(html);
    });
}
//# sourceMappingURL=authCli.js.map