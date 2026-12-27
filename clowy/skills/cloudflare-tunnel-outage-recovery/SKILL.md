---
name: cloudflare-tunnel-outage-recovery
description: When an existing Cloudflare Tunnel hostname fails, trace DNS to the connector, assess shared routes, and verify recovery at the public endpoint.
---

# Recover an existing Cloudflare Tunnel route

1. Request the exact public HTTPS hostname and record the actual Cloudflare error. For 1033, trace the DNS record to the tunnel ID and check its status and active connector count before changing DNS or troubleshooting the origin. A healthy local app or another running cloudflared process does not prove that this tunnel is connected.
2. Inspect the tunnel's ingress and match its connector to the deployment. Check all shared routes and their origin state before starting anything. For a stopped connector, use exit state, logs and companion service timestamps to distinguish a graceful stop from a crash; a SIGTERM alone does not establish why it stopped.
3. If recovery is authorized and the effects on shared routes are acceptable, start the existing connector without editing DNS or ingress. Leave unrelated stopped origins alone. If restarting would restore access to a service that might have been intentionally taken offline, clarify scope before proceeding.
4. Verify the public application health endpoint using the path defined by the running deployment, not an assumed /health path. An application 401 can show that the request reaches the origin but does not prove health or client authentication. Treat a successful public health response as recovery of HTTPS and the health endpoint, not as an authenticated end-to-end test. Report any remaining verification gap.
