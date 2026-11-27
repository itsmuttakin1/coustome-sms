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
        enabled: parseBoolean(raw.enabled, true),
        source,
        order,
    };
}

/**
 * Parse multiple upstream SMS APIs from environment variables.
 * Supports indexed variables (SMS_API_1_URL, SMS_API_2_URL, ...) and JSON UPSTREAM_APIS.
 */
export function parseUpstreamApisFromEnv(env = process.env) {
    const providers = [];
    const seenIds = new Set();

    // 1. Parse indexed SMS_API_<N>_* variables
    const indices = new Set();
    for (const envKey of Object.keys(env)) {
        const match = envKey.match(/^SMS_API_(\d+)_URL$/);
        if (match && env[envKey]?.trim()) {
            indices.add(Number(match[1]));
        }
    }

    const sortedIndices = [...indices].sort((a, b) => a - b);
    for (const idx of sortedIndices) {
        const prefix = `SMS_API_${idx}_`;
        const url = (env[`${prefix}URL`] || '').trim();
        if (!url) continue;
        const id = (env[`${prefix}ID`] || `env_api_${idx}`).trim();
        if (seenIds.has(id)) continue;
        seenIds.add(id);

        providers.push(
            normalizeProvider(
                {
                    id,
                    name: env[`${prefix}NAME`] || `SMS API ${idx}`,
                    url,
                    key: env[`${prefix}KEY`] || '',
                    method: env[`${prefix}METHOD`] || 'GET_QUERY',
                    authMode: env[`${prefix}AUTH`] || 'BOTH_HEADERS',
                    keyParam: env[`${prefix}KEY_PARAM`] || 'api_key',
                    phoneParam: env[`${prefix}PHONE_PARAM`] || 'num',
                    msgParam: env[`${prefix}MSG_PARAM`] || 'msg',
                    extraParams: env[`${prefix}EXTRA_PARAMS`] || '',
                    successMatch: env[`${prefix}SUCCESS_MATCH`] || '',
                    healthUrl: env[`${prefix}HEALTH_URL`] || '',
                    enabled: env[`${prefix}ENABLED`],
                },
                id,
                providers.length,
                'env'
            )
        );
    }

    // 2. Parse optional UPSTREAM_APIS JSON array
    if (env.UPSTREAM_APIS && env.UPSTREAM_APIS.trim()) {
        try {
            const list = JSON.parse(env.UPSTREAM_APIS);
            if (Array.isArray(list)) {
                for (let i = 0; i < list.length; i++) {
                    const item = list[i];
                    if (!item || !item.url) continue;
                    const id = String(item.id || `json_api_${i + 1}`).trim();
                    if (seenIds.has(id)) continue;
                    seenIds.add(id);
                    providers.push(normalizeProvider(item, id, providers.length, 'env'));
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
    const dataDir =
        String(env.DATA_DIR || '').trim() ||
        String(env.RAILWAY_VOLUME_MOUNT_PATH || '').trim() ||
        path.resolve(process.cwd(), 'data');

    const routingMode = String(env.ROUTING_MODE || 'failover').trim().toLowerCase() === 'round_robin'
        ? 'round_robin'
        : 'failover';

    const deadFailureThreshold = Math.max(1, Number(env.DEAD_FAILURE_THRESHOLD) || 1);
    const apiCooldownSeconds = Math.max(5, Number(env.API_COOLDOWN_SECONDS) || 60);
    const requestTimeoutMs = Math.max(2000, Number(env.REQUEST_TIMEOUT_MS) || 15000);
    const upstreamApis = parseUpstreamApisFromEnv(env);

    return {
        port,
        adminPassword,
        adminSessionSecret,
        masterApiKey,
        dataDir,
        routingMode,
        deadFailureThreshold,
        apiCooldownSeconds,
        requestTimeoutMs,
        upstreamApis,
    };
}
