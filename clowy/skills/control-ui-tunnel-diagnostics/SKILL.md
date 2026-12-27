---
name: control-ui-tunnel-diagnostics
description: When a Control UI start page fails, distinguish local gateway, dashboard state, DNS, and public tunnel faults, then verify the repair.
---

# Control UI and tunnel diagnostics

1. Read the product's Control UI and dashboard documentation before changing anything, because an empty dashboard state and an unreachable public origin are different failure classes.

2. Inspect the configured public origin without exposing secrets, because the expected hostname is needed for an external test.
   Command: jq -r '.gateway.publicOrigin // .publicOrigin // empty' ~/.openclaw/openclaw.json ~/.openclaw/_.bak ~/.openclaw/_.pre-update 2>/dev/null

3. Test the local gateway and its relevant routes first, because HTTP 200 locally proves the origin application is serving even when the public route fails.
   Command: for u in http://127.0.0.1:18789/ http://127.0.0.1:18789/dashboards http://127.0.0.1:18789/chat/; do curl -fsS -o /dev/null -w '%{http_code} %{url_effective}\n' --max-time 5 "$u" || true; done
   Treat a successful local response as evidence for the local service only; do not claim the public page is fixed from this check.

4. Test the configured public hostname separately and record the status and response headers, because Cloudflare 530/1033 identifies an unavailable tunnel rather than a local dashboard route failure.
   Command: curl -k -sS -D - -o /tmp/control-ui-public.html --max-time 10 https://HOSTNAME/ | sed -n '1,30p'; grep -Eo 'Error [0-9]+|Tunnel error' /tmp/control-ui-public.html || true

5. Resolve the hostname, then when Cloudflare API credentials are available, use them read-only to confirm the account, list tunnels, and fetch the relevant tunnel configuration; separately inspect local connector processes/services without restarting anything, because a configured route does not prove a live connector.
   Commands: `getent ahosts HOSTNAME`; use `GET /client/v4/accounts/{account_id}` and `GET /client/v4/accounts/{account_id}/cfd_tunnel?is_deleted=false`, then `GET /client/v4/accounts/{account_id}/cfd_tunnel/{tunnel_id}/configurations` with a protected Bearer token; `pgrep -a -f 'cloudflared|cloudflare.*tunnel' || true; systemctl list-units --type=service --all --no-legend | grep -Ei 'cloudflared|cloudflare.*tunnel' || true; ss -ltnp`.
   Report API tunnel status and configured host routes separately from connector health, because neither one establishes the other.

6. Inspect the Control UI dashboard/session state separately, because zero tabs or widgets can be a legitimate empty session even when the gateway works; record the observed counts and avoid inventing widgets.

7. For a WireGuard tunnel, check `systemctl status wg-quick@wg0 --no-pager`, `ip -s link show wg0`, routes, service/endpoint probes, and `wg show wg0` with authorized privileges, because an UP interface or active relay alone does not establish a live peer handshake. Restart only after recording the handshake and counters, then rerun `wg show wg0` and the endpoint probes; if the peer still has no fresh handshake or RX, stop repeating local restarts and isolate the remote peer, UDP path, and firewall as unverified dependencies. State the precise access needed to inspect them, and do not claim a root cause without evidence.

8. Document the result in the user's knowledge layer using context → evidence → assumptions → decision → implementation → verification → open tasks, and omit credentials, tokens, and private keys.

## Control UI via desktop wrapper or SSH local forward

When a wrapper app (e.g. an Electron AppImage) or an SSH local forward opens the Control UI, verify the client path before changing the gateway:

- Read the wrapper's own log for the URL it actually loads and for `ERR_CONNECTION_REFUSED` (on Linux: `journalctl --user` filtered by the app/AppImage name, or logs under its config dir). The loaded URL, not the saved connection config, is ground truth; configs go stale or point at ports nothing listens on.
- On the client, confirm the forward: `ss -ltnp` for the expected local port and `curl -sS -o /dev/null -w '%{http_code}\n' --max-time 5 http://127.0.0.1:<port>/`. A refused loopback port means a dead or misnumbered tunnel, not a gateway or auth fault. Distinguish the wrapper's own tunnel from a separate persistent tunnel service (e.g. a systemd user unit); they use different local ports and credentials, and one being up says nothing about the other.
- Login/token state is stored per origin (scheme+host+port) in the browser/app profile. A changed local forward port, or a switch between tunnel, direct, and public URL, is a new origin with no stored login: gateway WS logs then show `unauthorized ... reason=token_missing` with that `origin=`. Expect one interactive sign-in per origin; this is not a gateway or tunnel fault. Use the `origin=`/`forwardedFor=` fields in gateway WS log entries to identify which path an attempt came from, and `client connected ... auth=token` (or `auth=device-token`) as proof of a working sign-in.
- A browser extension or relay client that reaches the gateway but fails the WS upgrade with `failureCause=protocol-mismatch` (client `minProtocol`/`maxProtocol` below the gateway's `expectedProtocol`) is a version mismatch, not an auth, pairing, or origin fault. A protected CDP endpoint returning `Unauthorized` (e.g. `/json/version`) and a relay profile showing `running:false`/0 tabs do not by themselves prove a token problem. Read `failureCause`, `minProtocol`/`maxProtocol`/`expectedProtocol`, and `client=` in the gateway WS log to classify; for protocol-mismatch the fix is updating the extension/desktop app to the gateway's protocol (Store builds can lag the bundled one), not changing tokens, bind, pairing, or origins.
- Re-read live state (connection config, local listeners, latest gateway WS log) immediately before applying a fix; the user may repair it in parallel. Do not restart or reconfigure a wrapper that is already connected.

## Result preference

Return the smallest useful diagnosis: local status, public status, tunnel ownership, client forward path and per-origin auth state, dashboard state, exact blocker or verified fix, and the next safe action.
