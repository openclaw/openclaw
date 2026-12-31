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
          discovery: { enabled: true, timeoutMs: 10000 },
          appServer: { mode: "guardian" },
        },
      },
    },
  },
}
```

## Config fields

| Field                      | Default                  | Meaning                                                                                                                                                         |
| -------------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `discovery`                | enabled                  | [Model discovery](/plugins/codex-harness/model-discovery): `enabled` and `timeoutMs`.                                                                           |
| `appServer`                | managed stdio app-server | Transport, command, auth, approval, sandbox, and timeout settings, listed below.                                                                                |
| `codexDynamicToolsLoading` | `"searchable"`           | `"direct"` puts OpenClaw tools in the initial Codex tool context. See [Dynamic tools](/plugins/codex-harness/dynamic-tools).                                    |
| `codexDynamicToolsExclude` | `[]`                     | OpenClaw tool names to leave out of Codex turns.                                                                                                                |
| `codexPlugins`             | disabled                 | [Native Codex plugins](/plugins/codex-native-plugins) and connected account apps.                                                                               |
| `computerUse`              | disabled                 | [Codex Computer Use](/plugins/codex-computer-use) setup.                                                                                                        |
| `sessionCatalog`           | enabled                  | Lists native Codex sessions in the sidebar. New installs save `enabled: false`; `homes` adds stores. See [Session catalog](/plugins/codex-harness/supervision). |
| `supervision`              | disabled                 | [Agent access to native sessions](/plugins/codex-harness/supervision#agent-tools).                                                                              |

### App-server fields

| `appServer` field                | Default                                                | Meaning                                                                                                                                                                                                                                                                          |
| -------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transport`                      | `"stdio"`                                              | `"stdio"` starts Codex, `"unix"` connects to the local control socket, `"websocket"` connects to `url`.                                                                                                                                                                          |
| `homeScope`                      | `"agent"`                                              | `"agent"` keeps Codex state separate for each agent. `"user"` shares `$CODEX_HOME` or `~/.codex` and its login, and lets owners manage native threads; it needs stdio or Unix. For the supervision connection, unset means `"user"` on stdio or Unix and `"agent"` on WebSocket. |
| `command`                        | managed Codex binary                                   | Executable for stdio. `openclaw doctor --fix` repairs an override that points at a managed Codex version that no longer exists; restart the Gateway afterward.                                                                                                                   |
| `args`                           | `["app-server", "--listen", "stdio://"]`               | [Arguments](/plugins/codex-harness/app-server-transport#arguments) for stdio.                                                                                                                                                                                                    |
| `url`                            | unset                                                  | WebSocket or `unix://` URL. An empty Unix path selects the standard user-home control socket.                                                                                                                                                                                    |
| `authToken`                      | unset                                                  | Bearer token for WebSocket. String or SecretInput, such as `${CODEX_APP_SERVER_TOKEN}`.                                                                                                                                                                                          |
| `tlsPeerCertificate`             | unset                                                  | Exact PEM leaf certificate for a WSS endpoint. OpenClaw checks it and the hostname before it sends the token. Update it when you replace the server.                                                                                                                             |
| `headers`                        | `{}`                                                   | Extra WebSocket headers. Strings or SecretInput, for example `x-codex-client-session-token: "${CODEX_CLIENT_SESSION_TOKEN}"`.                                                                                                                                                    |
| `clearEnv`                       | `[]`                                                   | Environment variables to remove from the stdio process. `CODEX_HOME` and `HOME` are always kept.                                                                                                                                                                                 |
| `directToolEndpoints`            | `[]`                                                   | [Endpoints that need direct tools](/plugins/codex-harness/dynamic-tools#direct-tools-for-a-strict-endpoint).                                                                                                                                                                     |
| `codeModeOnly`                   | `false`                                                | Use Codex's code-mode-only tools. OpenClaw tools stay available as nested `tools.*` calls; `openclaw_direct` tools stay directly visible.                                                                                                                                        |
| `remoteWorkspaceRoot`            | unset                                                  | Workspace root on a remote app-server. OpenClaw maps the local working directory into it and transfers attachments. Symlinks, oversized files, and paths outside either workspace are rejected.                                                                                  |
| `nativeHookRelay`                | unset                                                  | `url` and `credentialDirectory` for [remote hook callbacks](/plugins/codex-harness/hooks#remote-native-hook-callbacks). Both are required.                                                                                                                                       |
| `workerHostedCloud`              | off                                                    | [Run the app-server on an enrolled worker](/plugins/codex-harness/troubleshooting#worker-hosted-app-server).                                                                                                                                                                     |
| `requestTimeoutMs`               | `60000`                                                | Timeout for app-server control calls.                                                                                                                                                                                                                                            |
| `inferenceRequestMaxMiB`         | `32`                                                   | Maximum size of a [local Codex relay request](/plugins/codex-harness/troubleshooting#image-heavy-conversations-exceed-the-request-size-limit), including compaction. Integer from 1 to 128 MiB.                                                                                  |
| `mode`                           | `"yolo"` unless local Codex requirements disallow YOLO | `"yolo"` or `"guardian"`. See [Approval and sandbox modes](/plugins/codex-harness/approval-and-sandbox).                                                                                                                                                                         |
| `approvalPolicy`                 | from `mode`                                            | `"never"`, `"on-request"`, `"on-failure"`, or `"untrusted"`.                                                                                                                                                                                                                     |
| `sandbox`                        | from `mode`                                            | `"danger-full-access"`, `"workspace-write"`, or `"read-only"`. With an active OpenClaw sandbox, `danger-full-access` becomes `workspace-write`, and network access follows the sandbox's egress setting.                                                                         |
| `approvalsReviewer`              | from `mode`                                            | `"user"` or `"auto_review"`. `guardian_subagent` is an old alias.                                                                                                                                                                                                                |
| `defaultWorkspaceDir`            | current process directory                              | Workspace for `/codex bind` without `--cwd`.                                                                                                                                                                                                                                     |
| `serviceTier`                    | unset                                                  | `"priority"`, `"flex"`, or `null` to clear. Other strings pass through; legacy `"fast"` means `"priority"`. Applies only when [shared Fast mode](/plugins/codex-harness/commands#shared-fast-mode-and-codex-fast-mode) sets nothing. Doesn't affect direct OpenAI requests.      |
| `enableUltrafast`                | `true`                                                 | `false` hides Ultrafast for Codex and sends Fast (`priority`) instead.                                                                                                                                                                                                           |
| `cyberFailover`                  | same-model Blue Access retry                           | `mode`: `"auto"` or `"off"`. `cooloffMs` (default `600000`): how long to skip the retry after a denial. See [Automatic Daybreak escalation](/plugins/codex-harness/runtime-behavior#automatic-daybreak-escalation).                                                              |
| `networkProxy`                   | disabled                                               | [Network proxy](#network-proxy) for commands in the Codex sandbox.                                                                                                                                                                                                               |
| `experimental.sandboxExecServer` | `false`                                                | Preview: [run native commands in the OpenClaw sandbox](/plugins/codex-harness/approval-and-sandbox#sandboxed-native-execution).                                                                                                                                                  |

### Network proxy

`appServer.networkProxy` limits which hosts Codex sandbox commands can reach. It does not restrict Gateway traffic, model requests, or unrelated MCP processes.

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

| `networkProxy` field                                                 | Meaning                                                                                                                |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `enabled`                                                            | Default `false`. Replaces `sandbox` with a generated Codex permission profile.                                         |
| `domains`                                                            | `allow` or `deny` for each host. `*.example.com` matches subdomains; `**.example.com` also matches the apex domain.    |
| `unixSockets`                                                        | `allow` or `none` for each socket path.                                                                                |
| `baseProfile`                                                        | Filesystem access: `read-only` or `workspace`. Defaults to `read-only` for read-only sandboxes, otherwise `workspace`. |
| `mode`                                                               | Codex networking mode: `limited` or `full`.                                                                            |
| `profileName`                                                        | Fixed profile name. Unset generates `openclaw-network-<fingerprint>`.                                                  |
| `proxyUrl`, `socksUrl`                                               | HTTP and SOCKS listener URLs.                                                                                          |
| `enableSocks5`, `enableSocks5Udp`                                    | Allow SOCKS5, and UDP over it.                                                                                         |
| `allowUpstreamProxy`                                                 | Chain through the inherited `HTTP(S)_PROXY` or `ALL_PROXY`.                                                            |
| `allowLocalBinding`                                                  | Allow wider local and private-network access.                                                                          |
| `dangerouslyAllowNonLoopbackProxy`, `dangerouslyAllowAllUnixSockets` | Allow non-loopback listeners, or bypass the socket allowlist.                                                          |

- Hosts not on the effective allowlist are denied, unless the approval policy permits an exception. Set `approvalPolicy: "never"` to prevent exceptions.
- The host's Codex requirements can add allowed domains or replace the allowlist. A deny always wins over an allow and can't be approved.
- A `danger-full-access` session gets workspace-style file access instead, because a full-access profile can't protect outbound traffic.
- Invalid configuration stops Codex and names the rejected field. After an update, run `openclaw doctor --fix` to remove blank `networkProxy.profileName` or `remoteWorkspaceRoot` values. Fix other fields yourself.
