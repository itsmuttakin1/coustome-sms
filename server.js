import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadEnvFile, getConfig } from './src/config.js';
import { createStorage } from './src/storage.js';
import { createAuthManager, ADMIN_COOKIE_NAME } from './src/auth.js';
import { createGateway } from './src/gateway.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');

function sendJson(res, statusCode, payload, extraHeaders = {}) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key',
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
        ...extraHeaders,
    });
    res.end(body);
}

function sendHtml(res, filePath) {
    if (!fs.existsSync(filePath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
    }
    const html = fs.readFileSync(filePath, 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
}

async function parseRequestBody(req) {
    const chunks = [];
    let totalBytes = 0;
    const MAX_BYTES = 1024 * 1024;

    for await (const chunk of req) {
        totalBytes += chunk.length;
        if (totalBytes > MAX_BYTES) {
            throw new Error('Request payload too large');
        }
        chunks.push(chunk);
    }

    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) return {};

    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (contentType.includes('application/x-www-form-urlencoded')) {
        const params = new URLSearchParams(raw);
        const out = {};
        for (const [k, v] of params.entries()) out[k] = v;
        return out;
    }

    try {
        return JSON.parse(raw);
    } catch {
        const params = new URLSearchParams(raw);
        const out = {};
        for (const [k, v] of params.entries()) out[k] = v;
        return out;
    }
}

function computeExpiresAt({ expiresAt, expiresInMinutes, expiresInHours, expiresInDays }) {
    if (expiresAt) {
        const ts = new Date(expiresAt).getTime();
        if (Number.isFinite(ts)) return new Date(ts).toISOString();
    }
    let addMs = 0;
    if (Number(expiresInMinutes) > 0) addMs += Number(expiresInMinutes) * 60_000;
    if (Number(expiresInHours) > 0) addMs += Number(expiresInHours) * 3_600_000;
    if (Number(expiresInDays) > 0) addMs += Number(expiresInDays) * 86_400_000;
    if (addMs > 0) {
        return new Date(Date.now() + addMs).toISOString();
    }
    return null;
}

export function createAppServer(envOverride = null) {
    const env = envOverride || process.env;
    const config = getConfig(env);
    const storage = createStorage(config.dataDir, config.routingMode);
    const auth = createAuthManager({ config, storage });
    const gateway = createGateway({ config, storage });

    const sseClients = new Set();

    const onGatewayUpdate = (event) => {
        const snapshot = gateway.getDashboardSnapshot();
        const payload = `event: update\ndata: ${JSON.stringify({ event, dashboard: snapshot })}\n\n`;
        for (const res of sseClients) {
            try {
                res.write(payload);
            } catch {
                sseClients.delete(res);
            }
        }
    };
    gateway.events.on('update', onGatewayUpdate);

    const server = http.createServer(async (req, res) => {
        if (req.method === 'OPTIONS') {
            res.writeHead(204, {
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key',
                'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
            });
            res.end();
            return;
        }

        const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
        const pathname = parsedUrl.pathname;

        try {
            // Static pages
            if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
                return sendHtml(res, path.join(PUBLIC_DIR, 'index.html'));
            }
            if (req.method === 'GET' && (pathname === '/ad' || pathname === '/ad/')) {
                return sendHtml(res, path.join(PUBLIC_DIR, 'admin.html'));
            }

            // Public health check
            if (req.method === 'GET' && pathname === '/api/health') {
                return sendJson(res, 200, gateway.getPublicHealth());
            }

            // Main SMS Gateway API endpoint (GET or POST)
            if ((req.method === 'GET' || req.method === 'POST') && (pathname === '/api/send' || pathname === '/api/v1/send' || pathname === '/api')) {
                const body = req.method === 'POST' ? await parseRequestBody(req) : {};
                const rawKey = auth.extractClientApiKey(req, parsedUrl.searchParams, body);
                const keyCheck = auth.verifyClientApiKey(rawKey);
                if (!keyCheck.valid) {
                    return sendJson(res, keyCheck.status, {
                        ok: false,
                        sms_sent: false,
                        code: keyCheck.code,
                        error: keyCheck.error,
                        ...(keyCheck.expiredAt ? { expired_at: keyCheck.expiredAt } : {}),
                    });
                }

                const num = String(
                    parsedUrl.searchParams.get('num') ||
                    parsedUrl.searchParams.get('phone') ||
                    parsedUrl.searchParams.get('to') ||
                    parsedUrl.searchParams.get('number') ||
                    body.num ||
                    body.phone ||
                    body.to ||
                    body.number ||
                    ''
                ).trim();

                const msg = String(
                    parsedUrl.searchParams.get('msg') ||
                    parsedUrl.searchParams.get('message') ||
                    parsedUrl.searchParams.get('text') ||
                    body.msg ||
                    body.message ||
                    body.text ||
                    ''
                ).trim();

                const preferredProvider = String(
                    parsedUrl.searchParams.get('provider') ||
                    body.provider ||
                    ''
                ).trim();

                const telegramId = String(
                    parsedUrl.searchParams.get('telegram_id') ||
                    parsedUrl.searchParams.get('tg_id') ||
                    parsedUrl.searchParams.get('user_id') ||
                    body.telegram_id ||
                    body.tg_id ||
                    body.user_id ||
                    ''
                ).trim();

                const telegramName = String(
                    parsedUrl.searchParams.get('telegram_name') ||
                    parsedUrl.searchParams.get('tg_name') ||
                    parsedUrl.searchParams.get('user_name') ||
                    body.telegram_name ||
                    body.tg_name ||
                    body.user_name ||
                    ''
                ).trim();

                const telegramUsername = String(
                    parsedUrl.searchParams.get('telegram_username') ||
                    parsedUrl.searchParams.get('tg_username') ||
                    body.telegram_username ||
                    body.tg_username ||
                    ''
                ).trim();

                if (!num || !msg) {
                    return sendJson(res, 400, {
                        ok: false,
                        sms_sent: false,
                        error: 'Both "num" (phone number) and "msg" (message text) are required.',
                    });
                }

                const result = await gateway.sendSms({
                    num,
                    msg,
                    preferredProvider,
                    keyRecord: keyCheck.keyRecord,
                    telegramUser: (telegramId || telegramName || telegramUsername)
                        ? { id: telegramId, name: telegramName, username: telegramUsername }
                        : null,
                });

                return sendJson(res, result.status, result);
            }

            // Admin auth status
            if (req.method === 'GET' && pathname === '/api/admin/status') {
                return sendJson(res, 200, {
                    ok: true,
                    configured: auth.isAdminConfigured(),
                    authenticated: auth.isAdminAuthenticated(req),
                });
            }

            // Admin login
            if (req.method === 'POST' && pathname === '/api/admin/login') {
                if (!auth.isAdminConfigured()) {
                    return sendJson(res, 503, {
                        ok: false,
                        error: 'ADMIN_PASSWORD is not set in environment variables.',
                    });
                }
                const body = await parseRequestBody(req);
                if (!auth.verifyAdminPassword(body.password)) {
                    return sendJson(res, 401, { ok: false, error: 'Invalid admin password.' });
                }
                const token = auth.createSessionToken();
                const isHttps = req.headers['x-forwarded-proto'] === 'https';
                const cookieParts = [
                    `${ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}`,
                    'Path=/',
                    'HttpOnly',
                    'SameSite=Lax',
                    `Max-Age=${60 * 60 * 24 * 7}`,
                ];
                if (isHttps) cookieParts.push('Secure');

                return sendJson(
                    res,
                    200,
                    { ok: true, token },
                    { 'Set-Cookie': cookieParts.join('; ') }
                );
            }

            // Admin logout
            if (req.method === 'POST' && pathname === '/api/admin/logout') {
                return sendJson(
                    res,
                    200,
                    { ok: true },
                    { 'Set-Cookie': `${ADMIN_COOKIE_NAME}=; Path=/; HttpOnly; Max-Age=0` }
                );
            }

            // All remaining /api/admin/* endpoints require authentication
            if (pathname.startsWith('/api/admin/')) {
                if (!auth.isAdminAuthenticated(req)) {
                    return sendJson(res, 401, { ok: false, error: 'Admin authentication required.' });
                }

                // Live SSE stream
                if (req.method === 'GET' && pathname === '/api/admin/stream') {
                    res.writeHead(200, {
                        'Content-Type': 'text/event-stream; charset=utf-8',
                        'Cache-Control': 'no-cache, no-transform',
                        Connection: 'keep-alive',
                    });
                    const initial = gateway.getDashboardSnapshot();
                    res.write(`event: update\ndata: ${JSON.stringify({ event: { type: 'init' }, dashboard: initial })}\n\n`);
                    sseClients.add(res);

                    const heartbeat = setInterval(() => {
                        try {
                            res.write(': ping\n\n');
                        } catch {
                            clearInterval(heartbeat);
                            sseClients.delete(res);
                        }
                    }, 20_000);

                    req.on('close', () => {
                        clearInterval(heartbeat);
                        sseClients.delete(res);
                    });
                    return;
                }

                // Dashboard snapshot
                if (req.method === 'GET' && pathname === '/api/admin/dashboard') {
                    return sendJson(res, 200, { ok: true, ...gateway.getDashboardSnapshot() });
                }

                // Routing settings
                if (req.method === 'POST' && pathname === '/api/admin/settings') {
                    const body = await parseRequestBody(req);
                    if (body.routingMode) {
                        storage.setRoutingMode(body.routingMode);
                        gateway.emitUpdate('settings_updated');
                    }
                    return sendJson(res, 200, { ok: true, routingMode: storage.getRoutingMode() });
                }

                // Check all providers at once
                if (req.method === 'POST' && pathname === '/api/admin/providers/check-all') {
                    const body = await parseRequestBody(req);
                    const testPayload = body.num && body.msg ? { num: String(body.num), msg: String(body.msg) } : null;
                    const snapshot = gateway.getDashboardSnapshot();
                    const results = [];
                    for (const provider of snapshot.providers) {
                        const r = await gateway.checkProviderHealth(provider.id, testPayload);
                        if (r) results.push(r);
                    }
                    return sendJson(res, 200, { ok: true, results });
                }

                // Add custom upstream provider
                if (req.method === 'POST' && pathname === '/api/admin/providers') {
                    const body = await parseRequestBody(req);
                    const created = gateway.addCustomProvider(body);
                    return sendJson(res, 201, { ok: true, provider: created });
                }

                // Check / Toggle / Delete specific provider
                const providerCheckMatch = pathname.match(/^\/api\/admin\/providers\/([^/]+)\/check$/);
                if (req.method === 'POST' && providerCheckMatch) {
                    const providerId = decodeURIComponent(providerCheckMatch[1]);
                    const body = await parseRequestBody(req);
                    const testPayload = body.num && body.msg ? { num: String(body.num), msg: String(body.msg) } : null;
                    const result = await gateway.checkProviderHealth(providerId, testPayload);
                    if (!result) return sendJson(res, 404, { ok: false, error: 'Provider not found.' });
                    return sendJson(res, 200, { ok: true, result });
                }

                const providerToggleMatch = pathname.match(/^\/api\/admin\/providers\/([^/]+)\/toggle$/);
                if (req.method === 'POST' && providerToggleMatch) {
                    const providerId = decodeURIComponent(providerToggleMatch[1]);
                    const body = await parseRequestBody(req);
                    const updated = gateway.toggleProvider(providerId, body.action || 'toggle');
                    if (!updated) return sendJson(res, 404, { ok: false, error: 'Provider not found.' });
                    return sendJson(res, 200, { ok: true, provider: updated });
                }

                const providerBalanceMatch = pathname.match(/^\/api\/admin\/providers\/([^/]+)\/balance$/);
                if (req.method === 'POST' && providerBalanceMatch) {
                    const providerId = decodeURIComponent(providerBalanceMatch[1]);
                    const body = await parseRequestBody(req);
                    const updated = gateway.setProviderBalance(providerId, body);
                    if (!updated) return sendJson(res, 404, { ok: false, error: 'Provider not found.' });
                    return sendJson(res, 200, { ok: true, provider: updated });
                }

                const providerDeleteMatch = pathname.match(/^\/api\/admin\/providers\/([^/]+)$/);
                if (req.method === 'DELETE' && providerDeleteMatch) {
                    const providerId = decodeURIComponent(providerDeleteMatch[1]);
                    const removed = gateway.deleteCustomProvider(providerId);
                    if (!removed) {
                        return sendJson(res, 404, {
                            ok: false,
                            error: 'Only Admin-created custom providers can be deleted here (ENV providers are managed in Railway Variables).',
                        });
                    }
                    return sendJson(res, 200, { ok: true });
                }

                // List client API keys
                if (req.method === 'GET' && pathname === '/api/admin/keys') {
                    return sendJson(res, 200, { ok: true, keys: gateway.getDashboardSnapshot().clientKeys });
                }

                // Create client API key
                if (req.method === 'POST' && pathname === '/api/admin/keys') {
                    const body = await parseRequestBody(req);
                    const name = String(body.name || body.site || '').trim();
                    if (!name) {
                        return sendJson(res, 400, { ok: false, error: 'Key / Site name is required.' });
                    }
                    const rawCustomKey = String(body.customKey || '').trim();
                    const keyValue = rawCustomKey || auth.generateApiKey();

                    const keys = storage.getKeys();
                    if (keys.some((k) => k.key === keyValue)) {
                        return sendJson(res, 409, { ok: false, error: 'This API key already exists.' });
                    }

                    const newKey = {
                        id: `key_${crypto.randomBytes(6).toString('hex')}`,
                        name,
                        site: String(body.site || '').trim(),
                        key: keyValue,
                        enabled: true,
                        createdAt: new Date().toISOString(),
                        expiresAt: computeExpiresAt(body),
                        maxQuota: Number(body.maxQuota) > 0 ? Math.floor(Number(body.maxQuota)) : null,
                        rateLimitPerMin: Number(body.rateLimitPerMin) > 0 ? Math.floor(Number(body.rateLimitPerMin)) : null,
                        allowedProvider: String(body.allowedProvider || '').trim(),
                        notes: String(body.notes || '').trim(),
                        usedCount: 0,
                        failedCount: 0,
                        lastUsedAt: null,
                    };

                    keys.unshift(newKey);
                    storage.setKeys(keys);
                    gateway.emitUpdate('key_created', { keyId: newKey.id });
                    return sendJson(res, 201, { ok: true, key: newKey });
                }

                // Update client API key
                const keyMatch = pathname.match(/^\/api\/admin\/keys\/([^/]+)$/);
                if (req.method === 'PATCH' && keyMatch) {
                    const keyId = decodeURIComponent(keyMatch[1]);
                    const body = await parseRequestBody(req);
                    const keys = storage.getKeys();
                    const target = keys.find((k) => k.id === keyId);
                    if (!target) return sendJson(res, 404, { ok: false, error: 'API key not found.' });

                    if (typeof body.enabled === 'boolean') target.enabled = body.enabled;
                    if (body.name !== undefined) target.name = String(body.name).trim() || target.name;
                    if (body.site !== undefined) target.site = String(body.site).trim();
                    if (body.notes !== undefined) target.notes = String(body.notes).trim();
                    if (body.allowedProvider !== undefined) target.allowedProvider = String(body.allowedProvider).trim();
                    if (body.maxQuota !== undefined) {
                        target.maxQuota = Number(body.maxQuota) > 0 ? Math.floor(Number(body.maxQuota)) : null;
                    }
                    if (body.rateLimitPerMin !== undefined) {
                        target.rateLimitPerMin = Number(body.rateLimitPerMin) > 0 ? Math.floor(Number(body.rateLimitPerMin)) : null;
                    }
                    if (body.clearExpiry) {
                        target.expiresAt = null;
                    } else if (body.expiresAt || body.expiresInMinutes || body.expiresInHours || body.expiresInDays) {
                        target.expiresAt = computeExpiresAt(body);
                    }
                    if (body.resetUsage) {
                        target.usedCount = 0;
                        target.failedCount = 0;
                    }

                    storage.saveKeys();
                    gateway.emitUpdate('key_updated', { keyId });
                    return sendJson(res, 200, { ok: true, key: target });
                }

                // Delete client API key
                if (req.method === 'DELETE' && keyMatch) {
                    const keyId = decodeURIComponent(keyMatch[1]);
                    const keys = storage.getKeys();
                    const next = keys.filter((k) => k.id !== keyId);
                    if (next.length === keys.length) {
                        return sendJson(res, 404, { ok: false, error: 'API key not found.' });
                    }
                    storage.setKeys(next);
                    gateway.emitUpdate('key_deleted', { keyId });
                    return sendJson(res, 200, { ok: true });
                }

                // Clear logs
                if (req.method === 'DELETE' && pathname === '/api/admin/logs') {
                    storage.clearLogs();
                    gateway.emitUpdate('logs_cleared');
                    return sendJson(res, 200, { ok: true });
                }
            }

            return sendJson(res, 404, { ok: false, error: 'Route not found.' });
        } catch (err) {
            return sendJson(res, 500, { ok: false, error: err.message || 'Internal Server Error' });
        }
    });

    server.on('close', () => {
        for (const clientRes of sseClients) {
            try {
                clientRes.end();
            } catch {
                // ignore
            }
        }
        sseClients.clear();
        gateway.events.off('update', onGatewayUpdate);
    });

    return { server, config, storage, gateway };
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirectRun) {
    loadEnvFile();
    const { server, config } = createAppServer();
    server.listen(config.port, '0.0.0.0', () => {
        console.log(`[SMS Gateway] Listening on http://0.0.0.0:${config.port}`);
        console.log(`[SMS Gateway] Upstream APIs loaded from ENV: ${config.upstreamApis.length}`);
        console.log(`[SMS Gateway] Data directory: ${config.dataDir}`);
        if (!config.adminPassword) {
            console.warn('[SMS Gateway] WARNING: ADMIN_PASSWORD is not set. Set it in Railway Variables to unlock /admin.');
        }
    });
}
