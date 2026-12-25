---
summary: "Where OpenClaw loads environment variables and the precedence order"
read_when:
  - You need to know which env vars are loaded, and in what order
  - You are debugging missing API keys in the Gateway
  - You are documenting provider auth or deployment environments
title: "Environment variables"
---

OpenClaw pulls environment variables from multiple sources. The normal rule is **never override existing values**. For an OpenClaw-installed systemd service, the global `.env` may replace only service values that OpenClaw recorded as managed. Operator-owned service values still take precedence.
Workspace `.env` files are a lower-trust source: OpenClaw ignores provider credentials and protected runtime controls from workspace `.env` before applying precedence.

Systemd startup preserves managed process values referenced by config, including
`${VAR}` and `$VAR` SecretRef shorthand in `$include` files. This also covers
values supplied by an operator `EnvironmentFile=`. Managed values absent from
both trusted dotenv files and current config references are removed from the
Gateway process environment.

## Precedence (highest to lowest)

1. **Process environment** (what the Gateway process already has from the parent shell/daemon).
2. **`.env` in the current working directory** (dotenv default). It does not override. OpenClaw ignores provider credentials and protected runtime controls from this file.
3. **Global `.env`** at `~/.openclaw/.env`, also known as `$OPENCLAW_STATE_DIR/.env`. It is recommended for provider API keys. It does not override, except for recorded OpenClaw-managed systemd service values.
4. **Config `env` block** in `~/.openclaw/openclaw.json` (applied only if missing).
5. **Optional login-shell import** (`env.shellEnv.enabled` or `OPENCLAW_LOAD_SHELL_ENV=1`), applied only for missing expected keys.

On fresh Ubuntu installs that use the default state dir, OpenClaw reads `~/.config/openclaw/gateway.env` too. That file is a compatibility fallback after the global `.env`. If both files exist and disagree, OpenClaw keeps `~/.openclaw/.env` and prints a warning.

If the config file is missing entirely, step 4 is skipped. Shell import still runs if enabled.

## Supported operator-facing variables

The variables below are the supported environment contract for operators. Undocumented `OPENCLAW_*` variables are internal implementation details and may disappear without notice.

### Paths and instances

| Variable                  | Purpose                                                                                              |
| ------------------------- | ---------------------------------------------------------------------------------------------------- |
| `OPENCLAW_HOME`           | Override the home directory used for OpenClaw path defaults.                                         |
| `OPENCLAW_STATE_DIR`      | Override the mutable state directory.                                                                |
| `OPENCLAW_CONFIG_PATH`    | Override the active config file path.                                                                |
| `OPENCLAW_WORKSPACE_DIR`  | Override the default agent workspace.                                                                |
| `OPENCLAW_PROFILE`        | Select a named profile and its isolated defaults.                                                    |
| `OPENCLAW_GIT_DIR`        | Override the source checkout used by development-channel updates.                                    |
| `OPENCLAW_INCLUDE_ROOTS`  | Allow `$include` to resolve from additional roots.                                                   |
| `OPENCLAW_SQLITE_LIBRARY` | Override the SQLite library for [Bun on macOS](/install/bun-compatibility#sqlite-library-selection). |

A named `OPENCLAW_PROFILE` uses `~/.openclaw-<profile>` for state and config defaults, even before that profile has a config file. Explicit `OPENCLAW_STATE_DIR` and `OPENCLAW_CONFIG_PATH` values take precedence. An explicit CLI `--profile` selects the requested profile as described in [Global flags](/cli#global-flags).

After startup environment selection, the Gateway pins the default home-based state
directory when the config directory matches it. Named profiles and separate config
directories keep their existing selection behavior. Foreground child restarts
inherit a pinned directory. To select a different home, profile, or state directory, stop the
Gateway and launch it with the new environment.

#### `OPENCLAW_HOME`

When set, `OPENCLAW_HOME` replaces the system home directory (`$HOME` / `os.homedir()`) for internal OpenClaw path defaults. This includes the default state directory, config path, agent directories, credentials, installer onboarding workspace, and the default dev checkout used by `openclaw update --channel dev`.

`OPENCLAW_HOME` does not grant ownership of the OS account's native Gateway service. Gateway service-management commands treat a relocated home as isolated state. Use the OS account home and a named profile when a separate native service identity is required.

The node service is different: `openclaw node install` saves `OPENCLAW_HOME` for it. If your shell uses a different state directory than the installed node, reinstalling stops without changing the service, because the node would lose its pairing. To switch anyway, run `openclaw node uninstall`, then `openclaw node install`. Pair a node from that shell first if it has none. If the Gateway uses Cloudflare Access, also set its variables in that shell before you uninstall.

**Precedence:** `OPENCLAW_HOME` > `$HOME` > `USERPROFILE` > Termux `PREFIX` home fallback on Android > `os.homedir()`

Blank values and the literal strings `undefined` and `null` (after trimming) are treated as unset. CLI home-path display uses `~` in that case; valid overrides use `$OPENCLAW_HOME`.

**Example** (macOS LaunchDaemon):

```xml
<key>EnvironmentVariables</key>
<dict>
  <key>OPENCLAW_HOME</key>
  <string>/Users/user</string>
</dict>
```

`OPENCLAW_HOME` can also be set to a tilde path (e.g. `~/svc`), which gets expanded using the same OS home fallback chain before use.

Explicit path variables such as `OPENCLAW_STATE_DIR`, `OPENCLAW_CONFIG_PATH`, and `OPENCLAW_GIT_DIR` still take precedence. OS-account tasks such as shell startup file detection, package-manager setup, and host `~` expansion may still use the real system home.

### Temporary compile cache

OpenClaw ignores `NODE_COMPILE_CACHE`, `TMPDIR`, `TMP`, and `TEMP` in workspace `.env` files.
To customize these paths for a CLI command, set them in your shell before starting OpenClaw.

Packaged OpenClaw worker caches use `node-compile-cache/openclaw` under the OS
temporary directory by default. If `NODE_COMPILE_CACHE` is inherited, OpenClaw's
worker cache namespace is `NODE_COMPILE_CACHE/openclaw/<version>/<build>`.
Gateway workers and child processes reuse that namespace, including in built
source checkouts. Workers retain their existing flush boundaries on their own
threads. Keep `NODE_COMPILE_CACHE` unset for a launcher-managed Gateway
service; use the [update recovery steps](/install/updating#startup-tuning-blocks-updates)
if earlier tuning added it.

The Gateway main thread normally stays uncached to avoid synchronous cache
flushes delaying its event loop. Outside the launcher, leaving an inherited
active cache can require a startup respawn; `execve` preserves the serving PID.
A launcher-connected process keeps its inherited cache rather than losing its
readiness channel. Node permission mode also retains an already-active caller
cache when it can forbid replacement.

Packaged short-lived CLI commands can opt in through a command-scoped
`NODE_COMPILE_CACHE`; source CLI entrypoints remain uncached. Explicit release
prewarming still populates worker caches. `NODE_DISABLE_COMPILE_CACHE` disables
caching for both the Gateway and its workers.

Release builds use a stable 16-character hash of the build ID. On Windows,
OpenClaw skips cache paths longer than 200 characters with a warning and disables
unsafe inherited caches for child processes, avoiding a Node startup hang.

The compile-cache bootstrap owner starts best-effort maintenance in a detached
process, so cleanup can finish after a short CLI command exits. Node permission
mode skips maintenance because a child process cannot inherit its filesystem
restrictions. Other applications' caches outside the `openclaw` subtree are preserved.

Cleanup streams the combined release caches in bounded passes, evicting the oldest
observed files to target 512 MiB and 4,096 files, and removing bytecode older than
seven days. Each pass visits at most 16,384 entries and stops scheduling filesystem
work after 30 seconds. A filesystem lock serializes cleanup; an abandoned lock
can be reclaimed after five minutes. Only a completed pass advances the hourly
maintenance timestamp. An incomplete pass leaves the next invocation eligible to
continue pruning. These are maintenance targets, not hard disk quotas: concurrent
writes can temporarily exceed them, and a large backlog may need several invocations.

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

Installed third-party plugins may declare additional credential variables in their plugin manifests. Those variables are contracts of the plugin that declares them, not core OpenClaw variables.

### Logging and diagnostics

| Variable                             | Purpose                                                       |
| ------------------------------------ | ------------------------------------------------------------- |
| `OPENCLAW_LOG_LEVEL`                 | Override file and console log levels.                         |
| `OPENCLAW_DEBUG_MODEL_TRANSPORT`     | Enable model transport timing diagnostics.                    |
| `OPENCLAW_DEBUG_MODEL_PAYLOAD`       | Select redacted model payload diagnostics.                    |
| `OPENCLAW_DEBUG_SSE`                 | Select content-free SSE timing diagnostics.                   |
| `OPENCLAW_DEBUG_CODE_MODE`           | Enable code-mode surface diagnostics.                         |
| `OPENCLAW_DIAGNOSTICS`               | Enable named diagnostic flags, or disable all flags with `0`. |
| `OPENCLAW_DIAGNOSTICS_TIMELINE_PATH` | Select the JSONL path for timeline diagnostics.               |
| `OPENCLAW_DIAGNOSTICS_EVENT_LOOP`    | Add event-loop samples to timeline diagnostics.               |

### Feature and runtime toggles

| Variable                                | Purpose                                                                                         |
| --------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `OPENCLAW_CONFIG_READONLY`              | Set to `1` for [externally managed immutable config](/cli/config#externally-managed-config).    |
| `OPENCLAW_CONFIG_READONLY_NOTICE`       | Customize the read-only configuration banner in the [Control UI](/web/control-ui).              |
| `OPENCLAW_GATEWAY_RESTART_RESUME_SCOPE` | Opaque supervisor token; [restart](/gateway/restart-recovery) resume only under the same token. |
| `OPENCLAW_LOAD_SHELL_ENV`               | Import missing expected variables from the login shell.                                         |
| `OPENCLAW_SHELL_ENV_TIMEOUT_MS`         | Set the login-shell import timeout.                                                             |
| `OPENCLAW_EXEC_SHELL_SNAPSHOT`          | Disable exec shell snapshots with `0`.                                                          |
| `OPENCLAW_OFFLINE`                      | Prevent downloads of pinned agent helper binaries.                                              |
| `OPENCLAW_BROWSER_HEADLESS`             | Force managed browser launches headed (`0`) or headless (`1`).                                  |
| `OPENCLAW_DISABLE_BONJOUR`              | Force Bonjour advertising on (`0`) or off (`1`).                                                |
| `OPENCLAW_NO_AUTO_UPDATE`               | Disable automatic update checks, applies, and Gateway update telemetry with `1`.                |
| `OPENCLAW_ALLOW_INSECURE_PRIVATE_WS`    | Allow trusted private-DNS `ws://` connections as a break-glass override.                        |
| `OPENCLAW_ALLOW_MULTI_GATEWAY`          | Allow multiple Gateway processes while preserving per-state ownership locks.                    |
| `OPENCLAW_SKIP_CHANNELS`                | Start the Gateway without channel transports for troubleshooting.                               |
| `OPENCLAW_THEME`                        | Force the TUI palette to `light` or `dark`.                                                     |

See [Telemetry controls](/gateway/telemetry#telemetry-controls) for the scope of
`OPENCLAW_NO_AUTO_UPDATE` and the separate feature statistics and ClawHub controls.

For bundled plugin development, `OPENCLAW_DEV_RELOAD_BUNDLED_PLUGINS=1` lets
`openclaw plugins reload` load edited bundled plugin code without restarting the
Gateway. See
[Development: reload edited bundled code](/cli/plugins/uninstall-and-update#development-reload-edited-bundled-code).

### Filesystem observation

Config hot reload uses nonrecursive directory notifications to trigger guarded
`@openclaw/fs-safe/watch` reconciliation. Missing directories observe only their
next existing ancestor without recursion, and move inward when created. Personal
skills watch their own directory; workspace skills retain their workspace watch
on Windows. The existing `CHOKIDAR_*` variable
names remain supported for Docker, virtual machines, and other deployments
that need an observation preference:

| Variable              | Value                                   | Behavior                                                                                    |
| --------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------- |
| `CHOKIDAR_USEPOLLING` | Unset, `false`, `0`, or an empty string | `auto`: prefer native events, with polling fallback when no event backend is available.     |
| `CHOKIDAR_USEPOLLING` | Any other nonempty value                | Select `poll`. Values are case-insensitive.                                                 |
| `CHOKIDAR_INTERVAL`   | Positive integer in milliseconds        | Polling interval for explicit polling and automatic fallback; overrides the defaults below. |

The fs-safe native backend supports Node.js on Linux, macOS, and Windows. For
consumers of that backend, Bun and runtimes without it use polling with the same
`CHOKIDAR_INTERVAL` setting as explicit polling. Native events retain fs-safe's
30-second reconciliation interval. Config hot reload and the development
supervisor default to `100` ms polling; Memory indexing and skills refresh default
to `30000` ms to bound idle background scanning. A valid explicit
`CHOKIDAR_INTERVAL` overrides those defaults, with a `20` ms minimum and
`2147483647` ms maximum. Invalid or nonpositive values use the owner's default.
Config uses the runtime's nonrecursive directory notifications, including on Bun,
with guarded reconciliation every five minutes for missed events. Explicit polling
disables these notifications. Native event hints still trigger prompt updates; Memory and Skills log one warning
per watcher when automatic polling fallback is used.

Recovery remains specific to each owner. Config hot reload retries failed guarded
reconciliation and unavailable directory notifications with its existing backoff.
With `CHOKIDAR_USEPOLLING` unset, exhausted native-notification retries degrade to
polling; explicit overrides retain the existing retry limit. Its five-minute
safety pass covers missed events. Explicit polling retains `CHOKIDAR_INTERVAL`.
Memory indexing switches to
refresh-on-search when native watch capacity is exhausted (`watch-limit`).
Each Memory subscription admits up to 1,000,000 directories and 1,000,000
examined entries per scan, including excluded entries. Larger trees also fall
back to refresh-on-search after observation retries are exhausted.
Skills refreshes during agent preparation after capacity exhaustion, and the
development supervisor stops its child if observation fails.

## ClawHub install telemetry

Authenticated skill or plugin installs from ClawHub send a best-effort install report.
See [ClawHub telemetry](/clawhub/telemetry) for what is sent, when it is sent, and
what is never included.

| Variable                    | Purpose                                                             |
| --------------------------- | ------------------------------------------------------------------- |
| `CLAWHUB_DISABLE_TELEMETRY` | Disable ClawHub install reporting with `1`, `true`, `yes`, or `on`. |

This setting also removes analytics attribution from Control UI plugin searches and the
install source label that plugin installs add to their ClawHub download request. The label
says where the install started: `openclaw-control-ui`, `openclaw-chat`, `openclaw-cli`, or
`openclaw-welcome`. It is sent whether or not you are signed in to ClawHub.
See [Telemetry controls](/gateway/telemetry#telemetry-controls).

`CLAWDHUB_DISABLE_TELEMETRY` is accepted when `CLAWHUB_DISABLE_TELEMETRY` is unset or blank.

## uv package links

OpenClaw ignores `UV_FIND_LINKS` in the workspace `.env`. If you rely on a local wheel directory or another package source, set `UV_FIND_LINKS` in the shell that starts OpenClaw or in the trusted global `.env` before restarting. Otherwise, uv may use a different source or fail to find a package.

## Yarn registry settings

If you use a private Yarn registry, move `YARN_REGISTRY`, `YARN_NPM_REGISTRY_SERVER`, `YARN_NPM_AUTH_TOKEN`, and `YARN_NPM_AUTH_IDENT` out of the workspace `.env` before upgrading. Set the values you need in the environment of the process that starts OpenClaw or in `$OPENCLAW_STATE_DIR/.env` (normally `~/.openclaw/.env`). Restart OpenClaw after moving them.

OpenClaw ignores these four settings in workspace `.env` files. Without trusted replacements, Yarn may use its default registry or fail to authenticate.

## Provider credentials and workspace `.env`

Do not keep provider API keys only in a workspace `.env`. OpenClaw blocks a large set of provider credential and endpoint-redirect keys from workspace `.env` files, including every known provider auth env var (for example `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `XAI_API_KEY`, `MISTRAL_API_KEY`, `GROQ_API_KEY`, `DEEPSEEK_API_KEY`, `PERPLEXITY_API_KEY`, `BRAVE_API_KEY`, `TAVILY_API_KEY`, `EXA_API_KEY`, `FIRECRAWL_API_KEY`), `AZURE_OPENAI_RESOURCE_NAME`, any key ending in `_API_HOST`, `_BASE_URL`, `_ENDPOINT`, or `_HOMESERVER`, and the entire `OPENCLAW_*`, `CLAWHUB_*`, `ANTHROPIC_API_KEY_*`, and `OPENAI_API_KEY_*` namespaces.

Use one of these trusted sources for provider credentials instead:

- The Gateway process environment, such as a shell, launchd/systemd unit, container secret, or CI secret.
- The global runtime dotenv file at `~/.openclaw/.env` or `$OPENCLAW_STATE_DIR/.env`.
- The config `env` block in `~/.openclaw/openclaw.json`.
- Optional login-shell import when `env.shellEnv.enabled` or `OPENCLAW_LOAD_SHELL_ENV=1` is enabled.

If you previously stored provider keys or endpoint routing values only in a workspace `.env`, move them to one of the trusted sources above. Workspace `.env` can still provide ordinary project variables that are not credentials, endpoint redirects, host overrides, or `OPENCLAW_*` runtime controls.

Set `AZURE_OPENAI_RESOURCE_NAME` from a trusted source as a single DNS label (for example, `my-resource`). For a custom endpoint, use `AZURE_OPENAI_BASE_URL` or explicit model configuration.

See [Workspace `.env` files](/gateway/security/secrets-and-storage#workspace-env-files) for the security rationale.

Set `DOCKER_CONFIG` in the Gateway launcher environment, the global `.env`, or
`env.vars` to choose a Docker client configuration directory. OpenClaw keeps
existing service settings across reinstalls. Workspace `.env` files and
per-command host exec overrides cannot set `DOCKER_CONFIG`.

## Config `env` block

Set inline env vars under `env.vars` (values are non-overriding):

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

The config `env.vars` block accepts literal string values only. It does not expand
`file:...` values. For example, `XAI_API_KEY: "file:secrets/xai-api-key.txt"`
is passed to providers as that exact string.

For file-backed provider keys, use a SecretRef on the credential field that
supports it:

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

`env.shellEnv` runs your login shell and imports only **missing** expected keys:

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

Env var equivalents:

- `OPENCLAW_LOAD_SHELL_ENV=1`
- `OPENCLAW_SHELL_ENV_TIMEOUT_MS=15000` (default `15000`)

For Bash, the import uses an interactive login shell (`bash -lic`) so `PS1` is initialized
before login startup files run. Bash reads `/etc/profile` and the first available user login
profile (`~/.bash_profile`, `~/.bash_login`, or `~/.profile`). Many login profiles also source
`~/.bashrc`. Keep those files quiet and bounded because their output, long-running work, or
failures can affect OpenClaw startup. Other shells use noninteractive login startup (`-l -c`).
The check runs in its own session, detached from your terminal, so startup files get no job
control and cannot take over the terminal that runs OpenClaw.
This interactive Bash mode is limited to explicit shell env imports. Automatic executable PATH
discovery during ordinary Gateway commands remains noninteractive.

Successful checks are cached. If a check fails, the next shell environment or PATH lookup tries again.

## Exec shell snapshots

On non-Windows Gateway hosts, bash and zsh `exec` commands use a startup snapshot by default.
Set `OPENCLAW_EXEC_SHELL_SNAPSHOT=0` in the Gateway process environment to disable this path.
Values `false`, `no`, and `off` also disable it. Per-call `exec.env` values cannot toggle
snapshots or redirect the snapshot cache.

## Runtime-injected env vars

Gateway port-listener diagnostics and lock-owner identity checks run native utilities with
a limited environment containing executable paths, OS bootstrap and account directories,
temporary directories, and known locale and timezone settings. These children do not inherit provider credentials,
application tokens, proxies, runtime injection variables, or arbitrary application settings.
This boundary leaves the parent environment and normal agent, Gateway, and updater payload
environments unchanged.

OpenClaw also injects context markers into spawned child processes:

- `OPENCLAW_SHELL=exec`: set for commands run through the `exec` tool.
- `OPENCLAW_SHELL=acp-client`: set for `openclaw acp client` when it spawns the ACP bridge process.
- `OPENCLAW_SHELL=tui-local`: set for local TUI `!` shell commands.
- `OPENCLAW_CLI=1`: set for child processes spawned by the CLI entry point.

These are runtime markers (not required user config). They can be used in shell/profile logic
to apply context-specific rules.

## UI env vars

- `OPENCLAW_THEME=light`: force the light TUI palette when your terminal has a light background.
- `OPENCLAW_THEME=dark`: force the dark TUI palette.
- `COLORFGBG`: if your terminal exports it, OpenClaw uses the background color hint to auto-pick the TUI palette.

## Env var substitution in config

You can reference env vars directly in config string values using `${VAR_NAME}` syntax:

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

A missing or empty variable remains visible as `${VAR_NAME}` and emits a warning. Consumers that require the value treat it as unavailable. Use `$${VAR_NAME}` when the literal `${VAR_NAME}` text is intended.

See [Configuration: Env var substitution](/gateway/config-secrets-env#env-var-substitution) for full details.

This applies to string values in `openclaw.json`. It also applies to any file that `openclaw.json` pulls in through `$include`. The include case works because substitution runs over the config tree after includes resolve. OpenClaw's dotenv loader does not expand environment variable values. For example, `OPENCLAW_WORKSPACE_DIR=${XDG_CONFIG_HOME}/workspace` in a runtime `.env` file remains literal when OpenClaw loads it.

Since OpenClaw does not expand these values, give path variables fully-resolved absolute paths. `OPENCLAW_WORKSPACE_DIR` does not expand a leading `~` either, because it goes straight to `path.resolve`. `OPENCLAW_STATE_DIR` and `OPENCLAW_CONFIG_PATH` do expand `~`. A workspace-local `.env` file drops the entire `OPENCLAW_*` namespace, because it is untrusted input. Set these variables in the trusted global `.env` at `$OPENCLAW_STATE_DIR/.env`, or `~/.openclaw/.env` by default.

Docker Compose follows its own [interpolation rules](https://docs.docker.com/compose/how-tos/environment-variables/variable-interpolation/). In the bundled `docker-compose.yml`, `OPENCLAW_WORKSPACE_DIR` from the project `.env` selects the host directory for the workspace bind mount. The container-side `OPENCLAW_WORKSPACE_DIR` stays pinned to `/home/node/.openclaw/workspace`.

## Secret refs vs `${ENV}` strings

OpenClaw supports two env-driven patterns:

- `${VAR}` string substitution in config values.
- SecretRef objects (`{ source: "env", provider: "default", id: "VAR" }`) for fields that support secrets references.

Both resolve from process env at activation time. SecretRef details are documented in [Secrets Management](/gateway/secrets).
The config `env` block itself does not resolve SecretRefs or `file:...`
shorthand values.

## Path-related env vars

| Variable                 | Purpose                                                                                                                                                                                                                                 |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENCLAW_HOME`          | Override the home directory used for internal OpenClaw path defaults (`~/.openclaw/`, agent dirs, sessions, credentials, installer onboarding, and the default dev checkout). Useful when running OpenClaw as a dedicated service user. |
| `OPENCLAW_STATE_DIR`     | Override the state directory (default `~/.openclaw`).                                                                                                                                                                                   |
| `OPENCLAW_CONFIG_PATH`   | Override the config file path (default `~/.openclaw/openclaw.json`).                                                                                                                                                                    |
| `OPENCLAW_INCLUDE_ROOTS` | Path-list of directories where `$include` directives may resolve files outside the config directory (default: none - `$include` is confined to the config dir). Tilde-expanded.                                                         |

## Agent helper tool downloads

Set `OPENCLAW_OFFLINE=1` to prevent OpenClaw from downloading its pinned `fd`
and `ripgrep` helper binaries. Existing helpers under the OpenClaw tools
directory and working system binaries remain eligible. A missing helper stays
unavailable instead of triggering a network request.

## Logging

| Variable                         | Purpose                                                                                                                                                                                      |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENCLAW_LOG_LEVEL`             | Override log level for both file and console (e.g. `debug`, `trace`). Takes precedence over `logging.level` and `logging.consoleLevel` in config. Invalid values are ignored with a warning. |
| `OPENCLAW_DEBUG_MODEL_TRANSPORT` | Emit targeted model request/response timing diagnostics at `info` level without enabling global debug logs.                                                                                  |
| `OPENCLAW_DEBUG_MODEL_PAYLOAD`   | Content-free model request diagnostics: `summary`, `tools`, or `full-redacted`. `tools` and `full-redacted` include the complete tool-name list, never prompts, messages, or tool content.   |
| `OPENCLAW_DEBUG_SSE`             | Streaming timing diagnostics: `events` or `peek`. Neither mode logs SSE event bodies.                                                                                                        |
| `OPENCLAW_DEBUG_CODE_MODE`       | Code-mode model-surface diagnostics, including provider-tool hiding and compact control/direct enforcement.                                                                                  |

## nvm users: web_fetch TLS failures

If Node.js was installed via **nvm** (not the system package manager), the built-in `fetch()` uses
nvm's bundled CA store, which may be missing modern root CAs (ISRG Root X1/X2 for Let's Encrypt,
DigiCert Global Root G2, etc.). This causes `web_fetch` to fail with `"fetch failed"` on most HTTPS sites.

On Linux, OpenClaw automatically detects nvm and applies the fix in the actual startup environment:

- `openclaw gateway install` writes `NODE_EXTRA_CA_CERTS` into the systemd service environment
- the `openclaw` CLI entrypoint re-execs itself with `NODE_EXTRA_CA_CERTS` set before Node startup

**Manual fix (for older versions or direct `node ...` launches):**

Export the variable before starting OpenClaw:

```bash
export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
openclaw gateway run
```

Do not rely on writing only to `~/.openclaw/.env` for this variable. Node reads
`NODE_EXTRA_CA_CERTS` at process startup.

## Legacy environment variables

OpenClaw-specific runtime controls use the `OPENCLAW_*` prefix. The legacy
`CLAWDBOT_*` and `MOLTBOT_*` prefixes from earlier releases are silently
ignored. Supported provider and filesystem-observation variables retain their
documented names.

If any are still set on the Gateway process at startup, OpenClaw emits a
single Node deprecation warning (`OPENCLAW_LEGACY_ENV_VARS`) listing the
detected prefixes and the total count. Rename each value by replacing the
legacy prefix with `OPENCLAW_` (for example `CLAWDBOT_GATEWAY_TOKEN` to
`OPENCLAW_GATEWAY_TOKEN`). The old names take no effect.

## Related

- [Gateway configuration](/gateway/configuration)
- [FAQ: env vars and .env loading](/help/faq#env-vars-and-env-loading)
- [Models overview](/concepts/models)
