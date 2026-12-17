# Miu Desk Control Relay (Cloudflare Worker + Durable Object)

Zero-knowledge outbound encrypted reverse control relay for `desk.miulab.ai`, matching the Miu Bridge relay architecture.

## Endpoints
- `POST /api/desks` `{ name, hardware }` → `{ deviceId, deviceKey, deskUrl }`
- `WSS /d/<deviceId>/connect` — outbound tunnel opened by `miu-desk agent` (authenticates via `X-Device-Key` header or first text frame `{"deviceKey": "..."}`)
- `POST /d/<deviceId>/rpc` — remote client submits `e1.` AES-256-GCM ciphertext; relay forwards over the device's Durable Object WebSocket and returns the sealed `e1.` reply. Non-`e1.` payloads are rejected with HTTP 400.

## Deploy
```bash
cp wrangler.toml.example wrangler.toml
npx wrangler d1 create miu-desk-relay        # paste database_id into wrangler.toml
npx wrangler d1 migrations apply miu-desk-relay --remote
npx wrangler deploy
```
