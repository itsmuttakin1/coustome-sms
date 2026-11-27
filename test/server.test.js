import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAppServer } from '../server.js';

function listenServer(server) {
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve(`http://127.0.0.1:${addr.port}`);
        });
    });
}

function closeServer(server) {
    return new Promise((resolve) => server.close(() => resolve()));
}

test('Multi-API failover, dead API detection, expiring keys, and live admin dashboard', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'csms-test-'));

    let primaryShouldFail = true;
    const primaryHits = [];
    const backupHits = [];

    const primaryMock = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        primaryHits.push({
            query: Object.fromEntries(u.searchParams.entries()),
            auth: req.headers.authorization,
            xKey: req.headers['x-api-key'],
        });
        if (primaryShouldFail) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ sms_sent: false, error: 'Upstream down' }));
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sms_sent: true, id: 'primary_1' }));
    });

    const backupMock = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        backupHits.push({ body, auth: req.headers.authorization });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sms_sent: true, id: 'backup_1' }));
    });

    const primaryUrl = await listenServer(primaryMock);
    const backupUrl = await listenServer(backupMock);

    const { server } = createAppServer({
        PORT: '0',
        ADMIN_PASSWORD: 'super-secret-admin-pass',
        ADMIN_SESSION_SECRET: 'test-session-secret',
        DATA_DIR: tmpDir,
        ROUTING_MODE: 'failover',
        DEAD_FAILURE_THRESHOLD: '1',
        API_COOLDOWN_SECONDS: '60',
        SMS_API_1_NAME: 'PrimaryHexaMock',
        SMS_API_1_URL: primaryUrl,
        SMS_API_1_KEY: 'secret_primary_key_12345',
        SMS_API_1_METHOD: 'GET_QUERY',
        SMS_API_1_AUTH: 'BOTH_HEADERS',
        SMS_API_1_PHONE_PARAM: 'num',
        SMS_API_1_MSG_PARAM: 'msg',
        SMS_API_2_NAME: 'BackupPostMock',
        SMS_API_2_URL: backupUrl,
        SMS_API_2_KEY: 'secret_backup_key_99999',
        SMS_API_2_METHOD: 'POST_JSON',
        SMS_API_2_AUTH: 'BEARER',
        SMS_API_2_PHONE_PARAM: 'phone',
        SMS_API_2_MSG_PARAM: 'message',
    });

    const baseUrl = await listenServer(server);

    t.after(async () => {
        await closeServer(server);
        await closeServer(primaryMock);
        await closeServer(backupMock);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // 1. Public index & health should not expose upstream secret keys or admin panel links
    const indexRes = await fetch(`${baseUrl}/`);
    assert.equal(indexRes.status, 200);
    const indexHtml = await indexRes.text();
    assert.ok(!indexHtml.includes('secret_primary_key_12345'));
    assert.ok(!indexHtml.includes('/admin'));
    assert.ok(!indexHtml.includes('Admin Panel'));

    const oldAdminRes = await fetch(`${baseUrl}/admin`);
    assert.equal(oldAdminRes.status, 404);

    const newAdminRes = await fetch(`${baseUrl}/ad`);
    assert.equal(newAdminRes.status, 200);

    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthData = await healthRes.json();
    assert.equal(healthData.totalProviders, 2);
    assert.equal(healthData.aliveProviders, 2);

    // 2. Unauthorized admin dashboard is blocked
    const unauthDash = await fetch(`${baseUrl}/api/admin/dashboard`);
    assert.equal(unauthDash.status, 401);

    // 3. Invalid admin password rejected, valid accepted
    const badLogin = await fetch(`${baseUrl}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'wrong' }),
    });
    assert.equal(badLogin.status, 401);

    const goodLogin = await fetch(`${baseUrl}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'super-secret-admin-pass' }),
    });
    assert.equal(goodLogin.status, 200);
    const loginData = await goodLogin.json();
    assert.ok(loginData.token);
    const adminHeaders = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${loginData.token}`,
    };

    // 4. Create an active client API key with quota=2 & 7d expiry, plus an already-expired key
    const createKeyRes = await fetch(`${baseUrl}/api/admin/keys`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
            name: 'My Ecommerce Site',
            site: 'https://shop.example.com',
            expiresInDays: 7,
            maxQuota: 2,
        }),
    });
    assert.equal(createKeyRes.status, 201);
    const createdKey = (await createKeyRes.json()).key;
    assert.ok(createdKey.key.startsWith('csms_'));

    const createExpiredRes = await fetch(`${baseUrl}/api/admin/keys`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
            name: 'Expired Site',
            expiresAt: new Date(Date.now() - 60_000).toISOString(),
        }),
    });
    assert.equal(createExpiredRes.status, 201);
    const expiredKey = (await createExpiredRes.json()).key;

    // 5. Expired key is rejected
    const expiredSend = await fetch(`${baseUrl}/api/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': expiredKey.key },
        body: JSON.stringify({ num: '01711111111', msg: 'Should fail' }),
    });
    assert.equal(expiredSend.status, 403);
    const expiredJson = await expiredSend.json();
    assert.equal(expiredJson.code, 'API_KEY_EXPIRED');

    // 6. Send SMS when Primary fails -> auto-failover to Backup + Primary marked DEAD
    const send1 = await fetch(`${baseUrl}/api/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': createdKey.key },
        body: JSON.stringify({ num: '01761478316', msg: 'OTP 4567' }),
    });
    assert.equal(send1.status, 200);
    const send1Json = await send1.json();
    assert.equal(send1Json.sms_sent, true);
    assert.equal(send1Json.provider, 'BackupPostMock');
    assert.equal(primaryHits.length, 1);
    assert.equal(primaryHits[0].query.num, '01761478316');
    assert.equal(primaryHits[0].xKey, 'secret_primary_key_12345');
    assert.equal(backupHits.length, 1);
    assert.equal(backupHits[0].body.phone, '01761478316');
    assert.equal(backupHits[0].body.message, 'OTP 4567');

    // 7. Dashboard shows PrimaryHexaMock as DEAD, deadAlerts populated, and lastSms updated
    const dashRes = await fetch(`${baseUrl}/api/admin/dashboard`, { headers: adminHeaders });
    assert.equal(dashRes.status, 200);
    const dash = await dashRes.json();
    assert.equal(dash.summary.totalSuccess, 1);
    assert.equal(dash.summary.successRate, 100);
    assert.equal(dash.summary.deadProvidersCount, 1);
    assert.equal(dash.deadAlerts.length, 1);
    assert.equal(dash.deadAlerts[0].name, 'PrimaryHexaMock');
    assert.equal(dash.summary.lastSms.num, '01761478316');
    assert.equal(dash.summary.lastSms.msg, 'OTP 4567');
    assert.equal(dash.summary.lastSms.providerName, 'BackupPostMock');

    // 8. Second SMS via GET /api/send skips DEAD Primary (in cooldown) and uses Backup directly
    const send2 = await fetch(
        `${baseUrl}/api/send?api_key=${encodeURIComponent(createdKey.key)}&num=01800000000&msg=Second+SMS`
    );
    assert.equal(send2.status, 200);
    assert.equal(primaryHits.length, 1); // Skipped while in cooldown!
    assert.equal(backupHits.length, 2);

    // 9. Third SMS exceeds maxQuota=2 -> 429 QUOTA_EXCEEDED
    const send3 = await fetch(`${baseUrl}/api/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': createdKey.key },
        body: JSON.stringify({ num: '01900000000', msg: 'Over quota' }),
    });
    assert.equal(send3.status, 429);
    assert.equal((await send3.json()).code, 'QUOTA_EXCEEDED');

    // 10. Revive / test Primary after it comes back online
    primaryShouldFail = false;
    const primaryProvider = dash.providers.find((p) => p.name === 'PrimaryHexaMock');
    const checkRes = await fetch(
        `${baseUrl}/api/admin/providers/${encodeURIComponent(primaryProvider.id)}/check`,
        {
            method: 'POST',
            headers: adminHeaders,
            body: JSON.stringify({ num: '01700000000', msg: 'Recovery test' }),
        }
    );
    assert.equal(checkRes.status, 200);
    const checkJson = await checkRes.json();
    assert.equal(checkJson.result.ok, true);

    const dashAfter = await (await fetch(`${baseUrl}/api/admin/dashboard`, { headers: adminHeaders })).json();
    assert.equal(dashAfter.summary.deadProvidersCount, 0);
    assert.equal(dashAfter.deadAlerts.length, 0);
});

test('Short API_1/API_2/API_3 env format with shared DEFAULT_SMS_API_URL and non-repeating random routing', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'csms-rand-'));
    const seenKeys = [];

    const sharedMock = http.createServer((req, res) => {
        const key = req.headers['x-api-key'];
        seenKeys.push(key);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sms_sent: true, used_key: key }));
    });

    const mockUrl = await listenServer(sharedMock);

    const { server } = createAppServer({
        PORT: '0',
        ADMIN_PASSWORD: 'pass',
        MASTER_API_KEY: 'master_test_key',
        DATA_DIR: tmpDir,
        ROUTING_MODE: 'random',
        DEFAULT_SMS_API_URL: mockUrl,
        API_1: 'hexa_key_1',
        API_2: 'hexa_key_2',
        API_3: 'hexa_key_3',
    });

    const baseUrl = await listenServer(server);

    t.after(async () => {
        await closeServer(server);
        await closeServer(sharedMock);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(health.totalProviders, 3);
    assert.equal(health.routingMode, 'random');

    const providersUsed = [];
    for (let i = 0; i < 6; i++) {
        const res = await fetch(`${baseUrl}/api/send`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': 'master_test_key' },
            body: JSON.stringify({ num: `0170000000${i}`, msg: `Msg ${i}` }),
        });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.sms_sent, true);
        providersUsed.push(body.provider);
    }

    // Verify no two consecutive requests used the same API
    for (let i = 1; i < providersUsed.length; i++) {
        assert.notEqual(providersUsed[i], providersUsed[i - 1]);
    }
    assert.equal(seenKeys.length, 6);
});

test('Bangla Unicode SMS and Telegram user metadata stored in dashboard logs via /api alias', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'csms-tg-'));
    let receivedMsg = '';

    const mockUpstream = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        receivedMsg = u.searchParams.get('msg') || '';
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ sms_sent: true }));
    });
    const mockUrl = await listenServer(mockUpstream);

    const { server } = createAppServer({
        PORT: '0',
        ADMIN_PASSWORD: 'pass',
        CLIENT_API_KEYS: 'csms_env_test_key',
        DATA_DIR: tmpDir,
        DEFAULT_SMS_API_URL: mockUrl,
        API_1: 'upstream_1',
    });
    const baseUrl = await listenServer(server);

    t.after(async () => {
        await closeServer(server);
        await closeServer(mockUpstream);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const sendRes = await fetch(`${baseUrl}/api`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': 'csms_env_test_key' },
        body: JSON.stringify({
            num: '01790097560',
            msg: 'হ্যালো বাংলাদেশ',
            telegram_id: 5140546628,
            telegram_name: 'Mr Ghost',
            telegram_username: 'mrghost_121',
        }),
    });
    assert.equal(sendRes.status, 200);
    assert.equal(receivedMsg, 'হ্যালো বাংলাদেশ');

    const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'pass' }),
    });
    const { token } = await loginRes.json();
    const dash = await (
        await fetch(`${baseUrl}/api/admin/dashboard`, {
            headers: { Authorization: `Bearer ${token}` },
        })
    ).json();

    assert.equal(dash.summary.lastSms.msg, 'হ্যালো বাংলাদেশ');
    assert.equal(dash.summary.lastSms.telegramId, '5140546628');
    assert.equal(dash.summary.lastSms.telegramName, 'Mr Ghost');
    assert.equal(dash.summary.lastSms.telegramUsername, 'mrghost_121');
});

test('Balance tracking, zero-balance DEAD detection, upstream balance sync, and top-up revive', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'csms-bal-'));
    let api2HasBalance = false;

    const trackedMock = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sms_sent: true }));
    });

    const upstreamBalMock = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        if (u.pathname === '/balance') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ balance: api2HasBalance ? 9.5 : 0, currency: '৳' }));
            return;
        }
        if (!api2HasBalance) {
            res.writeHead(402, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ sms_sent: false, error: 'Insufficient wallet balance' }));
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sms_sent: true, balance: 9.0, calls_remaining: 18 }));
    });

    const url1 = await listenServer(trackedMock);
    const url2 = await listenServer(upstreamBalMock);

    const { server } = createAppServer({
        PORT: '0',
        ADMIN_PASSWORD: 'pass',
        MASTER_API_KEY: 'bal_test_key',
        DATA_DIR: tmpDir,
        ROUTING_MODE: 'failover',
        API_1_NAME: 'TrackedAPI',
        API_1_URL: url1,
        API_1_KEY: 'k1',
        API_1_BALANCE: '1.0',
        API_1_COST: '0.5',
        API_2_NAME: 'UpstreamBalAPI',
        API_2_URL: `${url2}/send`,
        API_2_BALANCE_URL: `${url2}/balance`,
        API_2_KEY: 'k2',
    });
    const baseUrl = await listenServer(server);

    t.after(async () => {
        await closeServer(server);
        await closeServer(trackedMock);
        await closeServer(upstreamBalMock);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'pass' }),
    });
    const { token } = await loginRes.json();
    const adminHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

    // 1. First SMS deducts 0.5 -> balance becomes 0.5 (1 SMS left)
    const s1 = await fetch(`${baseUrl}/api/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': 'bal_test_key' },
        body: JSON.stringify({ num: '01700000001', msg: 'Hi 1' }),
    });
    assert.equal(s1.status, 200);

    let dash = await (await fetch(`${baseUrl}/api/admin/dashboard`, { headers: adminHeaders })).json();
    let p1 = dash.providers.find((p) => p.name === 'TrackedAPI');
    assert.equal(p1.balance, 0.5);
    assert.equal(p1.callsRemaining, 1);
    assert.equal(p1.status, 'healthy');

    // 2. Second SMS deducts 0.5 -> balance becomes 0 -> TrackedAPI marked DEAD (out_of_balance)
    const s2 = await fetch(`${baseUrl}/api/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': 'bal_test_key' },
        body: JSON.stringify({ num: '01700000002', msg: 'Hi 2' }),
    });
    assert.equal(s2.status, 200);

    dash = await (await fetch(`${baseUrl}/api/admin/dashboard`, { headers: adminHeaders })).json();
    p1 = dash.providers.find((p) => p.name === 'TrackedAPI');
    assert.equal(p1.balance, 0);
    assert.equal(p1.callsRemaining, 0);
    assert.equal(p1.status, 'dead');
    assert.equal(p1.deadReasonType, 'out_of_balance');

    // 3. Third SMS hits UpstreamBalAPI which returns 402 Insufficient wallet balance -> marked DEAD (out_of_balance)
    const s3 = await fetch(`${baseUrl}/api/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': 'bal_test_key' },
        body: JSON.stringify({ num: '01700000003', msg: 'Hi 3' }),
    });
    assert.equal(s3.status, 502);
    dash = await (await fetch(`${baseUrl}/api/admin/dashboard`, { headers: adminHeaders })).json();
    let p2 = dash.providers.find((p) => p.name === 'UpstreamBalAPI');
    assert.equal(p2.status, 'dead');
    assert.equal(p2.deadReasonType, 'out_of_balance');

    // 4. Top up TrackedAPI via Admin API -> auto-revives back to healthy!
    const topupRes = await fetch(`${baseUrl}/api/admin/providers/${encodeURIComponent(p1.id)}/balance`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ balance: 5.0, costPerSms: 0.5, currency: '৳' }),
    });
    assert.equal(topupRes.status, 200);
    const topupJson = await topupRes.json();
    assert.equal(topupJson.provider.status, 'healthy');
    assert.equal(topupJson.provider.balance, 5);
    assert.equal(topupJson.provider.callsRemaining, 10);

    // 5. UpstreamBalAPI balance check URL sees top-up and revives too!
    api2HasBalance = true;
    const chk = await fetch(`${baseUrl}/api/admin/providers/${encodeURIComponent(p2.id)}/check`, {
        method: 'POST',
        headers: adminHeaders,
        body: '{}',
    });
    assert.equal(chk.status, 200);
    const chkJson = await chk.json();
    assert.equal(chkJson.result.ok, true);
    assert.equal(chkJson.result.balance, 9.5);
});
