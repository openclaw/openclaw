---
summary: "Top-level and appServer config fields for the Codex plugin"
read_when:
  - You need the supported Codex plugin config fields
  - You are setting an appServer field and want its default
  - You are enabling Codex managed networking
title: "Codex plugin config fields"
sidebarTitle: "Config fields"
---

All Codex harness settings live under `plugins.entries.codex.config`. Part of the [Codex harness](/plugins/codex-harness) guide.

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: {
          discovery: {
            enabled: true,
            timeoutMs: 10000,
          },
          appServer: {
            mode: "guardian",
          },
        },
      },
    },
  },
}
```

## Config fields

Supported top-level Codex plugin fields:

| Field                      | Default                  | Meaning                                                                                                                                                                                                                                                              |
| -------------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `discovery`                | enabled                  | Model discovery settings for Codex app-server `model/list`. See [Codex model discovery](/plugins/codex-harness/model-discovery).                                                                                                                                     |
| `appServer`                | managed stdio app-server | Transport, command, auth, approval, sandbox, and timeout settings. Defaults to agent-scoped state. See [Codex app-server transport](/plugins/codex-harness/app-server-transport).                                                                                    |
| `codexDynamicToolsLoading` | `"searchable"`           | Use `"direct"` to put OpenClaw dynamic tools directly in the initial Codex tool context. See [Codex dynamic tools](/plugins/codex-harness/dynamic-tools).                                                                                                            |
| `codexDynamicToolsExclude` | `[]`                     | Additional OpenClaw dynamic tool names to omit from Codex app-server turns.                                                                                                                                                                                          |
| `codexPlugins`             | disabled                 | Native Codex plugin/app support, including opt-in access to connected account apps. See [Native Codex plugins](/plugins/codex-native-plugins).                                                                                                                       |
| `computerUse`              | disabled                 | Codex Computer Use setup. See [Codex Computer Use](/plugins/codex-computer-use).                                                                                                                                                                                     |
| `sessionCatalog`           | enabled                  | Sidebar discovery for native Codex sessions on this Gateway and eligible paired nodes. Set `enabled: false` to disable it, or set `homes` to include additional local Codex stores. See [Codex session catalog and supervision](/plugins/codex-harness/supervision). |
| `supervision`              | disabled                 | Agent-facing native-session transcript and write-control policy. See [Codex supervision](/plugins/codex-supervision).                                                                                                                                                |

Supported `appServer` fields:

| Field                            | Default                                                | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transport`                      | `"stdio"`                                              | `"stdio"` spawns Codex; explicit `"unix"` connects to the local control socket; `"websocket"` connects to `url`.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `homeScope`                      | `"agent"`                                              | `"agent"` isolates ordinary harness state per OpenClaw agent. `"user"` is an explicit opt-in that shares the native `$CODEX_HOME` or `~/.codex`, uses native auth, and enables owner-only thread management. User scope supports local stdio or Unix transport. For the separate supervision connection, an unset value resolves to `"user"` for stdio or Unix and `"agent"` for WebSocket.                                                                                                                                                                                 |
| `command`                        | managed Codex binary                                   | Executable for stdio transport. Leave unset to use the managed binary; set it only for an explicit override. `openclaw doctor --fix` repairs overrides left by older cleanup versions when the referenced managed Codex generation is already missing; restart the Gateway afterward. Existing generations and other custom commands are preserved.                                                                                                                                                                                                                         |
| `args`                           | `["app-server", "--listen", "stdio://"]`               | Arguments for stdio transport.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `url`                            | unset                                                  | WebSocket App Server URL or `unix://` URL. An empty explicit Unix path selects the standard user-home control socket.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `authToken`                      | unset                                                  | Bearer token for WebSocket transport. Accepts a literal string or SecretInput such as `${CODEX_APP_SERVER_TOKEN}`.                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `tlsPeerCertificate`             | unset                                                  | Exact PEM leaf certificate for a WSS endpoint. The client checks the certificate and hostname before sending the bearer or WebSocket frames. Supply the new certificate when admitting a replacement server.                                                                                                                                                                                                                                                                                                                                                                |
| `headers`                        | `{}`                                                   | Extra WebSocket headers. Header values accept literal strings or SecretInput values, for example `x-codex-client-session-token: "${CODEX_CLIENT_SESSION_TOKEN}"`.                                                                                                                                                                                                                                                                                                                                                                                                           |
| `clearEnv`                       | `[]`                                                   | Extra environment variable names removed from the spawned stdio app-server process after OpenClaw builds its inherited environment. OpenClaw keeps the selected `CODEX_HOME` and inherited `HOME` for local launches.                                                                                                                                                                                                                                                                                                                                                       |
| `directToolEndpoints`            | `[]`                                                   | [Request direct tools for specific native inference base URLs](/plugins/codex-harness/dynamic-tools#direct-tools-for-a-strict-endpoint).                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `codeModeOnly`                   | `false`                                                | Opt into Codex's code-mode-only tool surface. Ordinary OpenClaw dynamic tools remain available through nested `tools.*` calls; `openclaw_direct` tools stay directly model-visible.                                                                                                                                                                                                                                                                                                                                                                                         |
| `remoteWorkspaceRoot`            | unset                                                  | Remote Codex app-server workspace root. OpenClaw maps the local cwd into this root and transfers authoritative remote attachments over an output-capped, no-shell `command/exec` reader. Paths escaping either workspace, symbolic links, oversized files, and unbounded attachment batches are rejected; uploads retain the configured channel identity and app-server request timeout.                                                                                                                                                                                    |
| `requestTimeoutMs`               | `60000`                                                | Timeout for app-server control-plane calls.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `mode`                           | `"yolo"` unless local Codex requirements disallow YOLO | Preset for YOLO or guardian-reviewed execution. Local stdio requirements that omit `danger-full-access`, `never` approval, or the `user` reviewer make the implicit default guardian.                                                                                                                                                                                                                                                                                                                                                                                       |
| `approvalPolicy`                 | `"never"` or an allowed guardian approval policy       | Native Codex approval policy sent to thread start/resume/turn. Guardian defaults prefer `"on-request"` when allowed.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `sandbox`                        | `"danger-full-access"` or an allowed guardian sandbox  | Native Codex sandbox mode sent to thread start/resume. Guardian defaults prefer `"workspace-write"` when allowed, otherwise `"read-only"`. When an OpenClaw sandbox is active, `danger-full-access` turns use Codex `workspace-write` with network access derived from the OpenClaw sandbox egress setting.                                                                                                                                                                                                                                                                 |
| `approvalsReviewer`              | `"user"` or an allowed guardian reviewer               | Use `"auto_review"` to let Codex review native approval prompts when allowed, otherwise `guardian_subagent` or `user`. `guardian_subagent` remains a legacy alias.                                                                                                                                                                                                                                                                                                                                                                                                          |
| `defaultWorkspaceDir`            | current process directory                              | Workspace used by `/codex bind` when `--cwd` is omitted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `serviceTier`                    | unset                                                  | Native app-server preference when no shared Fast-mode control is supplied. Non-empty strings pass through; documented values are `"priority"` and `"flex"`. Legacy `"fast"` normalizes to `"priority"`, and `null` clears the override. Native `"ultrafast"` starts from `priority` and requires an explicit shared Ultrafast selection. Shared Fast sends `priority`, off sends `null`, and Auto decides per call. This does not configure direct embedded OpenAI requests.                                                                                                |
| `enableUltrafast`                | `true`                                                 | Allow `ultrafast` only for an explicit shared `"ultrafast"` selection and an advertised native model. Unset or `true` permits that selection; `false` hides Ultrafast in the Codex picker, sends ordinary Fast (`priority`) for an explicit selection, and skips the Ultrafast catalog check. Fast, Auto, and unspecified selections never automatically upgrade. Unsupported models and unavailable catalogs keep the baseline tier.                                                                                                                                       |
| `cyberFailover`                  | same-model Blue Access retry                           | Controls automatic Access configuration retry after a replay-safe OpenAI cyber-policy refusal. `mode` defaults to `"auto"`; `"off"` disables it. `cooloffMs` (default `600000`) bounds suppression after an authorization denial. The selected account must advertise Blue for the same model and runtime. Model, account, effort, speed, and stored session selection stay unchanged. Doctor removes the retired `model` target field. Ordinary model fallback is separate. See [Runtime behavior](/plugins/codex-harness/runtime-behavior#automatic-daybreak-escalation). |
| `networkProxy`                   | disabled                                               | Opt into Codex permissions-profile networking for app-server commands. OpenClaw defines the selected `permissions.<profile>.network` config and selects it with `default_permissions` instead of sending `sandbox`.                                                                                                                                                                                                                                                                                                                                                         |
| `experimental.sandboxExecServer` | `false`                                                | Preview opt-in that registers an OpenClaw sandbox-backed Codex environment with the supported Codex app-server so native Codex execution can run inside the active OpenClaw sandbox.                                                                                                                                                                                                                                                                                                                                                                                        |

`appServer.networkProxy` is explicit because it changes the Codex sandbox
contract. When enabled, OpenClaw also sets `features.network_proxy.enabled`
and `default_permissions` in the Codex thread config so the generated
permission profile can start Codex managed networking. By default, OpenClaw
generates a collision-resistant `openclaw-network-<fingerprint>` profile
name from the profile body; use `profileName` only when a stable local name
is required.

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
              unixSockets: {
                "/tmp/proxy.sock": "allow",
                "/tmp/blocked.sock": "none",
              },
              allowUpstreamProxy: true,
              proxyUrl: "http://127.0.0.1:3128",
            },
          },
        },
      },
    },
  },
}
```

With `enabled: true`, `domains` uses Codex's native host matching. Hosts absent
from the effective native allowlist are denied unless the configured approval
policy permits an explicit exception. Set `approvalPolicy: "never"`, as above,
to prevent approval-based exceptions. Native system requirements can contribute
allowed domains or select a managed allowlist, so this map does not replace the
system's network policy. Explicit denies in the effective policy take precedence
over overlapping allows and cannot be approved.

Use `*.example.com` for subdomains or `**.example.com` for both the apex domain
and subdomains. These restrictions apply to commands run through the Codex
sandbox. They do not restrict Gateway traffic, model-provider requests, or
unrelated MCP processes.

With `networkProxy.enabled: true`, invalid configuration fails with the rejected
field path, without logging configuration values. After a plugin update, saved
configuration with blank optional `networkProxy.profileName` or
`remoteWorkspaceRoot` values needs an explicit `openclaw doctor --fix` before
Codex can run. Doctor removes those blank values while keeping the domain policy.
Fix other invalid fields manually before retrying. Valid configurations need no
repair.

If the normal app-server runtime would be `danger-full-access`, enabling
`networkProxy` uses workspace-style filesystem access for the generated
permission profile: Codex managed network enforcement is sandboxed
networking, so a full-access profile would not protect outbound traffic.
Domain entries use `allow` or `deny`. Unix socket entries use `allow` or `none`;
OpenClaw translates `none` to Codex's native `deny` permission.
