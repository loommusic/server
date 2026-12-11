import { z } from 'zod';
import { requireAuth, verifyLoomSession } from '../auth/auth.js';
const userDevices = new Map();
function broadcastToUser(userId, payload, excludeDeviceId) {
    const devices = userDevices.get(userId);
    if (!devices)
        return;
    const raw = JSON.stringify(payload);
    for (const dev of devices.values()) {
        if (excludeDeviceId && dev.deviceId === excludeDeviceId)
            continue;
        if (dev.socket.readyState === 1) {
            dev.socket.send(raw);
        }
    }
}
function getPublicDeviceList(userId) {
    const devices = userDevices.get(userId);
    if (!devices)
        return [];
    return [...devices.values()].map((d) => ({
        deviceId: d.deviceId,
        deviceName: d.deviceName,
        deviceType: d.deviceType,
        isActive: d.isActive,
        lastSeenAt: d.lastSeenAt,
    }));
}
export async function connectRoutes(app) {
    app.get('/connect/ws', { websocket: true }, async (socket, request) => {
        const query = request.query;
        const authHeader = request.headers.authorization;
        const token = query.token ?? (authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : '');
        const user = token ? await verifyLoomSession(token).catch(() => null) : null;
        if (!user) {
            socket.close(4001, 'Unauthorized');
            return;
        }
        let currentDeviceId = null;
        socket.on('message', (rawMsg) => {
            try {
                const msg = JSON.parse(rawMsg.toString());
                if (msg.type === 'register' && msg.deviceId) {
                    currentDeviceId = msg.deviceId;
                    let map = userDevices.get(user.id);
                    if (!map) {
                        map = new Map();
                        userDevices.set(user.id, map);
                    }
                    const hasActive = [...map.values()].some((d) => d.isActive);
                    map.set(msg.deviceId, {
                        deviceId: msg.deviceId,
                        deviceName: msg.deviceName ?? 'Loom Device',
                        deviceType: msg.deviceType ?? 'desktop',
                        isActive: !hasActive,
                        lastSeenAt: Date.now(),
                        socket,
                    });
                    broadcastToUser(user.id, {
                        type: 'devices_updated',
                        devices: getPublicDeviceList(user.id),
                    });
                }
                else if (msg.type === 'state_sync' && currentDeviceId) {
                    broadcastToUser(user.id, { type: 'state_sync', fromDeviceId: currentDeviceId, payload: msg.payload }, currentDeviceId);
                }
                else if (msg.type === 'command' && msg.targetDeviceId) {
                    const target = userDevices.get(user.id)?.get(msg.targetDeviceId);
                    if (target && target.socket.readyState === 1) {
                        target.socket.send(JSON.stringify({
                            type: 'command',
                            fromDeviceId: currentDeviceId,
                            command: msg.command,
                            payload: msg.payload,
                        }));
                    }
                }
            }
            catch {
                // Ignore malformed WS frames
            }
        });
        socket.on('close', () => {
            if (!currentDeviceId)
                return;
            const map = userDevices.get(user.id);
            if (!map)
                return;
            map.delete(currentDeviceId);
            if (map.size === 0) {
                userDevices.delete(user.id);
            }
            else {
                broadcastToUser(user.id, {
                    type: 'devices_updated',
                    devices: getPublicDeviceList(user.id),
                });
            }
        });
    });
    app.get('/connect/devices', { preHandler: [requireAuth] }, async (request, reply) => {
        return reply.send({ devices: getPublicDeviceList(request.authUser.id) });
    });
    app.post('/connect/transfer', { preHandler: [requireAuth] }, async (request, reply) => {
        const parsed = z
            .object({
            targetDeviceId: z.string().min(1),
            play: z.boolean().default(true),
        })
            .safeParse(request.body);
        if (!parsed.success)
            return reply.status(400).send({ error: parsed.error.flatten() });
        const map = userDevices.get(request.authUser.id);
        if (!map || !map.has(parsed.data.targetDeviceId)) {
            return reply.status(404).send({ error: 'Target device not connected' });
        }
        for (const dev of map.values()) {
            dev.isActive = dev.deviceId === parsed.data.targetDeviceId;
        }
        broadcastToUser(request.authUser.id, {
            type: 'transfer_playback',
            targetDeviceId: parsed.data.targetDeviceId,
            play: parsed.data.play,
            devices: getPublicDeviceList(request.authUser.id),
        });
        return reply.send({ transferred: true, activeDeviceId: parsed.data.targetDeviceId });
    });
    app.post('/connect/command', { preHandler: [requireAuth] }, async (request, reply) => {
        const parsed = z
            .object({
            targetDeviceId: z.string().optional(),
            command: z.enum([
                'play',
                'pause',
                'next',
                'prev',
                'seek',
                'volume',
                'shuffle',
                'repeat',
                'queue_add',
            ]),
            payload: z.record(z.unknown()).optional(),
        })
            .safeParse(request.body);
        if (!parsed.success)
            return reply.status(400).send({ error: parsed.error.flatten() });
        const map = userDevices.get(request.authUser.id);
        if (!map || map.size === 0) {
            return reply.status(404).send({ error: 'No connected devices' });
        }
        const target = parsed.data.targetDeviceId
            ? map.get(parsed.data.targetDeviceId)
            : [...map.values()].find((d) => d.isActive) ?? [...map.values()][0];
        if (!target || target.socket.readyState !== 1) {
            return reply.status(404).send({ error: 'Target device unavailable' });
        }
        target.socket.send(JSON.stringify({
            type: 'command',
            command: parsed.data.command,
            payload: parsed.data.payload ?? {},
        }));
        return reply.send({ delivered: true, targetDeviceId: target.deviceId });
    });
}
//# sourceMappingURL=connect.js.map