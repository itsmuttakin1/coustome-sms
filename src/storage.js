import fs from 'node:fs';
import path from 'node:path';

const MAX_LOGS = 500;

function ensureDir(dirPath) {
    if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath, { recursive: true });
    }
}

function readJson(filePath, fallback) {
    try {
        if (!fs.existsSync(filePath)) return fallback;
        const raw = fs.readFileSync(filePath, 'utf8');
        return JSON.parse(raw);
    } catch {
        return fallback;
    }
}

function writeJsonAtomic(filePath, data) {
    const dir = path.dirname(filePath);
    ensureDir(dir);
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
}

/**
 * Lightweight JSON persistence store for keys, logs, stats, and custom providers.
 */
export function createStorage(dataDir, defaultRoutingMode = 'random') {
    ensureDir(dataDir);

    const files = {
        keys: path.join(dataDir, 'keys.json'),
        logs: path.join(dataDir, 'logs.json'),
        state: path.join(dataDir, 'state.json'),
        customProviders: path.join(dataDir, 'custom_providers.json'),
    };

    const state = {
        keys: readJson(files.keys, []),
        logs: readJson(files.logs, []),
        customProviders: readJson(files.customProviders, []),
        runtime: readJson(files.state, {
            routingMode: defaultRoutingMode,
            summary: {
                totalRequests: 0,
                totalSuccess: 0,
                totalFailed: 0,
                lastSms: null,
            },
            providerStats: {},
        }),
    };

    if (!state.runtime.summary) {
        state.runtime.summary = { totalRequests: 0, totalSuccess: 0, totalFailed: 0, lastSms: null };
    }
    if (!state.runtime.providerStats) {
        state.runtime.providerStats = {};
    }
    if (!state.runtime.routingMode) {
        state.runtime.routingMode = defaultRoutingMode;
    }

    const saveKeys = () => writeJsonAtomic(files.keys, state.keys);
    const saveLogs = () => writeJsonAtomic(files.logs, state.logs);
    const saveState = () => writeJsonAtomic(files.state, state.runtime);
    const saveCustomProviders = () => writeJsonAtomic(files.customProviders, state.customProviders);

    return {
        getKeys: () => state.keys,
        setKeys: (nextKeys) => {
            state.keys = nextKeys;
            saveKeys();
        },
        saveKeys,

        getLogs: () => state.logs,
        addLog: (entry) => {
            state.logs.unshift(entry);
            if (state.logs.length > MAX_LOGS) {
                state.logs.length = MAX_LOGS;
            }
            saveLogs();
        },
        clearLogs: () => {
            state.logs = [];
            saveLogs();
        },

        getSummary: () => state.runtime.summary,
        saveState,

        getRoutingMode: () => state.runtime.routingMode,
        setRoutingMode: (mode) => {
            const normalized = String(mode || '').trim().toLowerCase();
            state.runtime.routingMode = ['random', 'round_robin', 'failover'].includes(normalized)
                ? normalized
                : 'random';
            saveState();
        },

        getProviderStats: (providerId) => {
            if (!state.runtime.providerStats[providerId]) {
                state.runtime.providerStats[providerId] = {
                    successCount: 0,
                    failedCount: 0,
                    consecutiveFailures: 0,
                    status: 'healthy',
                    deadReasonType: null,
                    lastError: null,
                    lastStatusCode: null,
                    lastLatencyMs: null,
                    totalLatencyMs: 0,
                    lastSuccessAt: null,
                    lastFailureAt: null,
                    lastCheckedAt: null,
                    deadSince: null,
                    cooldownUntil: null,
                    enabledOverride: null,
                    balance: null,
                    costPerSms: null,
                    currency: '৳',
                    callsRemaining: null,
                    balanceSource: null,
                    balanceUrl: '',
                    balanceConfiguredOverride: false,
                    lastBalanceUpdatedAt: null,
                };
            }
            return state.runtime.providerStats[providerId];
        },
        getAllProviderStats: () => state.runtime.providerStats,

        getCustomProviders: () => state.customProviders,
        setCustomProviders: (providers) => {
            state.customProviders = providers;
            saveCustomProviders();
        },
    };
}
