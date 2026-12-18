---
summary: "App-server transport selection, the appServer field table, and local testing env overrides"
read_when:
  - You are choosing a Codex app-server transport
  - You need an appServer field default
  - You are overriding the app-server binary for local testing
title: "Codex app-server transport"
sidebarTitle: "App-server transport"
---

How OpenClaw starts and reaches the Codex app-server, and every `appServer` field. Part of the [Codex harness reference](/plugins/codex-harness-reference); [Where each section moved](/plugins/codex-harness-reference#where-each-section-moved) lists every section.

## App-server transport

For ordinary harness turns, OpenClaw starts a managed Codex binary: a newer
Codex you installed yourself, or the one shipped with the official plugin
(currently `@openai/codex` `0.178.0`):

```bash
codex app-server --listen stdio://
```

OpenClaw resolves the shipped `@openai/codex/bin/codex.js` from the
loader-selected plugin root using Node package resolution, including
npm-hoisted and pnpm-linked dependencies. On Windows, Node runs the same package
entrypoint without requiring a `codex.cmd` shim. Set `appServer.command` only
when you intentionally want a different executable.

### Newer installed Codex

New OpenAI models can require a newer Codex version than your OpenClaw release
bundles. [GPT-6.3 Astra](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/models-manager/models.json#L4-L80)
requires Codex `0.177.0` or newer. The bundled version meets that minimum.

To get a newer compatible Codex between OpenClaw releases, install it on the
Gateway host:

```bash
npm i -g @openai/codex
```

Make sure the installed `codex` is on the Gateway's `PATH`, then restart the
Gateway so it repeats binary selection. This is the supported between-release
upgrade path, subject to the selection checks below.

With a ChatGPT/Codex login, select the **Codex** runtime for your session.
Check that `/status` shows `Runtime: OpenAI Codex`, then use `/codex models`
to inspect the live catalog for your account. Installing Codex alone does not
fix automatic routing or grant account access to a model.

ChatGPT gates new models on the Codex version that runs the turn, so OpenClaw
uses a newer Codex from `PATH` (for example `npm i -g @openai/codex`, a Bun
global install, Homebrew, or the standalone installer) when it is safe, and the
shipped binary otherwise. Once per Gateway process it checks the first `codex`
on `PATH` and uses it only when all of these hold:

- It is a native executable or the official `@openai/codex` npm launcher.
  Other wrapper scripts, such as pnpm global shims, are skipped. A `PATH`
  symlink to a macOS desktop-owned binary is also skipped; desktop startup
  keeps its separate permission and auth rules.
- `codex --version` answers with a stable version newer than the shipped one.
  The version check and selection handshake share a four-second budget. A
  managed request with a shorter remaining deadline spends at most half of it
  on selection, reserving the rest for bundled startup. When that budget runs
  out, this process keeps the bundled pin and ignores any late probe success.
  Equal, older, unparseable, and prerelease versions are skipped.
- It has the same major version as the shipped binary. The app-server protocol
  has no negotiated version, so a new major is treated as incompatible. A newer
  release with the same major can still change a request that OpenClaw uses
  after `initialize`; these checks do not detect that. If a newer Codex
  misbehaves, set `appServer.command` to a specific binary or remove the newer
  `codex` from the Gateway's `PATH`.
- A real app-server `initialize` handshake against a throwaway `CODEX_HOME`
  succeeds within the remaining selection budget and reports the same version.
  Its SQLite location is forced into that temporary home through both environment
  and CLI configuration. The presence of system requirements files, managed
  preferences, or legacy managed configuration disables installed selection
  because those sources can override this location. An absent macOS preferences
  domain is not a restriction. No auth or turn is involved.

Otherwise OpenClaw uses the shipped binary. The Gateway logs one line with the
chosen binary, its version, and the reason, for example
`Codex app-server: using installed /usr/local/bin/codex 0.179.0 (newer than bundled 0.178.0)`
or `Codex app-server: using bundled 0.178.0 (installed /usr/local/bin/codex 0.159.0 is not newer)`.

If the selected Codex later fails to start, fails `initialize`, or reports
another version (for example after an in-place upgrade), OpenClaw starts the
shipped binary for that request before any thread or turn exists, logs one
warning, and keeps using the shipped binary until the Gateway restarts. A start
that stops because its request was cancelled or became stale, such as a session
change during a background activity recap, is not a failure and keeps the
selected Codex. A
Gateway restart repeats the selection, which picks up Codex installs, upgrades,
and removals.

The binary selection does not decide which OpenAI models the picker shows. The
ChatGPT subscription model list reports the OpenClaw version, with a `99.0.0`
fallback when it is unavailable or not a calendar version with a four-digit
year of 2026 or later (see
[Model discovery](/plugins/codex-harness-reference/model-discovery)), so it can
list a model that the selected Codex binary is too old to run. A Codex-harness
turn on such a model fails with a message that names the running Codex version
and asks you to update your global Codex and restart the Gateway. OpenClaw does
not switch that turn to another harness. In Control UI, the failure offers
**Start a new session**: a new session on the OpenClaw harness, with the same
agent and model, that asks the agent to update Codex for you. OpenClaw itself
never installs or updates Codex.

`appServer.command`, `OPENCLAW_CODEX_APP_SERVER_BIN`, and remote app-servers
always win. Login-status checks, node exec-servers, and the Doctor package check
always use the shipped binary.

Verified setup and repair inference also fingerprints the selected local runtime.
For standalone packages, this includes the installer-created `codex -> bin/codex`
link and the regular target inside the same package. Other package symlinks remain
unsupported, and a changed link or target invalidates the captured artifact.

Ordinary managed turns with the default isolated agent home prefer this package
selection even when a macOS desktop bundle is installed. When
[Computer Use](/plugins/codex-computer-use) is enabled, or when `homeScope` is
`"user"` and can load native Computer Use state, managed startup instead prefers
the desktop app binary that owns the required macOS permissions. The same
desktop-first rule applies when an isolated agent home's effective Codex config
enables native Computer Use. If no desktop app bundle is installed, OpenClaw
falls back to the package selection. A desktop-first start that finds the
desktop app does not check `PATH`: the shipped binary is its fallback.

Before cutting over a staged OpenClaw package, run the opt-in managed-binary
check against the candidate installation:

```bash
openclaw doctor --lint --only codex/managed-app-server --json
```

The check is read-only. For every configured Codex agent it applies the same
final command selection as a live harness turn, without a newer installed
Codex, then verifies that a selected package-owned native binary exists and
reports the plugin's exact pinned version. A selected Codex Desktop binary, an
explicit custom command, and a remote app-server are outside this package check.
The command exits nonzero on an error-level finding, so a deployer can reject
the candidate before cutover without changing Codex state or app-server
settings.

In-flight work can finish with the executable and native configuration it
started with; concurrent changes are best effort. New client acquisitions use
the current executable selection. Restart the Gateway after another process
changes the native Codex plugin config.

Supervision resolves a separate connection. With no explicit
`appServer` connection settings, it uses managed stdio with `homeScope: "user"`;
the ordinary harness remains managed stdio with `homeScope: "agent"`. Explicit
connection settings are honored by both paths. Set `homeScope: "user"`
explicitly when the ordinary harness should share `$CODEX_HOME` (or `~/.codex`)
with native clients. A private supervised binding uses the supervision
connection regardless of the ordinary harness default. Independent App Server
processes retain separate live status and approval state.

For managed local app-servers with an agent home, OpenClaw sets
`thread_unload_delay_secs=0`, overriding native post-unsubscribe retention.
OpenClaw keeps warm subscriptions and protects active child work itself. When a
conversation needs new configuration, it waits up to ten seconds for that
thread's unload notification before resuming its history, so a failed thread can
recover while a sibling continues. If unloading is not confirmed, the binding is
preserved; failed-thread recovery can replace the client only when no sibling
work would be interrupted. User homes, stdio proxies, and external socket
connections keep their native retention settings.

For non-production testing against an already-running app-server, WebSocket
transport is available:

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: {
          appServer: {
            transport: "websocket",
            url: "ws://gateway-host:39175",
            authToken: "${CODEX_APP_SERVER_TOKEN}",
            requestTimeoutMs: 60000,
          },
        },
      },
    },
  },
}
```

Codex classifies WebSocket transport as experimental and unsupported. Prefer
managed stdio or the local Unix control socket for production workloads.

During configuration handoff for a saved WebSocket thread in a system-error
state, OpenClaw releases its subscription and waits for the app-server to unload
the failed runtime. Retry your message after OpenClaw confirms the unload to
continue the saved conversation.
After the last subscriber leaves an idle thread, the server waits for
`thread_unload_delay_secs`. Codex 0.177.3 defaults to 60 seconds and 0.164.0 to
30 minutes. The server can outlast OpenClaw’s check even with no other clients.
If the thread stays loaded, check for other subscribers and confirm the previous
turn’s outcome before retrying.

`appServer` fields:

| Field                            | Default                                                | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transport`                      | `"stdio"`                                              | `"stdio"` spawns Codex; explicit `"unix"` connects to the local control socket; `"websocket"` connects to `url`.                                                                                                                                                                                                                                                                                                                                                             |
| `homeScope`                      | `"agent"`                                              | `"agent"` isolates ordinary harness state per OpenClaw agent. `"user"` is an explicit opt-in that shares the native `$CODEX_HOME` or `~/.codex`, uses native auth, and enables owner-only thread management. User scope supports local stdio or Unix transport. For the separate supervision connection, an unset value resolves to `"user"` for stdio or Unix and `"agent"` for WebSocket.                                                                                  |
| `command`                        | managed Codex binary                                   | Executable for stdio transport. Leave unset to use the managed binary.                                                                                                                                                                                                                                                                                                                                                                                                       |
| `args`                           | `["app-server", "--listen", "stdio://"]`               | Arguments for stdio transport.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `url`                            | unset                                                  | WebSocket App Server URL or `unix://` URL. An empty explicit Unix path selects the standard user-home control socket.                                                                                                                                                                                                                                                                                                                                                        |
| `authToken`                      | unset                                                  | Bearer token for WebSocket transport. Accepts a literal string or SecretInput such as `${CODEX_APP_SERVER_TOKEN}`.                                                                                                                                                                                                                                                                                                                                                           |
| `tlsPeerCertificate`             | unset                                                  | Exact PEM leaf certificate for a WSS endpoint. The client checks the certificate and hostname before sending the bearer or WebSocket frames. Supply the new certificate when admitting a replacement server.                                                                                                                                                                                                                                                                 |
| `headers`                        | `{}`                                                   | Extra WebSocket headers. Header values accept literal strings or SecretInput values, for example `x-codex-client-session-token: "${CODEX_CLIENT_SESSION_TOKEN}"`.                                                                                                                                                                                                                                                                                                            |
| `clearEnv`                       | `[]`                                                   | Extra environment variable names removed from the spawned stdio app-server process after OpenClaw builds its inherited environment.                                                                                                                                                                                                                                                                                                                                          |
| `remoteWorkspaceRoot`            | unset                                                  | Remote Codex app-server workspace root. OpenClaw maps the local cwd into this root and transfers authoritative remote attachments over an output-capped, no-shell `command/exec` reader. Paths escaping either workspace, symbolic links, oversized files, and unbounded attachment batches are rejected; uploads retain the configured channel identity and app-server request timeout.                                                                                     |
| `requestTimeoutMs`               | `60000`                                                | Timeout for app-server control-plane calls.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `mode`                           | `"yolo"` unless local Codex requirements disallow YOLO | Preset for YOLO or guardian-reviewed execution.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `approvalPolicy`                 | `"never"` or an allowed guardian approval policy       | Native Codex approval policy sent to thread start, resume, and turn.                                                                                                                                                                                                                                                                                                                                                                                                         |
| `sandbox`                        | `"danger-full-access"` or an allowed guardian sandbox  | Native Codex sandbox mode sent to thread start and resume. Active OpenClaw sandboxes narrow `danger-full-access` turns to Codex `workspace-write`; the turn network flag follows OpenClaw sandbox egress.                                                                                                                                                                                                                                                                    |
| `approvalsReviewer`              | `"user"` or an allowed guardian reviewer               | Use `"auto_review"` to let Codex review native approval prompts when allowed.                                                                                                                                                                                                                                                                                                                                                                                                |
| `defaultWorkspaceDir`            | current process directory                              | Workspace used by `/codex bind` when `--cwd` is omitted.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `serviceTier`                    | unset                                                  | Native app-server preference when no shared Fast-mode control is supplied. Non-empty strings pass through; documented values are `"priority"` and `"flex"`. Legacy `"fast"` normalizes to `"priority"`, and `null` clears the override. Native `"ultrafast"` starts from `priority` and requires an explicit shared Ultrafast selection. Shared Fast sends `priority`, off sends `null`, and Auto decides per call. This does not configure direct embedded OpenAI requests. |
| `enableUltrafast`                | `true`                                                 | Allow `ultrafast` only for an explicit shared `"ultrafast"` selection and an advertised native model. Unset or `true` permits that selection; `false` hides Ultrafast in the Codex picker, sends ordinary Fast (`priority`) for an explicit selection, and skips the Ultrafast catalog check. Fast, Auto, and unspecified selections never automatically upgrade. Unsupported models and unavailable catalogs keep the baseline tier.                                        |
| `networkProxy`                   | disabled                                               | Opt into Codex permissions-profile networking for app-server commands. OpenClaw defines the selected `permissions.<profile>.network` config and selects it with `default_permissions` instead of sending `sandbox`.                                                                                                                                                                                                                                                          |
| `experimental.sandboxExecServer` | `false`                                                | Preview opt-in that registers an OpenClaw sandbox-backed Codex environment with the supported Codex app-server so native Codex execution can run inside the active OpenClaw sandbox.                                                                                                                                                                                                                                                                                         |

`appServer.args` accepts an array (recommended) or a quoted argument string.
`OPENCLAW_CODEX_APP_SERVER_ARGS` uses the same string parsing on every platform:
single and double quotes group words, backslashes and `#` stay literal, and an
unfinished quote groups the remaining text. This preserves the string grammar
shipped in `v2026.9.1`; strings do not use shell escaping.

Use array entries for values containing embedded quotes, such as
`'model="gpt-5.6-luna"'`. For a directory containing a literal backslash, both
forms below pass the same path to Codex:

```json5 validate=false
args: "app-server --listen stdio:// -c log_dir=/tmp/openclaw\\logs"
```

```json5 validate=false
args: ["app-server", "--listen", "stdio://", "-c", "log_dir=/tmp/openclaw\\logs"]
```

The `\\` in JSON5 encodes one backslash. Array entries preserve embedded quotes
and backslashes, but surrounding whitespace is trimmed and empty entries are
omitted. Strings also omit empty quoted arguments. Account for these limits
before converting existing strings to arrays.

`appServer.serviceTier` is used only when no shared Fast-mode run control is
supplied. On Codex harness turns, shared Fast on starts from `priority`, Fast off
sends `null` to clear the OpenClaw-owned tier, and auto decides for each model
call. `/codex fast off` is separate: it persists `flex` in the bound native
conversation preference for later conversation-bound turns and does not change
the shared OpenClaw session policy. These values describe native configuration
and preference state, not observed provider routing.

Ultrafast requires an effective shared Fast-mode selection of `"ultrafast"`.
Select it in the Control UI, use `/fast ultrafast`, supply `fastMode: "ultrafast"`
in a session or run control, or author `fastModeDefault: "ultrafast"` in config.
An unset `appServer.enableUltrafast` or `true` allows this explicit selection.
Set `appServer.enableUltrafast: false` to hide Ultrafast for the Codex runtime in
the picker. Even a saved or explicit Ultrafast selection then sends ordinary Fast
(`priority`) and skips the Ultrafast catalog check.

Only an explicit Ultrafast selection with the switch enabled checks the selected
native model's `serviceTiers` through that turn's authenticated Codex app-server
connection. Models whose catalog does not advertise the tier, custom model
providers, and unavailable catalogs fall back to Fast (`priority`). The native
catalog can contain offline fallback metadata, so this turn-time check does not
establish account entitlement. The Control UI requires separate authenticated
account-discovery evidence before showing Ultrafast. The saved preference is not
a guarantee of the upstream tier honored for the request.

Fast (`true`), active Auto, and unspecified shared run controls never automatically
upgrade or perform an Ultrafast catalog lookup. They keep their baseline tier
(`priority` for Fast or active Auto); a native `serviceTier: "ultrafast"` also
starts from `priority` until the shared selection explicitly requests Ultrafast.
Standard (`false`) and inactive Auto remain off.

When Codex disables `fast_mode`, OpenClaw uses Standard instead of `priority`
when it starts or resumes a thread and when it sends a turn. This also applies
when Ultrafast falls back to Fast. A managed `fast_mode` requirement takes
precedence over the local setting. Enabling the feature never turns on Fast by
itself. The saved speed stays unchanged, so Fast can apply again when allowed.

`appServer.networkProxy` is explicit because it changes the Codex sandbox
contract. When enabled, OpenClaw also sets `features.network_proxy.enabled` and
`default_permissions` in the Codex thread config so the generated permission
profile can start Codex-managed networking. OpenClaw generates a
collision-resistant `openclaw-network-<fingerprint>` profile name from the
profile body by default; use `profileName` only when a stable local name is
required.

```json5
{
  plugins: {
    entries: {
      codex: {
        config: {
          appServer: {
            approvalPolicy: "never",
            sandbox: "workspace-write",
            networkProxy: {
              enabled: true,
              domains: {
                "api.openai.com": "allow",
                "blocked.example.com": "deny",
              },
            },
          },
        },
      },
    },
  },
}
```

Hosts absent from the effective native allowlist are denied. The example's
`approvalPolicy: "never"` prevents approval-based exceptions; native system
requirements can still contribute allowed domains. These restrictions apply to
Codex sandbox commands. See the [network proxy configuration reference](/plugins/codex-harness/config-fields)
for matching, policy inheritance, scope, and explicit Doctor repair of blank optional fields after updates.

If the normal app-server runtime would be `danger-full-access`, enabling
`networkProxy` uses workspace-style filesystem access for the generated
permission profile instead. Codex-managed network enforcement is sandboxed
networking, so a full-access profile would not protect outbound traffic.

The plugin ships stable Codex app-server `0.178.0` and prefers a newer
installed Codex only under the rules in
[Newer installed Codex](#newer-installed-codex). Explicit custom
executables, remote app-servers, and macOS desktop binaries must report a
parseable semantic version of `0.149.0` or newer. Older, malformed, and
unversioned handshakes are rejected. Newer versions log a compatibility warning
and continue through normal runtime and capability validation.

OpenClaw treats non-loopback WebSocket app-server URLs as remote and requires
identity-bearing WebSocket auth through `appServer.authToken` or an
`Authorization` header. `appServer.authToken` and each `appServer.headers.*`
value can be a SecretInput; the secrets runtime resolves SecretRefs and env
shorthand before OpenClaw builds app-server start options, and unresolved
structured SecretRefs fail before any token or header is sent.

When native Codex plugins are configured, OpenClaw caches one
runtime-and-workspace-scoped `plugin/installed` snapshot. This snapshot covers
installed plugins from Codex-discovered marketplaces, including disabled ownership;
`plugin/read` resolves only exact configured plugin identities. Failed or
incomplete installed snapshots are never cached. `/codex plugins available`
queries `plugin/list` for the current conversation workspace, while
`/codex plugins install <plugin>@<marketplace>` installs only after an owner or
`operator.admin` explicitly authorizes that plugin. Existing explicitly
configured curated plugins retain their automatic recovery path. The model's
plugin-discovery tool cannot install, enable, or authenticate a plugin.

`app/installed` reports installed app runtime state, and `app/read` returns
authenticated metadata for at most 100 requested app IDs per call. OpenClaw
force-refreshes the first cold installed snapshot and consolidates successful
curated installations into one app-inventory refresh. Later cached reads do
not force repeated connector refreshes.

Deny-by-default Codex app policy is evaluated per thread, so an explicitly
allowed app can be installed and authenticated before it becomes callable.
OpenClaw provisionally admits only ownership-proven, policy-approved apps,
creates the thread with `_default.enabled = false` and explicit app overrides,
then calls `app/installed` once with that thread's ID and `forceRefresh: false`.
If that snapshot reports missing, disabled, or non-callable apps, OpenClaw logs
one warning and continues with the remaining tools. Codex still enforces
managed restrictions, workspace policy, and app/tool permissions; unavailable
apps gain no access.

The check completes before OpenClaw injects history, starts a turn, or
persists the native thread binding. If the snapshot request fails, OpenClaw deletes a persistent
provisional thread with `thread/delete` or unsubscribes an ephemeral thread
with `thread/unsubscribe`. If safe cleanup cannot be confirmed, it retires the
owning app-server connection. Supervised branches also clean up their temporary
check and retain recovery state when cleanup fails.

With `allow_all_plugins`, an explicitly disabled configured workspace plugin
still denies its owned apps. When `app/read` does not expose that ownership,
OpenClaw uses its `plugin/installed` snapshot and reads only the exact
configured plugin's details to reserve the denied app IDs. It does not scan
unrelated marketplaces or install, enable, or authenticate the disabled plugin;
missing ownership blocks account-wide access.

Only connect OpenClaw to a `0.149.0` or newer remote app-server trusted to accept
configured marketplace plugin installs and inventory refreshes. Missing modern
inventory methods and server, authentication, or transport failures block the request.

## Environment overrides

Environment overrides remain available for local testing:

- `OPENCLAW_CODEX_APP_SERVER_BIN`
- `OPENCLAW_CODEX_APP_SERVER_ARGS`
- `OPENCLAW_CODEX_APP_SERVER_MODE=yolo|guardian`
- `OPENCLAW_CODEX_APP_SERVER_APPROVAL_POLICY`
- `OPENCLAW_CODEX_APP_SERVER_SANDBOX`

`OPENCLAW_CODEX_APP_SERVER_BIN` bypasses the managed binary when
`appServer.command` is unset.

`OPENCLAW_CODEX_APP_SERVER_GUARDIAN=1` was removed in 2026.4.22. Use
`plugins.entries.codex.config.appServer.mode: "guardian"` instead, or
`OPENCLAW_CODEX_APP_SERVER_MODE=guardian` for one-off local testing. Config is
preferred for repeatable deployments because it keeps the plugin behavior in
the same reviewed file as the rest of the Codex harness setup.
