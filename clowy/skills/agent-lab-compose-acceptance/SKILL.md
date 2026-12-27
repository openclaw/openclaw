---
name: agent-lab-compose-acceptance
description: Deploy Dify, OpenWebUI, AnythingLLM as isolated Compose stacks on a lab VM and prove trigger+readback via their APIs; handle auth quirks and offline models.
---

# Self-hosted agent platform deployment and API acceptance

Goal: each platform as its own Compose project (own network + named volumes, shared external edge network, only the reverse proxy publishes ports), with a documented trigger+readback per product. Success = recorded response wording per product; when the model backend is unreachable, a documented clean error counts as an open point — never fabricate answers.

## Isolation and proxy

- Per-product directory with compose.yaml; networks: own bridge plus external `edge`; no `ports:` on app services; the proxy (Caddy) publishes 80/443 only with host-based vhosts. Test with `curl -H "Host: <vhost>"` against the VM IP.
- A Caddyfile with `admin off` cannot use `caddy reload` (admin API refused) — restart the proxy container to apply changes.
- LAN TLS without public DNS: use a wildcard site `*.agent.lab { tls internal … }` plus a `:80 { redir https://{host}{uri} 308 }` block; a catch-all `:443` site with `tls internal` fails the handshake (TLS alert internal error) because the internal issuer has no hostname to certify. Export the internal CA root from the proxy container (`/data/caddy/pki/authorities/local/root.crt`) for client trust stores, and restrict the 443 firewall rule to the LAN subnet.
- Vendor compose files (e.g. Dify): keep the vendor file and adapt via `docker-compose.override.yaml` (`ports: !reset []`, attach the proxy-facing service to `edge`).

## Dify

- Full stack from langgenius/dify `docker/` (sparse clone). Set `DIFY_AGENT_LOCAL_SANDBOX_AUTH_TOKEN` in `.env`, otherwise agent_backend/local_sandbox crashloop with "auth token is required".
- Initialize admin: `POST /console/api/setup {email,name,password}` (plaintext).
- Console login: the password must be **Base64-encoded plaintext** (FieldEncryption is base64 obfuscation, not RSA). Tokens arrive as HttpOnly cookies and the body `data` is null — use a cookie jar for console calls (send X-CSRF-Token from the csrf cookie on mutations).
- Acceptance without an external model: create an `advanced-chat` app, draft graph start→answer (static text), publish, create an app API key, then `POST /v1/chat-messages` with `response_mode:"blocking"`; the answer text is the readback.
- Backup hook: `docker exec <db-container> pg_dump -U postgres -d dify` into the dump dir before borg create.

## OpenWebUI

- First signup becomes admin; API key via `POST /api/v1/auths/api_key` with the Bearer session token.
- Key creation is gated by DB-persisted config `auth.enable_api_keys`; env `ENABLE_API_KEYS` only seeds first boot. On "API key creation is not allowed in the environment": update the key/value table in `/app/backend/data/webui.db` (`UPDATE config SET value='true' WHERE key='auth.enable_api_keys'`) and restart the container.
- `POST /api/v1/auths/admin/config` can 401 ("Invalid authentication request") under the reauthentication policy even with a valid Bearer token — the DB path is the reliable fix.
- With an unreachable Ollama backend, `/api/chat/completions` returns clean `{"detail":"Model not found"}` — document as open point.

## AnythingLLM (Docker)

- Multi-user: `POST /api/system/enable-multi-user {username,password}`; session via `POST /api/request-token`; API key via `POST /api/admin/generate-api-key` — the secret is at `.apiKey.secret` (an object, not a string).
- Env changes via `POST /api/system/update-env` use camelCase aliases (`OllamaLLMBasePath`→OLLAMA_BASE_PATH, `OllamaLLMModelPref`→OLLAMA_MODEL_PREF); raw env names are silently ignored. `embeddedLemonade` is not a valid docker provider.
- Workspace `POST /api/v1/workspace/new`, chat `POST /api/v1/workspace/{slug}/chat`; an unreachable Ollama yields a clean abort error — document it.

## FastGPT (v4.18.x)

- Console auth: header `token` holding the session token (or cookie). Headless root login without UI/captcha: set the root password in Mongo as **plain sha256** of the password (hashStr is not salted), and satisfy the preLoginCode check by inserting a Mongo `tmp_datas` doc `{dataId:"verification:v1:login:password-root", data:{preLoginCode}, expireAt:<future>}`; then `POST /api/support/user/account/loginByPassword` with that code. Store password/session under /root/.secrets (0600).
- Models: `POST /api/core/ai/model/create` with `{channelType:"system", modelData:{...}}`; for Ollama use the OpenAI-compatible `requestUrl` ending `/v1/chat/completions`. Duplicate modelId returns "Model ID already exists" — check state before retrying.
- App + key: `POST /api/core/app/create` (accepts nodes/edges at creation), key via `POST /api/support/openapi/create {name,type:"app",appId}` — the key is the string in `.data`.
- API contract traps (zod errors are the tell): `POST /api/core/app/update?appId=<id>` takes **appId in the query** and only basic fields (name/avatar/type/intro/parentId) — nodes/edges in the body fail with `expected never`. Workflow save/publish is `POST /api/core/app/version/publish?appId=<id>` (appId again in query; body appId alone fails `expected string`), body `{nodes, edges, versionName, isPublish:true}`.
- A Simple app created without nodes has an empty workflow, and `/api/v1/chat/completions` then **hangs** (no HTTP response for minutes) instead of erroring. Before chat acceptance, ensure a published workflow: an aiChat/chatNode with inputs model, aiChatTemperature, aiChatMaxToken, aiChatIsResponseText, aiSystemPrompt, history, and userChatInput referencing `["workflowStart","userChatInput"]`, plus edge workflowStart→node with handles `<nodeId>-source-right` / `<nodeId>-target-left`. The start node is NOT implicit: publish rejects the edge with "Workflow edge references a missing node" unless the body includes an explicit `workflowStart` node (flowNodeType `workflowStart`, isEntry:true, input userChatInput, static outputs userChatInput + userFiles). Every node input needs a `label` string or zod rejects it. Set app type `advanced` via the basic update when supplying nodes.
- When zod errors or templates are unclear, read the real source from the container: `.next/server/chunks/**/*.map` files contain `sourcesContent` (e.g. `SimpleApp/utils.ts` aiChatTemplate, api route schemas) — grep them with a small node script instead of guessing payloads.

## Model backend reachability and switching

- Deploy anyway, point provider config at the intended backend, and record the clean error as an open point. Never modify the external model host.
- Switching backends later: OpenWebUI persists the URL in the config DB key `ollama.base_urls` (a JSON array) which overrides env `OLLAMA_BASE_URL` after first boot. A stale value shows as connect attempts to the old host in logs, empty `/api/models` and "Model not found" even though the container can curl the new backend; update the key with a JSON-encoded array and restart. The config table is key/value (`PRAGMA table_info(config)`), not id/data. AnythingLLM switches via the update-env camelCase aliases. Dify registers provider+model via the console API with the cookie session. On Dify 1.21+ model providers are plugins: if `plugin/list` is empty, install the provider plugin first (`POST …/plugin/install/marketplace` with the full `org/name:version@sha256` identifier from the marketplace versions endpoint — without the checksum the download 400s; poll `plugin/tasks/{id}`). The legacy `POST …/model-providers/ollama/models` then only handles load-balancing/credential switches and returns success without persisting; create custom models via `POST …/model-providers/langgenius/ollama/ollama/models/credentials` `{model, model_type, name, credentials:{base_url, mode, context_size, max_tokens, vision_support}}` — vision_support options are "true"/"false" (not no_support), and the workflow LLM node's model.provider must be the full plugin ID `langgenius/ollama/ollama`. Draft saves reject `environment_variables` in the body, and console GETs also need the X-CSRF-Token header (401 "CSRF token missing" otherwise).
- If the intended backend is your own loopback-bound Ollama on the gateway host and root is unavailable (sudo password, polkit auth, elevated disabled), expose it root-free: an allowlist TCP proxy as a systemd **user** unit (Restart=always, self-linger if permitted) binding the LAN IP:port and forwarding to 127.0.0.1:port, accepting only the lab VM source IP. Verify allow from the VM and deny from another LAN host; leave system units and firewalls untouched and note the root-native alternative (system drop-in OLLAMA_HOST + source-restricted firewall) for the owner.
- Prefer a small model (~2B) for lab readbacks on a shared host; record load before/after and note any disturbance instead of tuning the host. Thinking models (e.g. qwen3.x on Ollama /v1) spend max_tokens on the think block before any content: a 512-token budget yields intermittent empty `message.content` behind HTTP 200, while ≥2048 (or thinking disabled) returns stable non-empty answers — verify several consecutive calls, not one.

## Node-RED (headless flow authoring)

- Deploy through the admin API: GET /flows, append the new tab/nodes, POST /flows with header `Node-RED-Deployment-Type: full` so existing flows survive; verify with GET /flows and curl each http-in endpoint. A per-node PUT /flow/<id> can 404 on some builds — redeploy the full set instead.
- The function-node sandbox has no `process` (ReferenceError at runtime). Source runtime facts from the admin API instead: GET /diagnostics exposes nodejs.version and os.uptime, GET /flows the node/tab counts; for flow uptime store Date.now() in flow context from an inject node with once:true.
- An http request node with method "use" and an empty url needs msg.url set by an upstream node; without it the node logs "No url specified" and the http-in chain never answers (client times out with no response). Set a fixed url on the node when the target is constant.
- Wire a catch node scoped to the LLM chain into the same http response node so backend failures return a clean error JSON instead of hanging.
- Layout-only changes: set x/y per node (rows share one y, ~180-200 x spacing, http-in left and http-response right, catch/inject groups on separate rows below), keep every other field identical, redeploy full, and re-curl the endpoints afterwards to prove unchanged function.
- Render proof of the editor (or any LAN web UI with an internal CA and LAN-only DNS): the managed browser on the gateway host cannot resolve LAN-only hostnames, so use a per-process headless Chromium — require playwright-core from the OpenClaw install's node_modules, launch the cached Playwright chromium with --no-proxy-server --ignore-certificate-errors --host-resolver-rules="MAP *.<domain> <vm-ip>", navigate with waitUntil domcontentloaded plus explicit waits, and screenshot per tab. chrome-headless-shell's --screenshot/--virtual-time-budget flags hang on WebSocket-heavy editors such as Node-RED; switch Node-RED tabs via RED.workspaces.show('<tabId>') because URL-hash navigation and tab clicks are unreliable, and prefer compact coordinates over editor zoom APIs (RED.view.zoom had no effect). Inspect the PNG with view_image before claiming the layout is clean.

## Lab VM hygiene

- Reused IP with a changed SSH host key: verify the presenter's MAC equals the `qm config <id>` net0 MAC via `ip neigh` before `ssh-keygen -R`.
- Proxmox hosts may lack jq — parse pvesh JSON with python3.
- Keep secrets root-only (0600) in the guest. Vault writes that return output-schema validation errors may still have side effects — check state before retrying.
- Backups: dump script (pg/sqlite) → borg create (repokey, passphrase root-only) → cron; PBS vzdump job per VM (snapshot+zstd, guest-agent fs-freeze); note overlap with existing all-guests jobs.
- n8n provisioning/acceptance: use skill n8n-headless-provisioning.
