import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { normalizeProvider } from './config.js';
import { maskSecret } from './auth.js';

function toFiniteNumber(val) {
    if (val === undefined || val === null || val === '') return null;
    const cleaned = typeof val === 'string' ? val.replace(/[^\d.-]/g, '') : val;
    if (cleaned === '') return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
}

function extractBalanceInfo(parsedBody, headers = null) {
    let balance = null;
    let callsRemaining = null;
    let currency = null;

    const containers = [];
    if (parsedBody && typeof parsedBody === 'object') {
        containers.push(parsedBody);
        for (const sub of ['data', 'wallet', 'account', 'meta', 'user']) {
            if (parsedBody[sub] && typeof parsedBody[sub] === 'object') {
                containers.push(parsedBody[sub]);
            }
        }
    }

    const balanceKeys = ['balance', 'wallet_balance', 'remaining_balance', 'account_balance', 'credits', 'credit'];
    const callsKeys = ['calls_remaining', 'remaining_calls', 'sms_remaining', 'remaining_sms', 'remaining'];

    for (const obj of containers) {
        if (balance === null) {
            for (const k of balanceKeys) {
                const n = toFiniteNumber(obj[k]);
                if (n !== null) {
                    balance = n;
                    break;
                }
            }
        }
        if (callsRemaining === null) {
            for (const k of callsKeys) {
                const n = toFiniteNumber(obj[k]);
                if (n !== null) {
                    callsRemaining = Math.max(0, Math.floor(n));
                    break;
                }
            }
        }
        if (!currency && typeof obj.currency === 'string' && obj.currency.trim()) {
            currency = obj.currency.trim();
        }
    }

    if (headers && typeof headers.get === 'function') {
        if (balance === null) {
            for (const hk of ['x-balance', 'x-wallet-balance', 'x-credits']) {
                const n = toFiniteNumber(headers.get(hk));
                if (n !== null) {
                    balance = n;
                    break;
                }
            }
        }
        if (callsRemaining === null) {
            for (const hk of ['x-calls-remaining', 'x-remaining-calls', 'x-ratelimit-remaining']) {
                const n = toFiniteNumber(headers.get(hk));
                if (n !== null) {
                    callsRemaining = Math.max(0, Math.floor(n));
                    break;
                }
            }
        }
    }

    return { balance, callsRemaining, currency };
}

function isOutOfBalanceError(statusCode, parsedBody, rawText, reason = '') {
    if (statusCode === 402) return true;
    const text = [
        reason,
        typeof parsedBody === 'object' ? JSON.stringify(parsedBody) : String(rawText || ''),
    ]
        .filter(Boolean)
        .join(' ');
    return /insufficient|no\s+balance|low\s+balance|out\s+of\s+balance|balance\s*(?:is\s*)?(?:zero|0|empty|low|exhausted)|calls?\s*remaining\s*[:=]?\s*0\b|credit\s*(?:limit|exhausted|zero|insufficient)|wallet\s*(?:empty|insufficient|zero)|recharge/i.test(
        text
    );
}

/**
 * Evaluate whether an upstream response indicates SMS delivery success or failure.
 */
function evaluateUpstreamResponse(httpOk, statusCode, parsedBody, rawText, successMatch = '') {
    if (!httpOk) {
        const msg =
            (parsedBody && typeof parsedBody === 'object' && (parsedBody.error || parsedBody.message || parsedBody.msg)) ||
            `HTTP ${statusCode}`;
        return { success: false, reason: String(msg) };
    }

    if (successMatch) {
        const haystack = typeof parsedBody === 'object' ? JSON.stringify(parsedBody) : String(rawText || '');
        if (!haystack.includes(successMatch)) {
            return { success: false, reason: `Response missing expected match "${successMatch}"` };
        }
        return { success: true, reason: null };
    }

    if (parsedBody && typeof parsedBody === 'object') {
        if (parsedBody.sms_sent === false || parsedBody.success === false || parsedBody.ok === false) {
            const msg = parsedBody.error || parsedBody.message || parsedBody.reason || 'Provider returned false status';
            return { success: false, reason: String(msg) };
        }
        const statusStr = String(parsedBody.status || '').toLowerCase();
        if (['error', 'failed', 'fail', 'dead', 'rejected'].includes(statusStr)) {
            const msg = parsedBody.error || parsedBody.message || `Provider status: ${parsedBody.status}`;
            return { success: false, reason: String(msg) };
        }
        if (parsedBody.error && !parsedBody.sms_sent && parsedBody.success !== true) {
            return { success: false, reason: String(parsedBody.error) };
        }
    }

    return { success: true, reason: null };
}

function buildUpstreamRequest(provider, num, msg) {
    const headers = {
        Accept: 'application/json, text/plain, */*',
    };

    if (provider.key && provider.authMode !== 'NONE' && provider.authMode !== 'QUERY_ONLY') {
        if (provider.authMode === 'BEARER') {
            headers['Authorization'] = `Bearer ${provider.key}`;
        } else if (provider.authMode === 'X_API_KEY') {
            headers['X-API-Key'] = provider.key;
        } else {
            headers['Authorization'] = `Bearer ${provider.key}`;
            headers['X-API-Key'] = provider.key;
        }
    }

    const extra = provider.extraParams || {};
    let targetUrl = provider.url;
    const fetchOptions = { method: 'GET', headers };

    if (provider.method === 'GET_QUERY') {
        const urlObj = new URL(provider.url);
        for (const [k, v] of Object.entries(extra)) {
            urlObj.searchParams.set(k, String(v));
        }
        urlObj.searchParams.set(provider.phoneParam, num);
        urlObj.searchParams.set(provider.msgParam, msg);
        if (provider.key && (provider.authMode === 'QUERY_AND_HEADERS' || provider.authMode === 'QUERY_ONLY')) {
            urlObj.searchParams.set(provider.keyParam || 'api_key', provider.key);
        }
        targetUrl = urlObj.toString();
    } else if (provider.method === 'POST_FORM') {
        headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=utf-8';
        const form = new URLSearchParams();
        for (const [k, v] of Object.entries(extra)) {
            form.append(k, String(v));
        }
        form.append(provider.phoneParam, num);
        form.append(provider.msgParam, msg);
        if (provider.key && (provider.authMode === 'QUERY_AND_HEADERS' || provider.authMode === 'QUERY_ONLY')) {
            form.append(provider.keyParam || 'api_key', provider.key);
        }
        fetchOptions.method = 'POST';
        fetchOptions.body = form.toString();
    } else {
        headers['Content-Type'] = 'application/json; charset=utf-8';
        const payload = {
            ...extra,
            [provider.phoneParam]: num,
            [provider.msgParam]: msg,
        };
        if (provider.key && (provider.authMode === 'QUERY_AND_HEADERS' || provider.authMode === 'QUERY_ONLY')) {
            payload[provider.keyParam || 'api_key'] = provider.key;
        }
        fetchOptions.method = 'POST';
        fetchOptions.body = JSON.stringify(payload);
    }

    return { targetUrl, fetchOptions };
}

function shuffleArray(items) {
    const arr = [...items];
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

export function createGateway({ config, storage }) {
    const events = new EventEmitter();
    events.setMaxListeners(100);
    let rrPointer = 0;
    let lastUsedProviderId = null;

    function getAllRawProviders() {
        const envList = config.upstreamApis || [];
        const customList = (storage.getCustomProviders() || []).map((p, idx) =>
            normalizeProvider(p, p.id || `custom_api_${idx + 1}`, envList.length + idx, 'admin')
        );
        return [...envList, ...customList];
    }

    function isProviderEnabled(provider) {
        const stats = storage.getProviderStats(provider.id);
        if (typeof stats.enabledOverride === 'boolean') {
            return stats.enabledOverride;
        }
        return provider.enabled !== false;
    }

    function syncEnvBalanceDefaults(provider, stats) {
        if (stats.balanceConfiguredOverride) return;
        if (stats.balance === null && provider.initialBalance !== null) {
            stats.balance = provider.initialBalance;
            stats.balanceSource = 'tracked';
        }
        if (stats.costPerSms === null && provider.costPerSms !== null) {
            stats.costPerSms = provider.costPerSms;
        }
        if (!stats.currency && provider.currency) {
            stats.currency = provider.currency;
        }
        if (!stats.balanceUrl && provider.balanceUrl) {
            stats.balanceUrl = provider.balanceUrl;
        }
    }

    function computeBalanceSnapshot(provider, stats) {
        syncEnvBalanceDefaults(provider, stats);
        const balance = stats.balance !== undefined && stats.balance !== null ? Number(stats.balance) : null;
        const costPerSms = stats.costPerSms !== undefined && stats.costPerSms !== null ? Number(stats.costPerSms) : null;
        const currency = stats.currency || provider.currency || '৳';
        let callsRemaining =
            stats.callsRemaining !== undefined && stats.callsRemaining !== null ? Number(stats.callsRemaining) : null;

        if (callsRemaining === null && balance !== null && costPerSms && costPerSms > 0) {
            callsRemaining = Math.max(0, Math.floor(balance / costPerSms));
        }

        const outOfBalance =
            stats.deadReasonType === 'out_of_balance' ||
            (balance !== null && costPerSms && costPerSms > 0 && balance < costPerSms) ||
            (balance !== null && balance <= 0) ||
            callsRemaining === 0;

        const lowBalance =
            !outOfBalance &&
            ((callsRemaining !== null && callsRemaining <= 5) ||
                (balance !== null && costPerSms && costPerSms > 0 && balance <= costPerSms * 5));

        return {
            balance,
            costPerSms,
            currency,
            callsRemaining,
            lowBalance,
            outOfBalance,
            balanceSource: stats.balanceSource || null,
            balanceUrl: stats.balanceUrl || provider.balanceUrl || '',
            lastBalanceUpdatedAt: stats.lastBalanceUpdatedAt || null,
        };
    }

    function getProvidersView() {
        return getAllRawProviders().map((provider) => {
            const stats = storage.getProviderStats(provider.id);
            const balInfo = computeBalanceSnapshot(provider, stats);
            const total = stats.successCount + stats.failedCount;
            const successRate = total > 0 ? Number(((stats.successCount / total) * 100).toFixed(1)) : 100;
            const avgLatencyMs = total > 0 ? Math.round(stats.totalLatencyMs / total) : null;
            const enabled = isProviderEnabled(provider);
            const now = Date.now();
            const cooldownRemainingSec =
                stats.status === 'dead' && stats.cooldownUntil && stats.cooldownUntil > now
                    ? Math.ceil((stats.cooldownUntil - now) / 1000)
                    : 0;

            return {
                id: provider.id,
                name: provider.name,
                url: provider.url,
                maskedKey: maskSecret(provider.key),
                hasKey: Boolean(provider.key),
                method: provider.method,
                authMode: provider.authMode,
                phoneParam: provider.phoneParam,
                msgParam: provider.msgParam,
                source: provider.source,
                enabled,
                status: !enabled ? 'disabled' : stats.status || 'healthy',
                deadReasonType: stats.deadReasonType || null,
                successCount: stats.successCount,
                failedCount: stats.failedCount,
                totalCalls: total,
                successRate,
                consecutiveFailures: stats.consecutiveFailures,
                lastError: stats.lastError,
                lastStatusCode: stats.lastStatusCode,
                lastLatencyMs: stats.lastLatencyMs,
                avgLatencyMs,
                lastSuccessAt: stats.lastSuccessAt,
                lastFailureAt: stats.lastFailureAt,
                lastCheckedAt: stats.lastCheckedAt,
                deadSince: stats.deadSince,
                cooldownRemainingSec,
                ...balInfo,
            };
        });
    }

    function emitUpdate(type = 'dashboard_update', extra = {}) {
        events.emit('update', { type, timestamp: new Date().toISOString(), ...extra });
    }

    function recordProviderSuccess(provider, latencyMs, statusCode, upstreamBalanceInfo = null) {
        const stats = storage.getProviderStats(provider.id);
        syncEnvBalanceDefaults(provider, stats);
        const nowIso = new Date().toISOString();

        stats.successCount += 1;
        stats.consecutiveFailures = 0;
        stats.status = 'healthy';
        stats.deadReasonType = null;
        stats.lastError = null;
        stats.lastStatusCode = statusCode;
        stats.lastLatencyMs = latencyMs;
        stats.totalLatencyMs += latencyMs;
        stats.lastSuccessAt = nowIso;
        stats.lastCheckedAt = nowIso;
        stats.deadSince = null;
        stats.cooldownUntil = null;

        if (upstreamBalanceInfo && (upstreamBalanceInfo.balance !== null || upstreamBalanceInfo.callsRemaining !== null)) {
            if (upstreamBalanceInfo.balance !== null) stats.balance = upstreamBalanceInfo.balance;
            if (upstreamBalanceInfo.callsRemaining !== null) stats.callsRemaining = upstreamBalanceInfo.callsRemaining;
            if (upstreamBalanceInfo.currency) stats.currency = upstreamBalanceInfo.currency;
            stats.balanceSource = 'upstream';
            stats.lastBalanceUpdatedAt = nowIso;
        } else if (stats.balance !== null && stats.costPerSms && stats.costPerSms > 0) {
            stats.balance = Number(Math.max(0, stats.balance - stats.costPerSms).toFixed(4));
            stats.callsRemaining = Math.max(0, Math.floor(stats.balance / stats.costPerSms));
            stats.balanceSource = 'tracked';
            stats.lastBalanceUpdatedAt = nowIso;
        }

        // If tracked or upstream balance hit 0 / below 1 SMS cost, mark dead immediately for next request
        const exhausted =
            (stats.callsRemaining !== null && stats.callsRemaining <= 0) ||
            (stats.balance !== null && stats.costPerSms && stats.costPerSms > 0 && stats.balance < stats.costPerSms) ||
            (stats.balance !== null && stats.balance <= 0);

        if (exhausted) {
            stats.status = 'dead';
            stats.deadReasonType = 'out_of_balance';
            stats.deadSince = nowIso;
            stats.lastError = 'Balance exhausted (0 SMS remaining)';
            stats.cooldownUntil = Date.now() + Math.max(config.apiCooldownSeconds, 300) * 1000;
        }

        storage.saveState();
    }

    function recordProviderFailure(provider, latencyMs, statusCode, errorMessage, outOfBalance = false) {
        const stats = storage.getProviderStats(provider.id);
        syncEnvBalanceDefaults(provider, stats);
        const nowIso = new Date().toISOString();
        stats.failedCount += 1;
        stats.consecutiveFailures += 1;
        stats.lastError = errorMessage || 'Unknown error';
        stats.lastStatusCode = statusCode ?? null;
        stats.lastLatencyMs = latencyMs;
        stats.totalLatencyMs += latencyMs;
        stats.lastFailureAt = nowIso;
        stats.lastCheckedAt = nowIso;

        if (outOfBalance) {
            stats.deadReasonType = 'out_of_balance';
            stats.balance = 0;
            stats.callsRemaining = 0;
            stats.lastBalanceUpdatedAt = nowIso;
            if (stats.status !== 'dead') {
                stats.deadSince = nowIso;
            }
            stats.status = 'dead';
            stats.cooldownUntil = Date.now() + Math.max(config.apiCooldownSeconds, 300) * 1000;
            storage.saveState();
            return true;
        }

        const becameDead = stats.consecutiveFailures >= config.deadFailureThreshold;
        if (becameDead) {
            if (stats.status !== 'dead') {
                stats.deadSince = nowIso;
            }
            stats.status = 'dead';
            stats.deadReasonType = statusCode === 401 || statusCode === 403 ? 'auth_error' : 'upstream_error';
            stats.cooldownUntil = Date.now() + config.apiCooldownSeconds * 1000;
        }
        storage.saveState();
        return becameDead;
    }

    async function callSingleProvider(provider, num, msg) {
        const start = performance.now();
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), config.requestTimeoutMs);

        try {
            const { targetUrl, fetchOptions } = buildUpstreamRequest(provider, num, msg);
            fetchOptions.signal = controller.signal;

            const response = await fetch(targetUrl, fetchOptions);
            const latencyMs = Math.round(performance.now() - start);
            const rawText = await response.text();

            let parsedBody = rawText;
            try {
                parsedBody = JSON.parse(rawText);
            } catch {
                // Non-JSON response
            }

            const upstreamBalance = extractBalanceInfo(parsedBody, response.headers);

            const evaluation = evaluateUpstreamResponse(
                response.ok,
                response.status,
                parsedBody,
                rawText,
                provider.successMatch
            );

            if (evaluation.success) {
                recordProviderSuccess(provider, latencyMs, response.status, upstreamBalance);
                return {
                    ok: true,
                    providerId: provider.id,
                    providerName: provider.name,
                    statusCode: response.status,
                    latencyMs,
                    data: parsedBody,
                };
            }

            const outOfBalance = isOutOfBalanceError(response.status, parsedBody, rawText, evaluation.reason);
            recordProviderFailure(provider, latencyMs, response.status, evaluation.reason, outOfBalance);
            return {
                ok: false,
                providerId: provider.id,
                providerName: provider.name,
                statusCode: response.status,
                latencyMs,
                error: evaluation.reason,
                outOfBalance,
                data: parsedBody,
            };
        } catch (err) {
            const latencyMs = Math.round(performance.now() - start);
            const message = err.name === 'AbortError'
                ? `Request timeout after ${config.requestTimeoutMs}ms`
                : err.message || 'Network failure';
            recordProviderFailure(provider, latencyMs, 0, message, false);
            return {
                ok: false,
                providerId: provider.id,
                providerName: provider.name,
                statusCode: 0,
                latencyMs,
                error: message,
                data: null,
            };
        } finally {
            clearTimeout(timeout);
        }
    }

    function selectCandidateProviders(preferredProviderId = '') {
        const all = getAllRawProviders().filter(isProviderEnabled);
        if (all.length === 0) return [];

        if (preferredProviderId) {
            const needle = preferredProviderId.trim().toLowerCase();
            const match = all.find(
                (p) => p.id.toLowerCase() === needle || p.name.toLowerCase() === needle
            );
            if (match) return [match];
        }

        const routingMode = storage.getRoutingMode();
        const now = Date.now();
        const ready = [];
        const cooling = [];
        for (const p of all) {
            const stats = storage.getProviderStats(p.id);
            if (stats.status === 'dead' && stats.deadReasonType === 'out_of_balance' && stats.cooldownUntil && stats.cooldownUntil > now) {
                continue;
            }
            if (stats.status === 'dead' && stats.cooldownUntil && stats.cooldownUntil > now) {
                cooling.push({ p, cooldownUntil: stats.cooldownUntil });
            } else {
                ready.push(p);
            }
        }

        let orderedReady = ready;
        if (routingMode === 'round_robin' && ready.length > 1) {
            const startIdx = rrPointer % ready.length;
            rrPointer = (rrPointer + 1) % ready.length;
            orderedReady = [...ready.slice(startIdx), ...ready.slice(0, startIdx)];
        } else if (routingMode === 'random' && ready.length > 1) {
            // Non-repeating random: always pick a different API from the previous request first
            const others = ready.filter((p) => p.id !== lastUsedProviderId);
            const lastUsed = ready.filter((p) => p.id === lastUsedProviderId);
            orderedReady = [...shuffleArray(others), ...lastUsed];
        } else if (routingMode === 'random' && ready.length === 1) {
            orderedReady = ready;
        }

        // Try ready APIs first; if every API is cooling down, still attempt the earliest-cooled ones as last-resort probe
        cooling.sort((a, b) => a.cooldownUntil - b.cooldownUntil);
        return [...orderedReady, ...cooling.map((item) => item.p)];
    }

    async function sendSms({ num, msg, preferredProvider = '', keyRecord, telegramUser = null }) {
        const effectivePreferred = preferredProvider || (keyRecord?.allowedProvider || '');
        const candidates = selectCandidateProviders(effectivePreferred);

        if (candidates.length === 0) {
            return {
                ok: false,
                status: 503,
                error: 'No active upstream SMS APIs configured. Add SMS_API_1_URL in Railway environment variables or Admin Panel.',
                attempts: [],
            };
        }

        const attempts = [];
        let finalSuccess = null;

        for (const provider of candidates) {
            const result = await callSingleProvider(provider, num, msg);
            attempts.push({
                providerId: result.providerId,
                providerName: result.providerName,
                ok: result.ok,
                statusCode: result.statusCode,
                latencyMs: result.latencyMs,
                error: result.error || null,
            });

            if (result.ok) {
                finalSuccess = result;
                lastUsedProviderId = result.providerId;
                break;
            }
        }
        if (!finalSuccess && attempts.length > 0) {
            lastUsedProviderId = attempts[0].providerId;
        }

        const summary = storage.getSummary();
        summary.totalRequests += 1;

        const nowIso = new Date().toISOString();
        const logEntry = {
            id: crypto.randomUUID(),
            timestamp: nowIso,
            num,
            msg,
            msgPreview: msg.length > 80 ? `${msg.slice(0, 80)}...` : msg,
            ok: Boolean(finalSuccess),
            providerId: finalSuccess ? finalSuccess.providerId : attempts[attempts.length - 1]?.providerId || null,
            providerName: finalSuccess ? finalSuccess.providerName : attempts[attempts.length - 1]?.providerName || null,
            statusCode: finalSuccess ? finalSuccess.statusCode : attempts[attempts.length - 1]?.statusCode || 0,
            latencyMs: finalSuccess
                ? finalSuccess.latencyMs
                : attempts.reduce((acc, a) => acc + (a.latencyMs || 0), 0),
            clientKeyId: keyRecord?.id || null,
            clientKeyName: keyRecord?.name || 'Unknown',
            clientSite: keyRecord?.site || '',
            telegramId: telegramUser?.id ? String(telegramUser.id) : null,
            telegramName: telegramUser?.name ? String(telegramUser.name) : null,
            telegramUsername: telegramUser?.username ? String(telegramUser.username) : null,
            attempts,
            error: finalSuccess ? null : attempts.map((a) => `${a.providerName}: ${a.error}`).join(' | '),
            responseSnippet: finalSuccess
                ? typeof finalSuccess.data === 'object'
                    ? JSON.stringify(finalSuccess.data).slice(0, 300)
                    : String(finalSuccess.data || '').slice(0, 300)
                : null,
        };

        if (finalSuccess) {
            summary.totalSuccess += 1;
        } else {
            summary.totalFailed += 1;
        }
        summary.lastSms = logEntry;

        if (keyRecord && !keyRecord.isMaster) {
            const keys = storage.getKeys();
            const stored = keys.find((k) => k.id === keyRecord.id);
            if (stored) {
                if (finalSuccess) {
                    stored.usedCount = (stored.usedCount || 0) + 1;
                } else {
                    stored.failedCount = (stored.failedCount || 0) + 1;
                }
                stored.lastUsedAt = nowIso;
                storage.saveKeys();
            }
        }

        storage.addLog(logEntry);
        storage.saveState();
        emitUpdate('sms_event', { log: logEntry });

        if (finalSuccess) {
            return {
                ok: true,
                status: 200,
                sms_sent: true,
                provider: finalSuccess.providerName,
                provider_id: finalSuccess.providerId,
                latency_ms: finalSuccess.latencyMs,
                attempts,
                upstream_response: finalSuccess.data,
            };
        }

        return {
            ok: false,
            status: 502,
            sms_sent: false,
            error: 'All upstream SMS APIs failed.',
            details: logEntry.error,
            attempts,
        };
    }

    async function checkProviderHealth(providerId, testPayload = null) {
        const provider = getAllRawProviders().find((p) => p.id === providerId);
        if (!provider) return null;

        if (testPayload && testPayload.num && testPayload.msg) {
            const result = await callSingleProvider(provider, testPayload.num, testPayload.msg);
            emitUpdate('provider_status', { providerId });
            return result;
        }

        const stats = storage.getProviderStats(provider.id);
        syncEnvBalanceDefaults(provider, stats);
        const effectiveBalanceUrl = stats.balanceUrl || provider.balanceUrl;

        // If provider has a dedicated balance check URL, query it with provider auth
        if (effectiveBalanceUrl) {
            const start = performance.now();
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), Math.min(8000, config.requestTimeoutMs));
            try {
                const headers = { Accept: 'application/json, text/plain, */*' };
                if (provider.key && provider.authMode !== 'NONE' && provider.authMode !== 'QUERY_ONLY') {
                    if (provider.authMode === 'BEARER') headers['Authorization'] = `Bearer ${provider.key}`;
                    else if (provider.authMode === 'X_API_KEY') headers['X-API-Key'] = provider.key;
                    else {
                        headers['Authorization'] = `Bearer ${provider.key}`;
                        headers['X-API-Key'] = provider.key;
                    }
                }
                let targetUrl = effectiveBalanceUrl;
                if (provider.key && (provider.authMode === 'QUERY_AND_HEADERS' || provider.authMode === 'QUERY_ONLY')) {
                    const u = new URL(effectiveBalanceUrl);
                    u.searchParams.set(provider.keyParam || 'api_key', provider.key);
                    targetUrl = u.toString();
                }

                const res = await fetch(targetUrl, { method: 'GET', headers, signal: controller.signal });
                const latencyMs = Math.round(performance.now() - start);
                const rawText = await res.text();
                let parsedBody = rawText;
                try { parsedBody = JSON.parse(rawText); } catch {}

                stats.lastCheckedAt = new Date().toISOString();
                stats.lastLatencyMs = latencyMs;
                stats.lastStatusCode = res.status;

                const info = extractBalanceInfo(parsedBody, res.headers);
                if (info.balance !== null) stats.balance = info.balance;
                if (info.callsRemaining !== null) stats.callsRemaining = info.callsRemaining;
                if (info.currency) stats.currency = info.currency;
                if (info.balance !== null || info.callsRemaining !== null) {
                    stats.balanceSource = 'upstream';
                    stats.lastBalanceUpdatedAt = stats.lastCheckedAt;
                }

                const outOfBal =
                    isOutOfBalanceError(res.status, parsedBody, rawText) ||
                    info.balance === 0 ||
                    info.callsRemaining === 0;

                if (outOfBal) {
                    recordProviderFailure(provider, latencyMs, res.status, 'Balance exhausted (0 remaining)', true);
                } else if (res.ok) {
                    stats.status = 'healthy';
                    stats.deadReasonType = null;
                    stats.consecutiveFailures = 0;
                    stats.lastError = null;
                    stats.deadSince = null;
                    stats.cooldownUntil = null;
                    storage.saveState();
                } else {
                    recordProviderFailure(provider, latencyMs, res.status, `Balance check HTTP ${res.status}`);
                }
                emitUpdate('provider_status', { providerId });
                return {
                    ok: res.ok && !outOfBal,
                    providerId: provider.id,
                    providerName: provider.name,
                    statusCode: res.status,
                    latencyMs,
                    mode: 'balance_url',
                    balance: stats.balance,
                    callsRemaining: stats.callsRemaining,
                    error: outOfBal ? 'Balance exhausted' : res.ok ? null : `HTTP ${res.status}`,
                };
            } catch (err) {
                const latencyMs = Math.round(performance.now() - start);
                const message = err.name === 'AbortError' ? 'Balance check timed out' : err.message;
                recordProviderFailure(provider, latencyMs, 0, message);
                emitUpdate('provider_status', { providerId });
                return {
                    ok: false,
                    providerId: provider.id,
                    providerName: provider.name,
                    statusCode: 0,
                    latencyMs,
                    mode: 'balance_url',
                    error: message,
                };
            } finally {
                clearTimeout(timeout);
            }
        }

        // Safe reachability check without sending an SMS
        const target = provider.healthUrl || provider.url;
        const start = performance.now();
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), Math.min(8000, config.requestTimeoutMs));
        try {
            const probeMethod = provider.healthUrl ? 'GET' : 'HEAD';
            const res = await fetch(target, { method: probeMethod, signal: controller.signal });
            const latencyMs = Math.round(performance.now() - start);
            stats.lastCheckedAt = new Date().toISOString();
            stats.lastLatencyMs = latencyMs;
            stats.lastStatusCode = res.status;

            // Reachable if server responded; preserve out_of_balance dead state until topped up or revived
            const hostAlive = res.status < 500;
            if (hostAlive) {
                if (stats.deadReasonType !== 'out_of_balance') {
                    stats.status = 'healthy';
                    stats.deadReasonType = null;
                    stats.consecutiveFailures = 0;
                    stats.lastError = null;
                    stats.deadSince = null;
                    stats.cooldownUntil = null;
                }
            } else {
                recordProviderFailure(provider, latencyMs, res.status, `Health probe HTTP ${res.status}`);
            }
            storage.saveState();
            emitUpdate('provider_status', { providerId });
            return {
                ok: hostAlive && stats.deadReasonType !== 'out_of_balance',
                providerId: provider.id,
                providerName: provider.name,
                statusCode: res.status,
                latencyMs,
                mode: 'reachability_probe',
                error: stats.deadReasonType === 'out_of_balance'
                    ? 'Balance exhausted'
                    : hostAlive
                    ? null
                    : `HTTP ${res.status}`,
            };
        } catch (err) {
            const latencyMs = Math.round(performance.now() - start);
            const message = err.name === 'AbortError' ? 'Probe timed out' : err.message;
            recordProviderFailure(provider, latencyMs, 0, message);
            emitUpdate('provider_status', { providerId });
            return {
                ok: false,
                providerId: provider.id,
                providerName: provider.name,
                statusCode: 0,
                latencyMs,
                mode: 'reachability_probe',
                error: message,
            };
        } finally {
            clearTimeout(timeout);
        }
    }

    function setProviderBalance(providerId, payload = {}) {
        const provider = getAllRawProviders().find((p) => p.id === providerId);
        if (!provider) return null;
        const stats = storage.getProviderStats(provider.id);
        stats.balanceConfiguredOverride = true;

        if (payload.balance !== undefined) {
            stats.balance = payload.balance === '' || payload.balance === null ? null : Math.max(0, Number(payload.balance));
            if (Number.isNaN(stats.balance)) stats.balance = null;
        }
        if (payload.costPerSms !== undefined) {
            stats.costPerSms =
                payload.costPerSms === '' || payload.costPerSms === null ? null : Math.max(0, Number(payload.costPerSms));
            if (Number.isNaN(stats.costPerSms)) stats.costPerSms = null;
        }
        if (payload.currency !== undefined && String(payload.currency).trim()) {
            stats.currency = String(payload.currency).trim();
        }
        if (payload.balanceUrl !== undefined) {
            stats.balanceUrl = String(payload.balanceUrl || '').trim();
        }

        if (stats.balance !== null && stats.costPerSms && stats.costPerSms > 0) {
            stats.callsRemaining = Math.max(0, Math.floor(stats.balance / stats.costPerSms));
        } else {
            stats.callsRemaining = null;
        }

        stats.balanceSource = 'tracked';
        stats.lastBalanceUpdatedAt = new Date().toISOString();

        const hasFunds =
            stats.balance !== null &&
            (stats.costPerSms && stats.costPerSms > 0 ? stats.balance >= stats.costPerSms : stats.balance > 0);
        const isZero =
            stats.balance !== null &&
            (stats.costPerSms && stats.costPerSms > 0 ? stats.balance < stats.costPerSms : stats.balance <= 0);

        if (hasFunds && stats.deadReasonType === 'out_of_balance') {
            stats.status = 'healthy';
            stats.deadReasonType = null;
            stats.consecutiveFailures = 0;
            stats.lastError = null;
            stats.deadSince = null;
            stats.cooldownUntil = null;
        } else if (isZero) {
            stats.status = 'dead';
            stats.deadReasonType = 'out_of_balance';
            stats.deadSince = stats.deadSince || new Date().toISOString();
            stats.lastError = 'Balance exhausted (0 SMS remaining)';
        }

        storage.saveState();
        emitUpdate('provider_status', { providerId });
        return getProvidersView().find((p) => p.id === providerId);
    }

    function toggleProvider(providerId, action) {
        const provider = getAllRawProviders().find((p) => p.id === providerId);
        if (!provider) return null;
        const stats = storage.getProviderStats(provider.id);

        if (action === 'revive') {
            stats.status = 'healthy';
            stats.deadReasonType = null;
            stats.consecutiveFailures = 0;
            stats.lastError = null;
            stats.deadSince = null;
            stats.cooldownUntil = null;
            stats.enabledOverride = true;
        } else if (action === 'enable') {
            stats.enabledOverride = true;
        } else if (action === 'disable') {
            stats.enabledOverride = false;
        } else {
            stats.enabledOverride = !isProviderEnabled(provider);
        }
        storage.saveState();
        emitUpdate('provider_status', { providerId });
        return getProvidersView().find((p) => p.id === providerId);
    }

    function addCustomProvider(payload) {
        const existing = storage.getCustomProviders();
        const id = `custom_${crypto.randomBytes(4).toString('hex')}`;
        const normalized = normalizeProvider(payload, id, existing.length, 'admin');
        if (!normalized.url) {
            throw new Error('Upstream API URL is required.');
        }
        existing.push({
            id: normalized.id,
            name: normalized.name,
            url: normalized.url,
            key: normalized.key,
            method: normalized.method,
            authMode: normalized.authMode,
            keyParam: normalized.keyParam,
            phoneParam: normalized.phoneParam,
            msgParam: normalized.msgParam,
            extraParams: normalized.extraParams,
            successMatch: normalized.successMatch,
            healthUrl: normalized.healthUrl,
            enabled: normalized.enabled,
        });
        storage.setCustomProviders(existing);
        emitUpdate('provider_status', { providerId: id });
        return getProvidersView().find((p) => p.id === id);
    }

    function deleteCustomProvider(providerId) {
        const existing = storage.getCustomProviders();
        const next = existing.filter((p) => p.id !== providerId);
        if (next.length === existing.length) return false;
        storage.setCustomProviders(next);
        emitUpdate('provider_status', { providerId });
        return true;
    }

    function getPublicHealth() {
        const providers = getProvidersView();
        const enabled = providers.filter((p) => p.enabled);
        const alive = enabled.filter((p) => p.status === 'healthy');
        const dead = enabled.filter((p) => p.status === 'dead');
        return {
            ok: true,
            status: alive.length > 0 ? 'online' : enabled.length === 0 ? 'unconfigured' : 'degraded',
            uptimeSeconds: Math.floor(process.uptime()),
            routingMode: storage.getRoutingMode(),
            totalProviders: providers.length,
            enabledProviders: enabled.length,
            aliveProviders: alive.length,
            deadProviders: dead.length,
            providers: providers.map((p) => ({
                id: p.id,
                name: p.name,
                status: p.status,
                successRate: p.successRate,
            })),
        };
    }

    function getDashboardSnapshot() {
        const summary = storage.getSummary();
        const total = summary.totalRequests || 0;
        const success = summary.totalSuccess || 0;
        const failed = summary.totalFailed || 0;
        const successRate = total > 0 ? Number(((success / total) * 100).toFixed(1)) : 100;

        const providers = getProvidersView();
        const deadProviders = providers.filter((p) => p.enabled && p.status === 'dead');
        const now = Date.now();

        const clientKeys = storage.getKeys().map((k) => {
            const isExpired = Boolean(k.expiresAt && new Date(k.expiresAt).getTime() <= now);
            const quotaExhausted = Boolean(k.maxQuota && k.maxQuota > 0 && (k.usedCount || 0) >= k.maxQuota);
            let computedStatus = 'active';
            if (!k.enabled) computedStatus = 'paused';
            else if (isExpired) computedStatus = 'expired';
            else if (quotaExhausted) computedStatus = 'quota_full';

            return {
                ...k,
                isExpired,
                quotaExhausted,
                computedStatus,
            };
        });

        return {
            timestamp: new Date().toISOString(),
            uptimeSeconds: Math.floor(process.uptime()),
            routingMode: storage.getRoutingMode(),
            summary: {
                totalRequests: total,
                totalSuccess: success,
                totalFailed: failed,
                successRate,
                lastSms: summary.lastSms,
                aliveProvidersCount: providers.filter((p) => p.enabled && p.status === 'healthy').length,
                deadProvidersCount: deadProviders.length,
                totalProvidersCount: providers.length,
                activeKeysCount: clientKeys.filter((k) => k.computedStatus === 'active').length,
                totalKeysCount: clientKeys.length,
            },
            deadAlerts: deadProviders.map((p) => ({
                id: p.id,
                name: p.name,
                deadReasonType: p.deadReasonType,
                balance: p.balance,
                currency: p.currency,
                lastError: p.lastError,
                lastStatusCode: p.lastStatusCode,
                deadSince: p.deadSince,
                cooldownRemainingSec: p.cooldownRemainingSec,
            })),
            providers,
            recentLogs: storage.getLogs().slice(0, 100),
            clientKeys,
        };
    }

    return {
        events,
        sendSms,
        checkProviderHealth,
        setProviderBalance,
        toggleProvider,
        addCustomProvider,
        deleteCustomProvider,
        getPublicHealth,
        getDashboardSnapshot,
        emitUpdate,
    };
}
