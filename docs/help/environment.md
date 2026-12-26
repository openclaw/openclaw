---
summary: "Where OpenClaw loads environment variables and the precedence order"
read_when:
  - You need to know which env vars are loaded, and in what order
  - You are debugging missing API keys in the Gateway
  - You are documenting provider auth or deployment environments
title: "Environment variables"
---

OpenClaw reads environment variables from several sources. A source never overrides a value that is already set. The one exception is a systemd service installed by OpenClaw: the global `.env` can update values that OpenClaw itself put there.

During systemd startup, the Gateway preserves managed variables from trusted
dotenv files and those referenced by configuration or auth profiles. These
include `EnvironmentFile=` values referenced through `${VAR}` or `$VAR` in
`$include` files and shared or per-agent API key and token SecretRefs.

After configuration and state selection, the Gateway removes other managed
values. PostgreSQL cleanup waits for activation and database admission.
Incomplete preparation or isolated stores defer cleanup. Read-only inspection
preserves inherited values and warns to run `openclaw doctor --fix` for
unreadable profiles. Admission, reader-close, or snapshot cleanup failures
can stop startup. Dev reset skips inspection. Service files and update
records stay unchanged.

## Precedence (highest to lowest)

1. **Process environment**, from the shell or service that started the Gateway.
2. **`.env` in the current working directory.** OpenClaw ignores [provider credentials and protected keys](#provider-credentials-and-workspace-env) in this file.
3. **Global `.env`** at `$OPENCLAW_STATE_DIR/.env`, normally `~/.openclaw/.env`. Recommended for provider API keys.
4. **Config `env` block** in `~/.openclaw/openclaw.json`.
5. **Login-shell import**, if enabled with `env.shellEnv.enabled` or `OPENCLAW_LOAD_SHELL_ENV=1`.

On Ubuntu with the default state directory, OpenClaw also reads `~/.config/openclaw/gateway.env` after the global `.env`. If the two disagree, it keeps `~/.openclaw/.env` and prints a warning.

## Supported operator-facing variables

These variables are supported. Other `OPENCLAW_*` variables are internal and may disappear without notice.

<a id="path-related-env-vars" />

### Paths and instances

| Variable                  | Purpose                                                                                                            |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `OPENCLAW_HOME`           | Home directory for OpenClaw's default paths. See [below](#openclaw_home).                                          |
| `OPENCLAW_STATE_DIR`      | State directory (default `~/.openclaw`).                                                                           |
| `OPENCLAW_CONFIG_PATH`    | Config file (default `~/.openclaw/openclaw.json`).                                                                 |
| `OPENCLAW_WORKSPACE_DIR`  | Default agent workspace. Must be an absolute path; `~` is not expanded.                                            |
| `OPENCLAW_PROFILE`        | Named profile. It uses `~/.openclaw-<profile>` for state and config.                                               |
| `OPENCLAW_GIT_DIR`        | Source checkout used by development-channel updates.                                                               |
| `OPENCLAW_INCLUDE_ROOTS`  | Path list of extra directories that `$include` may read. By default, `$include` stays inside the config directory. |
| `OPENCLAW_SQLITE_LIBRARY` | SQLite library for [Bun on macOS](/install/bun#sqlite-library-selection).                                          |

`OPENCLAW_STATE_DIR` and `OPENCLAW_CONFIG_PATH` win over the profile's defaults and accept `~` paths. For `--profile`, see [Global flags](/cli#global-flags). To move a running Gateway to another home, profile, or state directory, stop it and start it with the new environment.

#### `OPENCLAW_HOME`

`OPENCLAW_HOME` replaces the system home directory for OpenClaw's default paths: state, config, agents, credentials, onboarding workspace, and the default dev checkout. It accepts `~` paths. This is useful for a dedicated service user.

**Precedence:** `OPENCLAW_HOME` > `$HOME` > `USERPROFILE` > Termux `PREFIX` home on Android > the OS home directory. `OPENCLAW_STATE_DIR`, `OPENCLAW_CONFIG_PATH`, and `OPENCLAW_GIT_DIR` still win over it.

Service commands treat a changed home as isolated state, so they do not manage the account's Gateway service. For a second service, use the normal home and a named profile. The node service is different: `openclaw node install` saves `OPENCLAW_HOME` for it. If your shell uses a different state directory than the installed node, reinstalling stops without changing the service, because the node would lose its pairing. To switch anyway, run `openclaw node uninstall`, then `openclaw node install`. Pair a node from that shell first if it has none. If the Gateway uses Cloudflare Access, also set its variables in that shell before you uninstall.

**Example** (macOS LaunchDaemon):

```xml
<key>EnvironmentVariables</key>
<dict>
  <key>OPENCLAW_HOME</key>
  <string>/Users/user</string>
</dict>
```

### Temporary compile cache

OpenClaw stores compiled code under `node-compile-cache/openclaw` in the OS temporary directory. It removes old files automatically, keeping the cache near 512 MiB and files for up to seven days.

- Leave `NODE_COMPILE_CACHE` unset for the Gateway service. If earlier tuning added it, follow the [update recovery steps](/install/updating#startup-tuning-blocks-updates).
- To move the cache for one CLI command, set `NODE_COMPILE_CACHE` in your shell. OpenClaw then uses `NODE_COMPILE_CACHE/openclaw/<version>/<build>`.
- Set `NODE_DISABLE_COMPILE_CACHE` to turn caching off.
- On Windows, OpenClaw skips cache paths longer than 200 characters and logs a warning.

`NODE_COMPILE_CACHE`, `TMPDIR`, `TMP`, and `TEMP` are ignored in workspace `.env` files.

### Gateway and authentication

| Variable                                  | Purpose                                                                                                                                                                                                                  |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `OPENCLAW_GATEWAY_URL`                    | Override the remote Gateway URL used by clients.                                                                                                                                                                         |
| `OPENCLAW_GATEWAY_PORT`                   | Override the local Gateway port.                                                                                                                                                                                         |
| `OPENCLAW_GATEWAY_TOKEN`                  | Supply token authentication for Gateway servers and clients.                                                                                                                                                             |
| `OPENCLAW_GATEWAY_PASSWORD`               | Supply password authentication for Gateway servers and clients.                                                                                                                                                          |
| `OPENCLAW_MAX_PREAUTH_CONNECTIONS_PER_IP` | Cap outstanding unauthenticated WebSocket connections per resolved client IP (default `128`; positive integer). See [pre-auth connection limits](/gateway/security/rate-limiting#unauthenticated-websocket-connections). |

### Provider credentials

Core and bundled provider plugins recognize the following credential and provider-selection variables. Prefer each provider's config or SecretRef fields when you need scoped credentials rather than one process-wide value.

`ABLITERATION_API_KEY`, `ABLIT_KEY`, `AI_GATEWAY_API_KEY`, `ANTHROPIC_ADMIN_API_KEY`, `ANTHROPIC_ADMIN_KEY`, `ANTHROPIC_API_KEY`, `ANTHROPIC_OAUTH_TOKEN`, `ARCEEAI_API_KEY`, `AZURE_OPENAI_API_KEY`, `AZURE_SPEECH_API_KEY`, `AZURE_SPEECH_KEY`, `AZURE_SPEECH_REGION`, `BASETEN_API_KEY`, `BRAVE_API_KEY`, `BYTEPLUS_API_KEY`, `BYTEPLUS_SEED_SPEECH_API_KEY`, `CEREBRAS_API_KEY`, `CHUTES_API_KEY`, `CHUTES_OAUTH_TOKEN`, `CLAWROUTER_API_KEY`, `CLOUDFLARE_AI_GATEWAY_API_KEY`, `CODEX_API_KEY`, `COHERE_API_KEY`, `COMFY_API_KEY`, `COMFY_CLOUD_API_KEY`, `COPILOT_GITHUB_TOKEN`, `DASHSCOPE_API_KEY`, `DEEPGRAM_API_KEY`, `DEEPINFRA_API_KEY`, `DEEPSEEK_API_KEY`, `ELEVENLABS_API_KEY`, `EXA_API_KEY`, `FAL_API_KEY`, `FAL_KEY`, `FEATHERLESS_API_KEY`, `FIRECRAWL_API_KEY`, `FIREWORKS_API_KEY`, `FISH_API_KEY`, `FISH_AUDIO_API_KEY`, `GCLOUD_PROJECT`, `GEMINI_API_KEY`, `GMI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_API_KEY`, `GOOGLE_CLOUD_LOCATION`, `GOOGLE_CLOUD_PROJECT`, `GRADIUM_API_KEY`, `GROQ_API_KEY`, `HF_TOKEN`, `HUGGINGFACE_HUB_TOKEN`, `INWORLD_API_KEY`, `KILOCODE_API_KEY`, `KIMICODE_API_KEY`, `KIMI_API_KEY`, `LITELLM_API_KEY`, `LLAMA_SERVER_API_KEY`, `LM_API_TOKEN`, `LONGCAT_API_KEY`, `MINIMAX_API_KEY`, `MINIMAX_CODE_PLAN_KEY`, `MINIMAX_CODING_API_KEY`, `MINIMAX_OAUTH_TOKEN`, `MISTRAL_API_KEY`, `MODELSTUDIO_API_KEY`, `MODEL_API_KEY`, `MOONSHOT_API_KEY`, `NOVITA_API_KEY`, `NVIDIA_API_KEY`, `OLLAMA_API_KEY`, `OPENAI_ADMIN_KEY`, `OPENAI_API_KEY`, `OPENCODE_API_KEY`, `OPENCODE_ZEN_API_KEY`, `OPENROUTER_API_KEY`, `PARALLEL_API_KEY`, `PERPLEXITY_API_KEY`, `PIXVERSE_API_KEY`, `QIANFAN_API_KEY`, `QWEN_API_KEY`, `QWEN_TOKEN_PLAN_API_KEY`, `RUNWAYML_API_SECRET`, `RUNWAY_API_KEY`, `SENSEAUDIO_API_KEY`, `SGLANG_API_KEY`, `SPEECH_KEY`, `SPEECH_REGION`, `STENCIL_API_KEY`, `STEPFUN_API_KEY`, `SYNTHETIC_API_KEY`, `TAVILY_API_KEY`, `TOGETHER_API_KEY`, `TOKENHUB_API_KEY`, `TOKENPLAN_API_KEY`, `VENICE_API_KEY`, `VLLM_API_KEY`, `VOLCANO_ENGINE_API_KEY`, `VOLCENGINE_TTS_API_KEY`, `VOLCENGINE_TTS_APPID`, `VOLCENGINE_TTS_TOKEN`, `VOYAGE_API_KEY`, `VYDRA_API_KEY`, `XAI_API_KEY`, `XIAOMI_API_KEY`, `XIAOMI_TOKEN_PLAN_API_KEY`, `XI_API_KEY`, `ZAI_API_KEY`, and `Z_AI_API_KEY`.

Third-party plugins can add their own credential variables. See the plugin's documentation.

<a id="logging" />

### Logging and diagnostics

| Variable                             | Purpose                                                                                                                                                      |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `OPENCLAW_LOG_LEVEL`                 | Log level for file and console, such as `debug` or `trace`. Wins over `logging.level` and `logging.consoleLevel`. Invalid values are ignored with a warning. |
| `OPENCLAW_DEBUG_MODEL_TRANSPORT`     | Log model request and response timing at `info` level.                                                                                                       |
| `OPENCLAW_DEBUG_MODEL_PAYLOAD`       | Log model request details: `summary`, `tools`, or `full-redacted`. The last two include tool names. None includes prompts, messages, or tool content.        |
| `OPENCLAW_DEBUG_SSE`                 | Log streaming timing: `events` or `peek`. Neither logs event bodies.                                                                                         |
| `OPENCLAW_DEBUG_CODE_MODE`           | Log which tools code mode shows to the model.                                                                                                                |
| `OPENCLAW_DIAGNOSTICS`               | Enable [diagnostics flags](/diagnostics/flags), or turn all of them off with `0`.                                                                            |
| `OPENCLAW_DIAGNOSTICS_TIMELINE_PATH` | JSONL file for [timeline diagnostics](/diagnostics/flags#timeline-artifacts).                                                                                |
| `OPENCLAW_DIAGNOSTICS_EVENT_LOOP`    | Add event-loop samples to the timeline.                                                                                                                      |

<a id="agent-helper-tool-downloads" />
<a id="ui-env-vars" />
<a id="exec-shell-snapshots" />

### Feature and runtime toggles

| Variable                                | Purpose                                                                                                  |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `OPENCLAW_CONFIG_READONLY`              | Set to `1` for [externally managed immutable config](/cli/config#externally-managed-config).             |
| `OPENCLAW_CONFIG_READONLY_NOTICE`       | Customize the read-only configuration banner in the [Control UI](/web/control-ui).                       |
| `OPENCLAW_GATEWAY_RESTART_RESUME_SCOPE` | Token from your supervisor; [restart](/gateway/restart-recovery) resumes work only under the same token. |
| `OPENCLAW_LOAD_SHELL_ENV`               | Import missing expected variables from the login shell. See [Shell env import](#shell-env-import).       |
| `OPENCLAW_SHELL_ENV_TIMEOUT_MS`         | Login-shell import timeout (default `15000`).                                                            |
| `OPENCLAW_EXEC_SHELL_SNAPSHOT`          | Set to `0` to stop `exec` from reading your bash or zsh startup environment. Not used on Windows.        |
| `OPENCLAW_OFFLINE`                      | Set to `1` to never download the `fd` and `ripgrep` helpers. Installed copies still work.                |
| `OPENCLAW_BROWSER_HEADLESS`             | Force managed browser launches headed (`0`) or headless (`1`).                                           |
| `OPENCLAW_DISABLE_BONJOUR`              | Force Bonjour advertising on (`0`) or off (`1`).                                                         |
| `OPENCLAW_NO_AUTO_UPDATE`               | Disable automatic update checks, applies, and Gateway update telemetry with `1`.                         |
| `OPENCLAW_ALLOW_INSECURE_PRIVATE_WS`    | Allow trusted private-DNS `ws://` connections as a break-glass override.                                 |
| `OPENCLAW_ALLOW_MULTI_GATEWAY`          | Ignored. Each Gateway needs its own state directory, config file and port.                               |
| `OPENCLAW_SKIP_CHANNELS`                | Start the Gateway without channel transports for troubleshooting.                                        |
| `OPENCLAW_THEME`                        | Force the TUI palette to `light` or `dark`. Otherwise the TUI uses `COLORFGBG` if your terminal sets it. |

See [Telemetry controls](/gateway/telemetry#telemetry-controls) for what `OPENCLAW_NO_AUTO_UPDATE` covers.

For bundled plugin development, `OPENCLAW_DEV_RELOAD_BUNDLED_PLUGINS=1` lets `openclaw plugins reload` load your edits. See [Reload edited bundled code](/cli/plugins/uninstall-and-update#development-reload-edited-bundled-code).

### Filesystem observation

OpenClaw watches files for config reload, Memory indexing, and skills. If changes are missed, for example in Docker or a virtual machine, switch to polling:

| Variable              | Value                         | Behavior                                                                   |
| --------------------- | ----------------------------- | -------------------------------------------------------------------------- |
| `CHOKIDAR_USEPOLLING` | Unset, `false`, `0`, or empty | Use native file events, with polling as the fallback.                      |
| `CHOKIDAR_USEPOLLING` | Any other value               | Always poll.                                                               |
| `CHOKIDAR_INTERVAL`   | Milliseconds, `20` or more    | Polling interval. Default `100` for config, `30000` for Memory and skills. |

Memory cannot watch very large trees, or trees beyond the system's file-watch limit. It then refreshes when you search instead.

## ClawHub install telemetry

When you are signed in to ClawHub, OpenClaw reports the skills and plugins that you install from it. See [ClawHub telemetry](/clawhub/telemetry) for what is sent and what is never included.

| Variable                    | Purpose                                                             |
| --------------------------- | ------------------------------------------------------------------- |
| `CLAWHUB_DISABLE_TELEMETRY` | Disable ClawHub install reporting with `1`, `true`, `yes`, or `on`. |

This also removes the analytics label from plugin searches in the Control UI and the label that says where a plugin install started. That label is sent even when you are not signed in. See [Telemetry controls](/gateway/telemetry#telemetry-controls). The older name `CLAWDHUB_DISABLE_TELEMETRY` still works.

## uv package links

OpenClaw ignores `UV_FIND_LINKS` in the workspace `.env`. If you rely on a local wheel directory or another package source, set `UV_FIND_LINKS` in the shell that starts OpenClaw or in the trusted global `.env` before restarting. Otherwise, uv may use a different source or fail to find a package.

## Yarn registry settings

OpenClaw ignores `YARN_REGISTRY`, `YARN_NPM_REGISTRY_SERVER`, `YARN_NPM_AUTH_TOKEN`, and `YARN_NPM_AUTH_IDENT` in workspace `.env` files. If you use a private registry, set them in the process environment or in the global `.env`, then restart OpenClaw. Otherwise Yarn may use its default registry or fail to authenticate.

## Provider credentials and workspace `.env`

Do not keep provider API keys in a workspace `.env`. OpenClaw does not trust that file and ignores these keys in it:

- Every known provider credential, such as `GEMINI_API_KEY` or `BRAVE_API_KEY`.
- `AZURE_OPENAI_RESOURCE_NAME`.
- Any key ending in `_API_HOST`, `_BASE_URL`, `_ENDPOINT`, or `_HOMESERVER`.
- Any key starting with `OPENCLAW_`, `CLAWHUB_`, `ANTHROPIC_API_KEY_`, or `OPENAI_API_KEY_`.

Put them in any of the other [sources](#precedence-highest-to-lowest) instead. A workspace `.env` can still hold ordinary project variables.

Set `AZURE_OPENAI_RESOURCE_NAME` to a single DNS label, such as `my-resource`. For a custom endpoint, use `AZURE_OPENAI_BASE_URL` or model configuration.

See [Workspace `.env` files](/gateway/security/secrets-and-storage#workspace-env-files) for the security rationale.

Set `DOCKER_CONFIG` in the Gateway launcher environment, the global `.env`, or
`env.vars` to choose a Docker client configuration directory. OpenClaw keeps
existing service settings across reinstalls. Workspace `.env` files and
per-command host exec overrides cannot set `DOCKER_CONFIG`.

## Config `env` block

Set variables under `env.vars`. They apply only when not already set:

```json5
{
  env: {
    vars: {
      OPENROUTER_API_KEY: "sk-or-...",
      GROQ_API_KEY: "gsk-...",
    },
  },
}
```

Values are plain strings. The block does not support `file:...` values or SecretRefs. To read a key from a file, use a SecretRef on the credential field:

```json5
{
  secrets: {
    providers: {
      xai_key_file: {
        source: "file",
        path: "~/.openclaw/secrets/xai-api-key.txt",
        mode: "singleValue",
      },
    },
  },
  models: {
    providers: {
      xai: {
        apiKey: { source: "file", provider: "xai_key_file", id: "value" },
      },
    },
  },
}
```

See [Secrets Management](/gateway/secrets) and the
[SecretRef credential surface](/reference/secretref-credential-surface) for
supported fields.

## Shell env import

`env.shellEnv` runs your login shell and imports only **missing** expected keys. The timeout defaults to `15000`:

```json5
{
  env: {
    shellEnv: {
      enabled: true,
      timeoutMs: 15000,
    },
  },
}
```

Bash runs as an interactive login shell (`bash -lic`). Other shells run as noninteractive login shells (`-l -c`). Keep your startup files quiet and fast, because their output, delays, or errors can affect OpenClaw startup.

## Runtime-injected env vars

OpenClaw sets these markers in the processes it starts, so your shell profile can check for them:

- `OPENCLAW_SHELL=exec`: set for commands run through the `exec` tool.
- `OPENCLAW_SHELL=acp-client`: set for the bridge process of `openclaw acp client`.
- `OPENCLAW_SHELL=tui-local`: set for local TUI `!` shell commands.
- `OPENCLAW_CLI=1`: set for child processes spawned by the CLI entry point.

## Env var substitution in config

Reference an environment variable in any config string with `${VAR_NAME}`. This also works in `$include` files:

```json5
{
  models: {
    providers: {
      "vercel-ai-gateway": {
        apiKey: "${AI_GATEWAY_API_KEY}",
      },
    },
  },
}
```

A missing or empty variable stays as `${VAR_NAME}` and logs a warning. Write `$${VAR_NAME}` for the literal text. See [Env var substitution](/gateway/config-secrets-env#env-var-substitution).

`.env` files do **not** expand variables: `OPENCLAW_WORKSPACE_DIR=${XDG_CONFIG_HOME}/workspace` stays literal. Write full absolute paths there.

Docker Compose follows its own [interpolation rules](https://docs.docker.com/compose/how-tos/environment-variables/variable-interpolation/). In the bundled `docker-compose.yml`, `OPENCLAW_WORKSPACE_DIR` in the project `.env` selects the host directory to mount. Inside the container, the workspace is always `/home/node/.openclaw/workspace`.

## Secret refs vs `${ENV}` strings

For fields that accept secrets, you can use a SecretRef instead: `{ source: "env", provider: "default", id: "VAR" }`. See [Secrets Management](/gateway/secrets) and the [supported fields](/reference/secretref-credential-surface).

## nvm users: web_fetch TLS failures

With Node.js from **nvm**, `web_fetch` can fail with `"fetch failed"` on most HTTPS sites, because nvm's CA certificates can be outdated.

On Linux, OpenClaw detects nvm and sets `NODE_EXTRA_CA_CERTS` for the CLI and for services installed with `openclaw gateway install`. If you start `node ...` directly, set it yourself:

```bash
export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
openclaw gateway run
```

Setting it only in `~/.openclaw/.env` does not work, because Node reads it at startup.

## Legacy environment variables

OpenClaw ignores variables with the old `CLAWDBOT_*` and `MOLTBOT_*` prefixes. If any are set, the Gateway logs a deprecation warning (`OPENCLAW_LEGACY_ENV_VARS`) at startup. Replace the prefix with `OPENCLAW_`; for example, `CLAWDBOT_GATEWAY_TOKEN` becomes `OPENCLAW_GATEWAY_TOKEN`.

## Related

- [Gateway configuration](/gateway/configuration)
- [FAQ: env vars and .env loading](/help/faq#env-vars-and-env-loading)
- [Models overview](/concepts/models)
