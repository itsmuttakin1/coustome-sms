# Custom SMS Gateway (Multi-API + Live Admin Panel for Railway)

A zero-dependency Node.js SMS Gateway API built for **Railway** that aggregates multiple upstream SMS APIs configured in Environment Variables, automatically fails over when an API dies, tracks live success/failure rates, and lets you generate expiring API keys for your own websites from a password-protected Admin Dashboard.

---

## Features
- **Multi-API Upstream Routing & Auto Failover**: Configure `SMS_API_1_*`, `SMS_API_2_*`, `SMS_API_3_*` (or `UPSTREAM_APIS` JSON) in Railway Variables. Supports `failover` and `round_robin` modes.
- **Live Dead-API Detection**: Automatically marks failing upstream APIs as `DEAD` with error details, sends alerts in `/admin`, fails over to backup APIs, and retries after cooldown.
- **Live Admin Dashboard (`/admin`)**:
  - Protected by `ADMIN_PASSWORD` from Railway ENV.
  - Real-time SSE updates (`LIVE`).
  - Overall Success Rate %, Total Sent, Failed Count, and **Last SMS Sent** spotlight.
  - Per-API health cards (Success rate, latency, last error, Check/Revive/Disable buttons, plus "+ Add Extra API").
- **Self-Service Client API Key Manager**:
  - Create custom API keys for your external websites/apps.
  - Set **Expiry** (1h, 24h, 7d, 30d, custom date/time, or never), **Max SMS Quota**, **Rate Limit (/min)**, and optional **Provider Pinning**.
- **Customized Frontend (`/`)**: Test SMS sending with your Client API Key and copy ready-to-use `GET`, `JavaScript fetch`, and `cURL` snippets.

---

## Railway Deployment Guide (Step-by-Step)

1. **Create a New Project on Railway**
   - Go to [Railway](https://railway.app) → **New Project** → **Deploy from GitHub repo** → select `itsmuttakin1/coustome-sms`.
2. **(Recommended) Attach a Volume for Persistent Keys & Logs**
   - In your Railway service → **Volumes** → Add Volume mounted at `/data`.
   - The app automatically detects `RAILWAY_VOLUME_MOUNT_PATH` and saves API keys, logs, and stats permanently.
3. **Add Environment Variables (`Variables` tab)**
   ```env
   ADMIN_PASSWORD=your-strong-admin-password
   ADMIN_SESSION_SECRET=any-long-random-string
   ROUTING_MODE=random
   DEFAULT_SMS_API_URL=https://hexaapi.com/api/v1/proxy/smshaf

   API_1=YOUR_FIRST_HEXA_API_KEY
   API_2=YOUR_SECOND_HEXA_API_KEY
   API_3=YOUR_THIRD_HEXA_API_KEY
   ```

   *(Optionally, for a different provider with a custom URL/method, add `SMS_API_4_URL`, `SMS_API_4_KEY`, `SMS_API_4_METHOD`, etc. — see `.env.example`.)*
4. **Open Your Deployed App**
   - Visit `https://smsmrghost.up.railway.app/ad` and log in with `ADMIN_PASSWORD`.
   - Create an API key for your site (with optional expiry & quota).
   - Call `https://smsmrghost.up.railway.app/api/send` from your website!

---

## Using Your New Railway SMS API

### `POST /api/send`
```bash
curl -X POST "https://smsmrghost.up.railway.app/api/send" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: csms_your_created_key" \
  -d '{"num":"017XXXXXXXX","msg":"Hello from Railway!"}'
```

### `GET /api/send`
```text
https://smsmrghost.up.railway.app/api/send?api_key=csms_your_created_key&num=017XXXXXXXX&msg=Hello
```
