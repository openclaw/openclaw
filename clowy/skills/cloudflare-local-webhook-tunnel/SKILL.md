---
name: cloudflare-local-webhook-tunnel
description: When exposing a locally hosted GitHub webhook receiver through Cloudflare Tunnel, verify the host, listener and route before configuring and testing ingress.
---

# Cloudflare Tunnel for local webhooks

Expose only the intended local webhook receiver through a named hostname; recognize success only after the hostname reaches that receiver and a signed webhook test is accepted. A hosted Worker URL is not the origin for a separate local receiver.

1. Identify the intended receiver and host from the user's request or repository/service configuration. Inspect its process, service definition, bind address and listening port on that host. Do not infer the port from a framework default or choose an unrelated listener.
2. If the receiver is not running, first inspect the existing checkout and deployment artifacts, then check for locally installed or cached package-manager/runtime dependencies. Distinguish a missing checkout from a dependency-download failure. Inspect the documented start method and determine whether starting it is authorized. Do not point the tunnel at an unverified port or a different service.
3. Inspect the existing cloudflared tunnel and ingress configuration first. Reuse an appropriate tunnel; preserve existing routes and avoid exposing other host ports. If multiple origins remain plausible, ask one focused question.
4. Configure the hostname route to the verified origin, keeping the service bound to loopback where supported. Preserve webhook signature validation and avoid printing credentials or secrets.
5. Verify the tunnel connection, hostname response and webhook delivery at the receiver; distinguish tunnel connectivity from application acceptance. Report the exact public webhook URL and any remaining setup or test gap.
