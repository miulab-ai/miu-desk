# Self-hosting the hand-off relay

Hand-off links work through a tiny, stateless relay ([relay/handoff-relay.mjs](../relay/handoff-relay.mjs)):
one Node.js 22+ process with zero dependencies. Both the Mac and the owner's browser connect
outbound to it over HTTPS/WSS, so your Mac never opens an inbound port. The relay cannot read any
screen frames or input (the AES-256-GCM key stays in the URL `#k=` fragment).

## Requirements

- Any Linux host with a public IP and Node.js 22+ at `/usr/bin/node`
- A domain pointed at that host (A record; if using Cloudflare, set **DNS only** so WebSockets and
  direct TLS work cleanly)
- A reverse proxy with TLS — WebCrypto requires HTTPS ([Caddy](https://caddyserver.com) shown below)

## 1. Install the relay service

Copy the three files in `relay/` to your server and enable the systemd unit:

```bash
scp relay/handoff-relay.mjs relay/page.html relay/miu-handoff.service user@your-server:/tmp/
ssh user@your-server '
  sudo mkdir -p /opt/miu-handoff &&
  sudo install -m 644 /tmp/handoff-relay.mjs /tmp/page.html /opt/miu-handoff/ &&
  sudo install -m 644 /tmp/miu-handoff.service /etc/systemd/system/ &&
  rm -f /tmp/handoff-relay.mjs /tmp/page.html /tmp/miu-handoff.service &&
  sudo systemctl daemon-reload &&
  sudo systemctl enable --now miu-handoff
'
```

The service runs under systemd `DynamicUser=true`, writes nothing to disk, keeps sessions in memory
only, and listens on `127.0.0.1:8791`.

## 2. Configure HTTPS reverse proxy (Caddy)

Add the site block from [relay/Caddyfile](../relay/Caddyfile) to `/etc/caddy/Caddyfile`, replacing
`relay.example.com` with your domain:

```caddyfile
relay.example.com {
	reverse_proxy 127.0.0.1:8791
}
```

Validate and reload Caddy:

```bash
ssh user@your-server 'sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy'
```

Verify the service is active and TLS is up:

```bash
ssh user@your-server 'systemctl is-active miu-handoff'
curl -sI https://relay.example.com/h/aaaaaaaaaaaaaaaaaaaaaaaa | head -1
```

## 3. Point your Mac at the relay

Add `handoff.relay` to `~/.miu-desk/config.json` (or `$MIU_DESK_HOME/config.json`):

```json
{
  "handoff": {
    "relay": "https://relay.example.com"
  }
}
```

For direct WebRTC video (recommended), make sure `node-datachannel` is installed in your `miu-desk`
checkout:

```bash
npm install
```

Test it end to end:

```bash
miu-desk handoff --screen "test"   # prints https://relay.example.com/h/...#k=...
# Open the link on your phone or another browser
miu-desk takeback
```

## Updating later

Overwrite `/opt/miu-handoff/handoff-relay.mjs` and `/opt/miu-handoff/page.html`, then restart:

```bash
sudo systemctl restart miu-handoff
```

Restarting ends any hand-off sessions currently in progress.
