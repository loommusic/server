import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { Webhook } from 'svix';
import { env } from '../config/env.js';
import { db } from '../db/index.js';
import { users } from '../db/schema.js';

interface ClerkWebhookEvent {
  type: string;
  data: {
    id: string;
    username?: string | null;
    first_name?: string | null;
    last_name?: string | null;
    image_url?: string | null;
    primary_email_address_id?: string | null;
    primary_phone_number_id?: string | null;
    email_addresses?: Array<{ id: string; email_address: string }>;
    phone_numbers?: Array<{ id: string; phone_number: string }>;
  };
}

export async function webhookRoutes(app: FastifyInstance): Promise<void> {
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    done(null, body);
  });

  app.post('/webhooks/clerk', async (request, reply) => {
    if (!env.CLERK_WEBHOOK_SECRET) {
      return reply.status(500).send({ error: 'CLERK_WEBHOOK_SECRET not configured' });
    }

    const svixId = request.headers['svix-id'] as string | undefined;
    const svixTimestamp = request.headers['svix-timestamp'] as string | undefined;
    const svixSignature = request.headers['svix-signature'] as string | undefined;

    if (!svixId || !svixTimestamp || !svixSignature) {
      return reply.status(400).send({ error: 'Missing Svix headers' });
    }

    let evt: ClerkWebhookEvent;
    try {
      const wh = new Webhook(env.CLERK_WEBHOOK_SECRET);
      evt = wh.verify(request.body as string, {
        'svix-id': svixId,
        'svix-timestamp': svixTimestamp,
        'svix-signature': svixSignature,
      }) as ClerkWebhookEvent;
    } catch {
      return reply.status(400).send({ error: 'Invalid webhook signature' });
    }

    const data = evt.data;
    if (evt.type === 'user.created' || evt.type === 'user.updated') {
      const primaryEmail =
        data.email_addresses?.find((e) => e.id === data.primary_email_address_id)?.email_address ??
        data.email_addresses?.[0]?.email_address ??
        null;
      const primaryPhone =
        data.phone_numbers?.find((p) => p.id === data.primary_phone_number_id)?.phone_number ??
        data.phone_numbers?.[0]?.phone_number ??
        null;
      const username = (
        data.username ??
        (primaryEmail ? primaryEmail.split('@')[0] : `user_${data.id.slice(-6)}`)
      ).toLowerCase();
      const displayName = [data.first_name, data.last_name].filter(Boolean).join(' ') || username;

      await db
        .insert(users)
        .values({
          clerkId: data.id,
          username,
          email: primaryEmail,
          phone: primaryPhone,
          displayName,
          avatarUrl: data.image_url ?? null,
        })
        .onConflictDoUpdate({
          target: users.clerkId,
          set: {
            username,
            email: primaryEmail,
            phone: primaryPhone,
            displayName,
            avatarUrl: data.image_url ?? null,
            updatedAt: new Date(),
          },
        });
    } else if (evt.type === 'user.deleted' && data.id) {
      await db.delete(users).where(eq(users.clerkId, data.id));
    }

    return reply.send({ received: true });
  });
}
