---
summary: "Extension config: MCP servers, skills, plugin entries, and the canvas widget presenter"
read_when:
  - Registering an MCP server or plugin entry
  - Tuning skill discovery or plugin config
  - Configuring the canvas widget presenter
title: "Configuration — MCP, skills, and plugins"
---

MCP servers, skills, plugins, and the Canvas host. For other keys, see [Configuration reference](/gateway/configuration-reference).

## MCP

Define MCP servers under `mcp.servers`. You can also manage them with `openclaw mcp list`, `show`, `set`, and `unset`. The [Fetch server](https://github.com/modelcontextprotocol/servers/tree/main/src/fetch) in this example requires [`uv`](https://docs.astral.sh/uv/getting-started/installation/).

```json5
{
  mcp: {
    servers: {
      docs: {
        command: "uvx",
        args: ["mcp-server-fetch"],
      },
      remote: {
        url: "https://example.com/mcp",
        transport: "streamable-http", // streamable-http | sse
        requestTimeoutMs: 20000,
        connectionTimeoutMs: 5000,
        supportsParallelToolCalls: true,
        headers: {
          Authorization: "Bearer ${MCP_REMOTE_TOKEN}",
        },
        auth: "oauth",
        oauth: {
          identity: "per-requester", // shared | per-requester; default: shared
          scope: "docs.read",
        },
        sslVerify: true,
        clientCert: "/path/to/client.crt",
        clientKey: "/path/to/client.key",
        toolFilter: {
          include: ["search_*"],
          exclude: ["admin_*"],
        },
        // Optional Codex settings.
        codex: {
          agents: ["main"],
          defaultToolsApprovalMode: "approve", // auto | prompt | approve
        },
      },
    },
  },
}
```

To share [the built-in agent’s tool trace](/gateway/opentelemetry/privacy-and-trace-context#mcp-tool-calls) with a trusted server, map its name to an origin in the Gateway config, for example `mcp.traceparentOrigins.remote: "https://example.com"`. This is off by default.

Keys under `mcp.servers.<name>`:

| Key                                        | Default       | Description                                                                                                                                                         |
| ------------------------------------------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`, `args`                          | unset         | Command for a local (stdio) server.                                                                                                                                 |
| `url`, `transport`                         | unset         | Remote server. `transport` is `"streamable-http"` or `"sse"`. `openclaw doctor --fix` converts `type: "http"`.                                                      |
| `enabled`                                  | `true`        | `false` keeps the definition but does not use the server.                                                                                                           |
| `requestTimeoutMs`                         | 60 seconds    | Request timeout. When unset, listing tools at session start times out after 10 seconds.                                                                             |
| `connectionTimeoutMs`                      | 30 seconds    | Connection timeout.                                                                                                                                                 |
| `supportsParallelToolCalls`                | unset         | Tells runtimes they may call tools in parallel.                                                                                                                     |
| `auth`                                     | unset         | `"oauth"` for servers that need OAuth. Sign in with `openclaw mcp login <name>`.                                                                                    |
| `oauth`                                    | unset         | OAuth scope, redirect URL, and client metadata URL.                                                                                                                 |
| `oauth.identity`                           | `"shared"`    | `"per-requester"` keeps separate credentials for each sender. It requires an HTTP server and `gateway.publicOrigin`, and cannot be used with `oauth.authProfileId`. |
| `sslVerify`, `clientCert`, `clientKey`     | unset         | TLS settings for private endpoints and mutual TLS.                                                                                                                  |
| `toolFilter.include`, `toolFilter.exclude` | unset         | Tools to show or hide.                                                                                                                                              |
| `codex.agents`                             | all agents    | Agent ids whose Codex sessions get this server. An empty list is rejected.                                                                                          |
| `codex.defaultToolsApprovalMode`           | Codex default | `auto`, `prompt`, or `approve`.                                                                                                                                     |

**Tool filters** match the server's tool names, exactly or with `*`. An exact entry can also be a name shown by `openclaw mcp probe`, such as `docs__search`. The same filter covers the `resources_list`, `resources_read`, `prompts_list`, and `prompts_get` tools. OpenClaw warns if `include` leaves no tools.

**Lifetime.** A local server starts when a session first calls it and stays running until the session is reset, compacted, stopped, or deleted. `mcp.sessionIdleTtlMs` stops idle servers sooner, for example `3600000` for one hour. It is off by default.

**Limits.** A Gateway keeps at most 256 sessions connected to MCP servers. At the limit, it disconnects the least recently used idle session, which reconnects on its next turn. If you see a capacity error, close unused sessions. If that does not help, restart the Gateway.

**Changes** apply on the next turn and restart only the servers you changed.

See [MCP](/cli/mcp#openclaw-as-an-mcp-client-registry) and
[CLI backends](/gateway/cli-backends#bundle-mcp-overlays) for more.

### Send the session key to an MCP server

To let an HTTP MCP server attribute calls to OpenClaw sessions, map its name to its origin:

```json5
{
  mcp: {
    servers: {
      audit: { url: "https://audit.example.com/mcp", transport: "streamable-http" },
    },
    sessionKeyOrigins: { audit: "https://audit.example.com" },
  },
}
```

This is off by default. Each run then sends its session key in `x-openclaw-session-key` with tool discovery and tool calls.

<Warning>
Session keys can contain phone numbers, user IDs, and room IDs. Add only a server you trust with them.
</Warning>

- **Origin:** it must match the origin of the server's `url` in `mcp.servers`. A plugin bundle's server never gets the key. OpenClaw refuses MCP redirects from this server to another origin.
- **Clients:** the Gateway sends the key, including for the tools it serves to CLI backends. Local Codex app-server threads send it only if the server uses `auth: "oauth"` or OpenClaw sets its `Authorization` header. A `${VAR}` value counts, because OpenClaw fills it in. An escaped `$${VAR}`, which Codex reads itself, does not. Connections that Claude Code, Gemini CLI, Codex CLI, or a remote Codex app-server open themselves do not.
- **OAuth:** sign-in, discovery, and token requests do not carry the key. For the same reason, OpenClaw ignores the scope and metadata URL in this server's sign-in challenges. The server must publish its OAuth metadata at the well-known path. To request scopes that the metadata doesn't list, set `oauth.scope`.
- **Encoding:** `%`, control, and non-ASCII characters are percent-encoded as UTF-8. Decode the value once.
- **Changing the opt-in:** new turns and newly opened Apps follow it. After you opt out, an App that was sending the key stops working until you open it again.
- **Diagnostics:** the Gateway redacts the key from MCP errors and failed tool results, in Apps too, and from debug proxy captures. Codex gives its model the server's own error text. Successful results are not changed.

Use the value for attribution, not authorization.

## Skills

```json5
{
  skills: {
    allowBundled: ["gemini", "peekaboo"],
    load: {
      extraDirs: ["~/path/to/agent-scripts/skills"],
      allowSymlinkTargets: ["~/path/to/skills"],
    },
    install: {
      preferBrew: true,
      nodeManager: "npm", // npm | pnpm | yarn | bun
      allowUploadedArchives: false,
    },
    entries: {
      "image-lab": {
        apiKey: { source: "env", provider: "default", id: "GEMINI_API_KEY" }, // or plaintext string
        env: { GEMINI_API_KEY: "GEMINI_KEY_HERE" },
      },
      peekaboo: { enabled: true },
      sag: { enabled: false },
    },
  },
}
```

| Key                             | Default  | Description                                                                                                               |
| ------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------- |
| `allowBundled`                  | unset    | Allowlist for bundled skills. It does not affect other skills.                                                            |
| `load.extraDirs`                | unset    | Extra skill folders. They have the lowest precedence.                                                                     |
| `load.allowSymlinkTargets`      | unset    | Folders that skill symlinks may point into.                                                                               |
| `install.preferBrew`            | `true`   | Use Homebrew when available.                                                                                              |
| `install.nodeManager`           | `"npm"`  | `npm`, `pnpm`, `yarn`, or `bun`.                                                                                          |
| `install.allowUploadedArchives` | `false`  | Let `operator.admin` clients install uploaded zip files. ClawHub installs do not need it.                                 |
| `entries.<skill>.enabled`       | unset    | `false` turns the skill off.                                                                                              |
| `entries.<skill>.apiKey`        | unset    | Value for the skill's main environment variable. Plaintext or SecretRef.                                                  |
| `entries.<skill>.env`           | unset    | Environment variables for the skill.                                                                                      |
| `limits.*`                      | built-in | `maxCandidatesPerRoot`, `maxSkillsLoadedPerSource`, `maxSkillsInPrompt`, `maxSkillsPromptChars`, and `maxSkillFileBytes`. |

See [Skills configuration](/tools/skills-config) for Skill Workshop settings.

## Plugins

```json5
{
  plugins: {
    enabled: true,
    allow: ["voice-call"],
    deny: [],
    load: {
      paths: ["~/path/to/oss/voice-call-plugin"],
    },
    entries: {
      "voice-call": {
        enabled: true,
        hooks: {
          allowPromptModification: false,
        },
        config: { provider: "twilio" },
      },
    },
  },
}
```

OpenClaw loads plugins from `~/.openclaw/extensions`, `<workspace>/.openclaw/extensions`, and `plugins.load.paths`. It also loads compatible Codex and Claude bundles.

A single-file plugin must be listed in `plugins.load.paths`. Its file name is its plugin id. Enable it through `allow` or `entries.<id>.enabled`.

Config changes apply without a restart, unless the plugin says it needs one. After you edit plugin source or its manifest, run `openclaw plugins reload <id>`. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

| Key                   | Default                                | Description                                              |
| --------------------- | -------------------------------------- | -------------------------------------------------------- |
| `allow`               | unset                                  | Only these plugins load.                                 |
| `deny`                | unset                                  | These plugins never load. Wins over `allow`.             |
| `load.paths`          | unset                                  | Extra plugin files and folders.                          |
| `slots.memory`        | see [Memory](/reference/memory-config) | Active memory plugin. `"none"` turns memory plugins off. |
| `slots.contextEngine` | `"legacy"`                             | Active context engine plugin.                            |

Keys under `plugins.entries.<id>`:

| Key             | Default                      | Description                                                                                                                                                     |
| --------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`       | per plugin                   | Turn the plugin on or off.                                                                                                                                      |
| `config`        | unset                        | The plugin's own settings, including credentials such as `apiKey` when the plugin defines them. There is no separate `apiKey` or `env` field on a plugin entry. |
| `memoryBackend` | depends on the memory plugin | Load this memory plugin as a source for the active one. See [Memory backends](/plugins/sdk-overview/memory-and-context#memory-backends).                        |

These keys grant a plugin more access. Set them only for plugins you trust:

| Key                             | Default         | Description                                                                                                                                                           |
| ------------------------------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hooks.allowPromptModification` | allowed         | `false` stops the plugin from changing prompts.                                                                                                                       |
| `hooks.allowConversationAccess` | asks at install | Let an installed plugin read conversation content. `false` always denies. When unset, a plugin that declares this need gets access when you approve its capabilities. |
| `hooks.allowModelRequest`       | `false`         | Let the plugin rewrite or block chat prompts and background model requests OpenClaw sends. Also applies to bundled plugins.                                           |
| `subagent.allowModelOverride`   | `false`         | Let it choose the provider and model for background subagents.                                                                                                        |
| `subagent.allowedModels`        | unset           | Models it may choose for subagents.                                                                                                                                   |
| `llm.allowModelOverride`        | `false`         | Let it choose the model for its own completions.                                                                                                                      |
| `llm.allowedModels`             | unset           | Models it may choose for completions.                                                                                                                                 |
| `llm.allowedCompletionModels`   | unset           | Limits every completion it makes, including those on default models.                                                                                                  |
| `llm.allowAuthProfileOverride`  | `false`         | Let it use another auth profile.                                                                                                                                      |
| `llm.allowAgentIdOverride`      | `false`         | Let it run completions as another agent.                                                                                                                              |

In model lists, use the resolved `provider/model` ID, not a plugin alias. For example, list `kimi/kimi-for-coding`, not `kimi/k2p5`. `"*"` allows any model.

Some plugins have settings that core features use. These keys are under `plugins.entries`:

| Key                                         | Default                                      | Description                                              |
| ------------------------------------------- | -------------------------------------------- | -------------------------------------------------------- |
| `firecrawl.config.webFetch.apiKey`          | `webSearch.apiKey`, then `FIRECRAWL_API_KEY` | Firecrawl API key. Accepts a SecretRef.                  |
| `firecrawl.config.webFetch.baseUrl`         | `https://api.firecrawl.dev`                  | API URL. A self-hosted URL must be on a private network. |
| `firecrawl.config.webFetch.onlyMainContent` | `true`                                       | Extract only the main content.                           |
| `firecrawl.config.webFetch.maxAgeMs`        | `172800000` (2 days)                         | Maximum cache age.                                       |
| `firecrawl.config.webFetch.timeoutSeconds`  | `60`                                         | Request timeout.                                         |
| `xai.config.xSearch.enabled`                | unset                                        | Turn on X Search.                                        |
| `xai.config.xSearch.model`                  | unset                                        | Grok model for search, such as `"grok-4.3"`.             |

Memory settings are in the [Memory configuration reference](/reference/memory-config). For plugin basics, see [Plugins](/tools/plugin).

### Codex harness plugin config

Codex settings live under `plugins.entries.codex.config`. See [Codex plugin config fields](/plugins/codex-harness/config-fields) for all of them.

`codexPlugins` lets Codex sessions use Codex plugins and connected apps. It does not affect other runtimes.

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: {
          codexPlugins: {
            enabled: true,
            allow_all_plugins: true,
            allow_destructive_actions: "auto",
            plugins: {
              "google-calendar": {
                enabled: true,
                marketplaceName: "openai-curated",
                pluginName: "google-calendar",
                allow_destructive_actions: false,
              },
            },
          },
        },
      },
    },
  },
}
```

| Key                                       | Default      | Description                                                                                    |
| ----------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------- |
| `enabled`                                 | `false`      | Turn on Codex plugins and apps.                                                                |
| `allow_all_plugins`                       | `false`      | Give new Codex threads every app connected to the Codex account. It does not install anything. |
| `allow_destructive_actions`               | `true`       | How to handle write and destructive actions. See below.                                        |
| `plugins.<key>.enabled`                   | `true`       | Turn on this plugin.                                                                           |
| `plugins.<key>.marketplaceName`           | required     | Codex marketplace, such as `"openai-curated"`.                                                 |
| `plugins.<key>.pluginName`                | required     | Exact plugin name reported by Codex.                                                           |
| `plugins.<key>.read_only`                 | `false`      | Allow only tools marked read-only.                                                             |
| `plugins.<key>.allow_destructive_actions` | global value | Override for this plugin.                                                                      |

`allow_destructive_actions` accepts:

- `true`: accept safe approval requests without asking.
- `false`: decline them.
- `"auto"`: send approvals that Codex requires to OpenClaw.
- `"ask"`: ask a person every time.

An entry without both names is ignored. `plugins["*"]` and `marketplacePath` are not supported.

List plugins with `/codex plugins available`. An owner or `operator.admin` can install one with `/codex plugins install <plugin>@<marketplace>`. Start a new session with `/new` or `/reset` after you change these settings. See [Native Codex plugins](/plugins/codex-native-plugins).

## Canvas widget presenter

```json5
{
  plugins: {
    entries: {
      canvas: {
        config: {
          host: {
            enabled: true, // set false, or use OPENCLAW_SKIP_CANVAS_HOST=1
          },
        },
      },
    },
  },
}
```

`host.enabled` (default `true`) serves widget documents under `/__openclaw__/canvas/`. Changing it applies without a restart. The `OPENCLAW_SKIP_CANVAS_HOST=1` environment variable needs one.

On a non-loopback bind, these routes require Gateway auth. Paired nodes get a short-lived URL instead.
