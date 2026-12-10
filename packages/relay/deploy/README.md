# Deploying `openpals-relay` (`wss://relay.openpals.dev`)

Stateless, zero-disk E2EE blind ciphertext relay for OpenPals.

## 1. DNS Setup (Spaceship)

In your Spaceship DNS panel for `openpals.dev`:

- Add an `A` record: `relay` -> `<your-server-ip>` (TTL: `300` or Auto).
- Keep DNS direct (do **not** enable Cloudflare orange-cloud proxy) so mainland China & global clients connect directly over low-latency WebSocket without intermediate WS drops.
- Keep `openpals.dev` / `www.openpals.dev` free for your website/docs.

## 2. Start `openpals-relay` Container

On the Hong Kong server (e.g., `/opt/openpals-relay`):

1. Find the Docker network attached to your existing Caddy container:
   ```bash
   docker inspect <caddy-container-name> --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}'
   ```
2. Build and start the relay container (uses port `8788` internally to avoid conflicting with services on `8787`, with `256 MiB` memory limit, `0.5` CPU cap, and read-only rootfs):
   ```bash
   CADDY_NETWORK=<caddy-network-name> \
     docker compose -f packages/relay/deploy/compose.prod.yaml up -d --build
   ```
3. Verify local health:
   ```bash
   curl -s http://127.0.0.1:8788/healthz
   # Expected: {"ok":true,"activeRooms":0,"totalPeers":0}
   ```

## 3. Wire Caddy TLS Reverse Proxy

1. Append [`Caddyfile.snippet`](./Caddyfile.snippet) to your existing Caddyfile (e.g. `/opt/family-holder/deploy/Caddyfile`).
2. Reload Caddy:
   ```bash
   docker exec <caddy-container-name> caddy reload --config /etc/caddy/Caddyfile
   ```
3. Verify public HTTPS / WSS readiness:
   ```bash
   curl -s https://relay.openpals.dev/healthz
   # Expected: {"ok":true,"activeRooms":0,"totalPeers":0}
   ```

## 4. Security & Rate-Limiting Notes

- `RELAY_TRUST_PROXY=true` (`--trust-proxy`) is enabled in `compose.prod.yaml` so `openpals-relay` reads the **rightmost** `X-Forwarded-For` hop from Caddy (private/loopback reverse proxy only), isolating per-client-IP connection rate limits and preventing `X-Forwarded-For` spoofing.
- The relay never sees `#psk`, plaintext messages, or room state and writes nothing to disk (`read_only: true`).
- To migrate to a dedicated server later, deploy the same container on the new host and update the `relay.openpals.dev` DNS `A` record—no client update required.

## 5. Privacy-Safe Usage Telemetry & Web Dashboard (`/stats`, `/metrics`, `/dashboard`)

`openpals-relay` tracks aggregate in-memory usage metrics (approximate DAU via daily-salted ephemeral HMAC of authenticated client IPs, active rooms, peak concurrency, and relayed ciphertext volume) without writing anything to disk or retaining plaintext IPs/room IDs. Full design: [`docs/design/relay-telemetry.md`](../../../docs/design/relay-telemetry.md).

- **Local JSON snapshot** (loopback / private Docker network only, no token required):
  ```bash
  curl -s http://127.0.0.1:8788/stats | jq .
  ```
- **Local Prometheus scrape**:
  ```bash
  curl -s http://127.0.0.1:8788/metrics
  ```
- **Built-in Web Dashboard (`/dashboard`)**:
  - Serves a self-contained, zero-dependency HTML shell with strict CSP (`Cache-Control: no-store`) and **zero embedded telemetry data**.
  - On loopback (`http://127.0.0.1:8788/dashboard`), it loads `/stats` automatically; over public HTTPS (`https://relay.openpals.dev/dashboard`), it prompts for `RELAY_STATS_TOKEN` (sent as `Authorization: Bearer <token>` to `/stats`, stored locally in `localStorage` on your device).
  - Also renders a browser-side npm 30-day download chart comparing `openpals` against `openpals-relay` (bot/mirror baseline) directly via `api.npmjs.org` with zero server-side egress.
- **Public access protection**:
  - By default in `Caddyfile.snippet`, `/metrics` is blocked with `404` on `https://relay.openpals.dev`; if you do **not** configure `RELAY_STATS_TOKEN`, block `/stats` and `/dashboard` in Caddy as well.
  - Even when `/stats` is routed through Caddy, `openpals-relay` rejects all proxied requests (`X-Forwarded-For` / `X-Real-IP` / `Forwarded`) unless `RELAY_STATS_TOKEN` is configured and matched via constant-time `Authorization: Bearer <token>`.
- **Optional daily archive on the host** (keeps the relay container stateless & `read_only: true`):
  ```bash
  # Example root/ops crontab (runs at 00:05 UTC daily and archives yesterday's frozen summary):
  5 0 * * * curl -fsS http://127.0.0.1:8788/stats | jq -c '.yesterday // empty' >> /var/log/openpals-relay-daily.jsonl
  ```
