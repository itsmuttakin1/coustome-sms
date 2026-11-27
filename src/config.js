import fs from 'node:fs';
import path from 'node:path';

/**
 * Load variables from a local .env file if present.
 * Existing process.env values (such as Railway Variables) always win.
 */
export function loadEnvFile(envPath = path.resolve(process.cwd(), '.env')) {
    if (!fs.existsSync(envPath)) return;
    const content = fs.readFileSync(envPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eqIdx = line.indexOf('=');
        if (eqIdx === -1) continue;
        const key = line.slice(0, eqIdx).trim();
        let val = line.slice(eqIdx + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
        }
        if (!(key in process.env)) {
            process.env[key] = val;
        }
    }
}

function parseBoolean(val, fallback = true) {
    if (val === undefined || val === null || val === '') return fallback;
    const normalized = String(val).trim().toLowerCase();
    if (['false', '0', 'no', 'off'].includes(normalized)) return false;
    if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
    return fallback;
}

function parseExtraParams(raw) {
    if (!raw) return {};
    if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
    const text = String(raw).trim();
    if (!text) return {};
    try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed;
        }
    } catch {
        // Fallback: parse key=val&key2=val2
        const params = new URLSearchParams(text);
        const obj = {};
        for (const [k, v] of params.entries()) {
            obj[k] = v;
        }
        return obj;
    }
    return {};
}

function parseOptionalNumber(val) {
    if (val === undefined || val === null || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
}

export function normalizeProvider(raw, fallbackId, order = 0, source = 'env') {
    const method = String(raw.method || 'GET_QUERY').trim().toUpperCase();
    const authMode = String(raw.authMode || raw.auth || 'BOTH_HEADERS').trim().toUpperCase();
    return {
        id: String(raw.id || fallbackId).trim(),
        name: String(raw.name || `Provider ${order + 1}`).trim(),
        url: String(raw.url || '').trim(),
        key: String(raw.key || '').trim(),
        method: ['GET_QUERY', 'POST_JSON', 'POST_FORM'].includes(method) ? method : 'GET_QUERY',
        authMode: ['BOTH_HEADERS', 'BEARER', 'X_API_KEY', 'QUERY_AND_HEADERS', 'QUERY_ONLY', 'NONE'].includes(authMode)
            ? authMode
            : 'BOTH_HEADERS',
        keyParam: String(raw.keyParam || 'api_key').trim() || 'api_key',
        phoneParam: String(raw.phoneParam || 'num').trim() || 'num',
        msgParam: String(raw.msgParam || 'msg').trim() || 'msg',
        extraParams: parseExtraParams(raw.extraParams),
        successMatch: String(raw.successMatch || '').trim(),
        healthUrl: String(raw.healthUrl || '').trim(),
        balanceUrl: String(raw.balanceUrl || '').trim(),
        initialBalance: parseOptionalNumber(raw.balance ?? raw.initialBalance),
        costPerSms: parseOptionalNumber(raw.costPerSms ?? raw.cost ?? raw.price),
        currency: String(raw.currency || '৳').trim() || '৳',
        enabled: parseBoolean(raw.enabled, true),
        source,
        order,
    };
}

const DEFAULT_HEXA_URL = 'https://hexaapi.com/api/v1/proxy/smshaf';

/**
 * Parse multiple upstream SMS APIs from environment variables.
 * Supports:
 * 1) Short form: API_1=<key>, API_2=<key>, API_3=<key> (uses DEFAULT_SMS_API_URL / HexaAPI URL)
 * 2) Indexed form: SMS_API_1_URL / SMS_API_1_KEY, SMS_API_2_URL / SMS_API_2_KEY, ...
 * 3) Comma-separated keys: API_KEYS=key1,key2,key3
 * 4) JSON array: UPSTREAM_APIS=[...]
 */
export function parseUpstreamApisFromEnv(env = process.env) {
    const providers = [];
    const seenIds = new Set();
    const defaultApiUrl = String(env.DEFAULT_SMS_API_URL || env.SMS_API_URL || DEFAULT_HEXA_URL).trim();

    // 1. Parse short form API_<N> / API_<N>_KEY / API_<N>_URL and SMS_API_<N>_*
    const indices = new Set();
    for (const envKey of Object.keys(env)) {
        const shortMatch = envKey.match(/^API_(\d+)(?:_(?:KEY|URL))?$/);
        if (shortMatch && env[envKey]?.trim()) {
            indices.add(Number(shortMatch[1]));
        }
        const fullMatch = envKey.match(/^SMS_API_(\d+)_(?:URL|KEY)$/);
        if (fullMatch && env[envKey]?.trim()) {
            indices.add(Number(fullMatch[1]));
        }
    }

    const sortedIndices = [...indices].sort((a, b) => a - b);
    for (const idx of sortedIndices) {
        const smsPrefix = `SMS_API_${idx}_`;
        const shortPrefix = `API_${idx}_`;
        const shortRaw = String(env[`API_${idx}`] || '').trim();
        const shortLooksLikeUrl = /^https?:\/\//i.test(shortRaw);

        const explicitUrl = String(
            env[`${smsPrefix}URL`] ||
            env[`${shortPrefix}URL`] ||
            (shortLooksLikeUrl ? shortRaw : '') ||
            ''
        ).trim();

        const key = String(
            env[`${smsPrefix}KEY`] ||
            env[`${shortPrefix}KEY`] ||
            (!shortLooksLikeUrl ? shortRaw : '') ||
            ''
        ).trim();

        const url = explicitUrl || (key ? defaultApiUrl : '');
        if (!url) continue;

        const id = String(env[`${smsPrefix}ID`] || env[`${shortPrefix}ID`] || `api_${idx}`).trim();
        if (seenIds.has(id)) continue;
        seenIds.add(id);

        providers.push(
            normalizeProvider(
                {
                    id,
                    name: env[`${smsPrefix}NAME`] || env[`${shortPrefix}NAME`] || `API ${idx}`,
                    url,
                    key,
                    method: env[`${smsPrefix}METHOD`] || env[`${shortPrefix}METHOD`] || 'GET_QUERY',
                    authMode: env[`${smsPrefix}AUTH`] || env[`${shortPrefix}AUTH`] || 'BOTH_HEADERS',
                    keyParam: env[`${smsPrefix}KEY_PARAM`] || env[`${shortPrefix}KEY_PARAM`] || 'api_key',
                    phoneParam: env[`${smsPrefix}PHONE_PARAM`] || env[`${shortPrefix}PHONE_PARAM`] || 'num',
                    msgParam: env[`${smsPrefix}MSG_PARAM`] || env[`${shortPrefix}MSG_PARAM`] || 'msg',
                    extraParams: env[`${smsPrefix}EXTRA_PARAMS`] || env[`${shortPrefix}EXTRA_PARAMS`] || '',
                    successMatch: env[`${smsPrefix}SUCCESS_MATCH`] || env[`${shortPrefix}SUCCESS_MATCH`] || '',
                    healthUrl: env[`${smsPrefix}HEALTH_URL`] || env[`${shortPrefix}HEALTH_URL`] || '',
                    balanceUrl: env[`${smsPrefix}BALANCE_URL`] || env[`${shortPrefix}BALANCE_URL`] || '',
                    balance: env[`${smsPrefix}BALANCE`] ?? env[`${shortPrefix}BALANCE`],
                    costPerSms: env[`${smsPrefix}COST`] ?? env[`${shortPrefix}COST`] ?? env[`${smsPrefix}PRICE`] ?? env[`${shortPrefix}PRICE`],
                    currency: env[`${smsPrefix}CURRENCY`] || env[`${shortPrefix}CURRENCY`] || '৳',
                    enabled: env[`${smsPrefix}ENABLED`] ?? env[`${shortPrefix}ENABLED`],
                },
                id,
                providers.length,
                'env'
            )
        );
    }

    // 2. Parse optional comma-separated API_KEYS=key1,key2,key3
    if (env.API_KEYS && env.API_KEYS.trim()) {
        const keyList = env.API_KEYS.split(',').map((k) => k.trim()).filter(Boolean);
        keyList.forEach((keyVal, i) => {
            const id = `api_list_${i + 1}`;
            if (seenIds.has(id)) return;
            seenIds.add(id);
            providers.push(
                normalizeProvider(
                    {
                        id,
                        name: `API ${providers.length + 1}`,
                        url: defaultApiUrl,
                        key: keyVal,
                        method: 'GET_QUERY',
                        authMode: 'BOTH_HEADERS',
                        phoneParam: 'num',
                        msgParam: 'msg',
                    },
                    id,
                    providers.length,
                    'env'
                )
            );
        });
    }

    // 3. Parse optional UPSTREAM_APIS JSON array
    if (env.UPSTREAM_APIS && env.UPSTREAM_APIS.trim()) {
        try {
            const list = JSON.parse(env.UPSTREAM_APIS);
            if (Array.isArray(list)) {
                for (let i = 0; i < list.length; i++) {
                    const item = list[i];
                    if (!item || (!item.url && !item.key)) continue;
                    const id = String(item.id || `json_api_${i + 1}`).trim();
                    if (seenIds.has(id)) continue;
                    seenIds.add(id);
                    providers.push(
                        normalizeProvider(
                            { ...item, url: item.url || defaultApiUrl },
                            id,
                            providers.length,
                            'env'
                        )
                    );
                }
            }
        } catch (err) {
            console.error('[Config] Failed to parse UPSTREAM_APIS JSON:', err.message);
        }
    }

    return providers;
}

export function getConfig(env = process.env) {
    const port = Number(env.PORT) || 3000;
    const adminPassword = String(env.ADMIN_PASSWORD || '');
    const adminSessionSecret = String(env.ADMIN_SESSION_SECRET || '').trim();
    const masterApiKey = String(env.MASTER_API_KEY || '').trim();
    const clientApiKeys = String(env.CLIENT_API_KEYS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    const dataDir =
        String(env.DATA_DIR || '').trim() ||
        String(env.RAILWAY_VOLUME_MOUNT_PATH || '').trim() ||
        path.resolve(process.cwd(), 'data');

    const rawMode = String(env.ROUTING_MODE || 'random').trim().toLowerCase();
    const routingMode = ['random', 'round_robin', 'failover'].includes(rawMode) ? rawMode : 'random';

    const deadFailureThreshold = Math.max(1, Number(env.DEAD_FAILURE_THRESHOLD) || 1);
    const apiCooldownSeconds = Math.max(5, Number(env.API_COOLDOWN_SECONDS) || 60);
    const requestTimeoutMs = Math.max(2000, Number(env.REQUEST_TIMEOUT_MS) || 15000);
    const upstreamApis = parseUpstreamApisFromEnv(env);

    return {
        port,
        adminPassword,
        adminSessionSecret,
        masterApiKey,
        clientApiKeys,
        dataDir,
        routingMode,
        deadFailureThreshold,
        apiCooldownSeconds,
        requestTimeoutMs,
        upstreamApis,
    };
}
