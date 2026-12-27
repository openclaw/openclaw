---
name: gateway-native-pairing
description: Pair the official OpenClaw Android app when the Gateway is loopback-bound or QR setup is unavailable; verify LAN reachability and pairing.
---

# Gateway native pairing

1. Treat pairing as registering the official Android app as a native OpenClaw node, not as enabling USB ADB; use this flow when the user asks to pair or use node capabilities, and do not divert to ADB unless they specifically ask for shell/debug access. Lock the target Gateway before changing pairing: run `openclaw gateway status --deep` and record the config path, port, and service. Never put QR/setup data in chat because it is password-equivalent.

2. If the phone is on the trusted LAN and the Gateway reports `bind=loopback`, set LAN binding through the supported config command:

   `openclaw config set gateway.bind lan`

   Restart through `openclaw gateway restart`, then verify `openclaw gateway status` reports `bind=lan`, `Connectivity check: ok`, and `Listening: *:<port>`.

3. Generate the pairing display on the Gateway host with `openclaw qr`; for a terminal-only setup code use `openclaw qr --setup-code-only`. Have the operator scan/copy it directly into the official app; never relay the QR payload or setup code through chat, logs, or tool output.

4. Use the Gateway LAN address shown by `hostname -I` and the Gateway port shown by status. Prefer the trusted LAN route; do not expose the Gateway publicly or enable a reverse proxy merely to make pairing pass.

5. After the app retries, verify the exact native node with `openclaw nodes status` and inspect `openclaw devices list`. Approve only the exact pending request after correlating client, platform, address, and retry time; never approve by list position. A displayed QR or successful approval alone is not proof—the node must appear in `nodes status` and remain connected.

6. If the Gateway restart remains in `deactivating` and the old process still owns the port, inspect `systemctl --user status openclaw-gateway` and its journal first. Do not blindly replay restart commands or kill processes while active work is draining; wait for the service to become active, then verify status again. If a turn is interrupted during the restart, treat its outcome as unknown, re-check the service and port, and continue from the verified state instead of replaying the restart.

7. When the app is installed and the QR is scanned, verify the node after the app completes onboarding; an empty node list before the scan is expected. Use `openclaw nodes status` and `openclaw devices list` after the retry, then correlate the exact pending request before approval.

8. Preserve existing channel policies, auth modes, allowlists, and secrets. Do not broaden access or print credentials to fix pairing.

9. For remote pairing through an existing HTTPS tunnel, verify the public hostname first with `getent ahosts <hostname>` and `curl -k -I https://<hostname>/`. Set `gateway.publicOrigin` to that exact HTTPS origin and set `gateway.trustedProxies` only to the tunnel ingress source CIDR/IP; this is required to pass proxy-attribution checks and prevents spoofed forwarded identity headers. Restart/reload the Gateway through the supported command, then verify `openclaw gateway status` and that the public URL no longer returns `proxy_attribution_required`. Do not point the tunnel at the public IP or expose port 18789 directly; route the tunnel service to the private Gateway address and port.
