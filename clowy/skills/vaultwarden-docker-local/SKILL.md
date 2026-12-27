---
name: vaultwarden-docker-local
description: When deploying Vaultwarden in local Docker or wiring a self-hosted Vaultwarden to OpenClaw, build a private HTTPS stack, verify recovery, and scope integration.
---

# Local Vaultwarden Docker deployment

1. Inspect the Docker host before deployment, because ports, existing services, and backup policy must not be overwritten.
   - Record `docker ps --format '{{.Names}} {{.Image}} {{.Ports}}'`, `systemctl is-active docker && systemctl is-enabled docker`, candidate listener ports with `ss -lnt`, and configured backup sources without printing secret values.
   - Choose a new stack directory and unused LAN endpoint; keep any existing Vaultwarden instance separate until migration is explicitly planned.

2. Deploy a pinned Vaultwarden image with persistent storage and no direct plaintext LAN listener, because database files must survive container replacement and credentials must not traverse the LAN in HTTP.
   - Store Compose, proxy configuration, data, and CA state under the stack directory; bind the Vaultwarden backend only inside a private Docker network.
   - Set `SIGNUPS_ALLOWED=false` by default. If the owner requests initial account creation, temporarily enable registration only in this stack and switch it off again immediately after confirmation.
   - Pin images by digest after resolving and verifying the selected versions; retain `restart: unless-stopped` when Docker is enabled at boot.

3. Terminate TLS at a local reverse proxy and bind its published port to the intended LAN interface only, because browser/mobile clients reject plaintext endpoints.
   - For a private IP endpoint with no local DNS, configure Caddy `default_sni <LAN-IP>` and issue a local certificate for that IP; publish only the HTTPS port and route to the backend over the private Docker network.
   - Extract only the public CA root certificate from the proxy's persistent data. Install/trust it on each client through that device's normal certificate UI; do not distribute the CA private key.
   - Verify on the host with `curl --cacert ROOT_CA https://LAN-IP:PORT/alive` and `curl --cacert ROOT_CA -o /dev/null -w '%{http_code}' https://LAN-IP:PORT/`. On Android, ensure the CA is trusted and verify the client URL is HTTPS before declaring end-to-end access.

4. Prove backup coverage before calling the instance production-ready, because persistent bind mounts are not necessarily in an existing backup source list.
   - Inspect the active backup script/source patterns and prove both Vaultwarden data and proxy TLS/CA state are included; mask backup credentials and repository secrets.
   - Use the existing approved backup mechanism; perform an isolated restore into a scratch path and verify the restored database opens and the proxy CA/certificate can be recovered. Never overwrite production during this test.
   - Report backup encryption status and any restore gaps plainly.

5. Configure OpenClaw only after the new account and HTTPS endpoint work, because existing credentials belong to the previous server.
   - Inspect the active plugin's tools and schema first; do not describe a single-item getter as full-vault access.
   - Create the new account's API credentials in its own settings, save email, API client ID/secret, and master password through masked SecretRefs, then update the plugin endpoint and its SecretRef bindings through supported config tooling. Do not read or copy old secret values into the new connection.
   - If the endpoint uses a private CA, scope `NODE_EXTRA_CA_CERTS=<public-root-ca.pem>` to the plugin's CLI process rather than disabling TLS verification globally.
   - Before reload, inspect the plugin's declared tools; if reload returns `PLUGIN_CAPABILITY_CONSENT_REQUIRED`, review the exact widened capabilities and retry once with the returned review token. After reload, verify the active version and tool declarations, then confirm the current conversation exposes the new tool before claiming it is callable.
   - Test with a benign named login, discard secret-bearing results, and scan logs/temp files for leaks. Preserve the old endpoint/config backup until the new path is verified.
   - If plugin tools return output-schema validation errors, treat the outcome as unconfirmed, not failed: a write may already have succeeded, so verify inventory before retrying to avoid duplicates. For read-only inventory proof, run the plugin's bundled `@bitwarden/cli` (`node_modules/.bin/bw`) with a fresh `BITWARDENCLI_APPDATA_DIR`: subprocess env secret injection yields opaque `oc-sent-v2` sentinels, not values, so read the real email/client ID/secret/master password from the gateway secret store (`~/.openclaw/state/openclaw.sqlite`, table `secret_store_entries`) without printing them; strip `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` (bw's node-fetch ignores `NO_PROXY` and dies with CONNECT 403 through the sandbox egress proxy), set `NODE_EXTRA_CA_CERTS` to the stack root CA, then `config server`, `login --apikey` (personal `user.*` keys only — bw rejects organization API keys), `unlock --passwordenv <VAR> --raw`, `sync`, `list items` for decrypted names. Cipher names in `db.sqlite3` are encrypted, so a direct DB read proves counts and timestamps only, not entry names.

6. Document the decision and proof in the existing Obsidian Vaultwarden note, because operation and recovery must be auditable.
   - Record the deployment path, image digests, bind address/port, TLS trust steps, exact backup/restore evidence, plugin capability limits, and unresolved tasks.
   - Never record passwords, API secrets, CA private keys, or vault contents; distinguish a local test instance from a migrated production vault.

## Standing preferences

- Keep self-hosted password-manager ports LAN/VPN-only and prefer HTTPS with a client-trusted certificate.
- Keep production data separate until an explicit migration plan and verified recovery exist.
- Prefer narrow, named-item access for OpenClaw; grant broader access only after stating the capability and risk clearly.
- Preserve data, inspect before changing, back up before edits, and verify every mutation.
