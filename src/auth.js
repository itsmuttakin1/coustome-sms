import crypto from 'node:crypto';

export const ADMIN_COOKIE_NAME = 'csms_admin_session';

export function maskSecret(secret) {
    if (!secret) return '';
    const str = String(secret);
    if (str.length <= 8) return `${str.slice(0, 2)}****`;
    return `${str.slice(0, 6)}...${str.slice(-4)}`;
}

export function parseCookies(cookieHeader = '') {
    const out = {};
    for (const part of String(cookieHeader).split(';')) {
        const idx = part.indexOf('=');
        if (idx === -1) continue;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        if (k) out[k] = decodeURIComponent(v);
    }
    return out;
}

export function createAuthManager({ config, storage }) {
    const fallbackRandom = crypto.randomBytes(32).toString('hex');
    const rateWindowMap = new Map();

    function getSigningKey() {
        if (config.adminSessionSecret) return config.adminSessionSecret;
        if (config.adminPassword) {
            return crypto.createHash('sha256').update(`csms-session:${config.adminPassword}`).digest('hex');
        }
        return fallbackRandom;
    }

    function safeCompare(a, b) {
        const bufA = Buffer.from(String(a || ''), 'utf8');
        const bufB = Buffer.from(String(b || ''), 'utf8');
        if (bufA.length !== bufB.length || bufA.length === 0) return false;
        return crypto.timingSafeEqual(bufA, bufB);
    }

    function isAdminConfigured() {
        return Boolean(config.adminPassword && config.adminPassword.length > 0);
    }

    function verifyAdminPassword(candidate) {
        if (!isAdminConfigured()) return false;
        return safeCompare(candidate, config.adminPassword);
    }

    function createSessionToken(ttlSeconds = 60 * 60 * 24 * 7) {
        const payload = {
            role: 'admin',
            iat: Math.floor(Date.now() / 1000),
            exp: Math.floor(Date.now() / 1000) + ttlSeconds,
        };
        const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
        const sig = crypto.createHmac('sha256', getSigningKey()).update(encoded).digest('base64url');
        return `${encoded}.${sig}`;
    }

    function verifySessionToken(token) {
        if (!token || typeof token !== 'string') return false;
        const parts = token.split('.');
        if (parts.length !== 2) return false;
        const [encoded, sig] = parts;
        const expectedSig = crypto.createHmac('sha256', getSigningKey()).update(encoded).digest('base64url');
        if (!safeCompare(sig, expectedSig)) return false;
        try {
            const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
            if (payload.role !== 'admin') return false;
            if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return false;
            return true;
        } catch {
            return false;
        }
    }

    function isAdminAuthenticated(req) {
        if (!isAdminConfigured()) return false;
        const authHeader = req.headers.authorization || '';
        if (authHeader.startsWith('Bearer ')) {
            const bearer = authHeader.slice(7).trim();
            if (verifySessionToken(bearer)) return true;
        }
        const cookies = parseCookies(req.headers.cookie || '');
        if (cookies[ADMIN_COOKIE_NAME] && verifySessionToken(cookies[ADMIN_COOKIE_NAME])) {
            return true;
        }
        return false;
    }

    function extractClientApiKey(req, queryParams, body) {
        const xKey = req.headers['x-api-key'];
        if (xKey && String(xKey).trim()) return String(xKey).trim();

        const authHeader = req.headers.authorization || '';
        if (authHeader.toLowerCase().startsWith('bearer ')) {
            const token = authHeader.slice(7).trim();
            if (token) return token;
        }

        if (queryParams) {
            const qKey = queryParams.get('api_key') || queryParams.get('key') || queryParams.get('token');
            if (qKey && qKey.trim()) return qKey.trim();
        }

        if (body && typeof body === 'object') {
            const bKey = body.api_key || body.key || body.token;
            if (bKey && String(bKey).trim()) return String(bKey).trim();
        }

        return '';
    }

    function checkRateLimit(keyId, limitPerMin) {
        if (!limitPerMin || limitPerMin <= 0) return { allowed: true };
        const now = Date.now();
        const cutoff = now - 60_000;
        const timestamps = (rateWindowMap.get(keyId) || []).filter((t) => t > cutoff);
        if (timestamps.length >= limitPerMin) {
            rateWindowMap.set(keyId, timestamps);
            return { allowed: false, retryAfterSec: Math.ceil((timestamps[0] + 60_000 - now) / 1000) };
        }
        timestamps.push(now);
        rateWindowMap.set(keyId, timestamps);
        return { allowed: true };
    }

    function verifyClientApiKey(rawKey) {
        if (!rawKey) {
            return {
                valid: false,
                status: 401,
                code: 'MISSING_API_KEY',
                error: 'API key is required. Pass it via X-API-Key header, Authorization Bearer, or api_key parameter.',
            };
        }

        if (config.masterApiKey && safeCompare(rawKey, config.masterApiKey)) {
            return {
                valid: true,
                keyRecord: {
                    id: 'env_master_key',
                    name: 'Master Env Key',
                    site: 'Environment',
                    isMaster: true,
                    allowedProvider: '',
                },
            };
        }

        if (Array.isArray(config.clientApiKeys) && config.clientApiKeys.some((k) => safeCompare(rawKey, k))) {
            return {
                valid: true,
                keyRecord: {
                    id: 'env_client_key',
                    name: 'Env Client Key',
                    site: 'Environment',
                    isMaster: true,
                    allowedProvider: '',
                },
            };
        }

        const keys = storage.getKeys();
        const matched = keys.find((item) => safeCompare(rawKey, item.key));
        if (!matched) {
            return {
                valid: false,
                status: 401,
                code: 'INVALID_API_KEY',
                error: 'Invalid API key.',
            };
        }

        if (!matched.enabled) {
            return {
                valid: false,
                status: 403,
                code: 'API_KEY_DISABLED',
                error: 'This API key is currently paused or revoked.',
            };
        }

        if (matched.expiresAt) {
            const expTime = new Date(matched.expiresAt).getTime();
            if (Number.isFinite(expTime) && Date.now() > expTime) {
                return {
                    valid: false,
                    status: 403,
                    code: 'API_KEY_EXPIRED',
                    error: `API key expired at ${matched.expiresAt}.`,
                    expiredAt: matched.expiresAt,
                };
            }
        }

        if (matched.maxQuota && matched.maxQuota > 0 && (matched.usedCount || 0) >= matched.maxQuota) {
            return {
                valid: false,
                status: 429,
                code: 'QUOTA_EXCEEDED',
                error: `API key quota exceeded (${matched.usedCount}/${matched.maxQuota} SMS used).`,
            };
        }

        const rateResult = checkRateLimit(matched.id, matched.rateLimitPerMin);
        if (!rateResult.allowed) {
            return {
                valid: false,
                status: 429,
                code: 'RATE_LIMIT_EXCEEDED',
                error: `Rate limit exceeded (${matched.rateLimitPerMin}/min). Retry in ${rateResult.retryAfterSec}s.`,
            };
        }

        return { valid: true, keyRecord: matched };
    }

    function generateApiKey() {
        return `csms_${crypto.randomBytes(20).toString('hex')}`;
    }

    return {
        isAdminConfigured,
        verifyAdminPassword,
        createSessionToken,
        isAdminAuthenticated,
        extractClientApiKey,
        verifyClientApiKey,
        generateApiKey,
    };
}
