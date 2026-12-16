---
summary: "Install and use Agent Plugins, Codex, Claude, and Cursor bundles as OpenClaw plugins"
read_when:
  - You want to install an Agent Plugins, Codex, Claude, or Cursor-compatible bundle
  - You need to understand how OpenClaw maps bundle content into native features
  - You are debugging bundle detection or missing capabilities
title: "Plugin bundles"
---

OpenClaw can install plugins from four external formats: the vendor-neutral
[**Agent Plugins**](https://agent-plugins.org) standard, plus **Codex**,
**Claude**, and **Cursor**. These are called **bundles** - content and metadata
packs that OpenClaw maps into native features like skills, hooks, and MCP tools.

<Info>
  Bundles are **not** the same as native OpenClaw plugins. Native plugins run
  in-process and can register any capability. Bundles are content packs with
  selective feature mapping and a narrower trust boundary.
</Info>

## Why bundles exist

Many useful plugins are published in the Agent Plugins, Codex, Claude, or
Cursor format. Instead of requiring authors to rewrite them as native OpenClaw
plugins, OpenClaw detects these formats and maps their supported content into
the native feature set. You can install an Agent Plugins package, a Claude
command pack, or a Codex skill bundle and use it immediately.

## Install a bundle

<Steps>
  <Step title="Install from a directory, archive, or marketplace">
    ```bash
    # Local directory
    openclaw plugins install ./my-bundle

    # Archive
    openclaw plugins install ./my-bundle.tgz

    # Claude marketplace
    openclaw plugins marketplace list <source>
    openclaw plugins install <plugin> --marketplace <source>
    ```

    `<source>` is a local marketplace path/repo or a git/GitHub source.

  </Step>

  <Step title="Verify detection">
    ```bash
    openclaw plugins list
    openclaw plugins inspect <id>
    ```

    Bundles show `Format: bundle` plus a `Bundle format:` value of
    `agent (Agent Plugins)`, `codex`, `claude`, or `cursor`.

  </Step>

  <Step title="Use the bundle">
    <a id="restart-and-use" />
    Installation applies to the running local Gateway without restarting it.
    Start the Gateway if it was stopped. See
    [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).
    Mapped features (skills, hooks, MCP tools, LSP defaults) are available in the next session.

  </Step>
</Steps>

## What OpenClaw maps from bundles

Not every bundle feature runs in OpenClaw. Here is what works and what is
detected but not wired.

### Supported now

| Feature                  | How it maps                                                                                       | Applies to     |
| ------------------------ | ------------------------------------------------------------------------------------------------- | -------------- |
| Skill content            | Bundle skill roots load as normal OpenClaw skills                                                 | All formats    |
| Commands                 | `commands/` and `.cursor/commands/` treated as skill roots                                        | Claude, Cursor |
| Agents and output styles | Claude `agents/` and `output-styles/` treated as skill roots                                      | Claude         |
| Hook packs               | OpenClaw-style `HOOK.md` + `handler.ts` layouts                                                   | Claude, Codex  |
| MCP tools                | Bundle MCP config merged into embedded OpenClaw settings; supported stdio and HTTP servers loaded | All formats    |
| Env contract             | `PLUGIN_ROOT` and `PLUGIN_DATA` env vars plus placeholder expansion for stdio MCP servers         | Agent Plugins  |
| LSP servers              | Claude `.lsp.json` and manifest-declared `lspServers` merged into embedded OpenClaw LSP defaults  | Claude         |
| Settings                 | Claude `settings.json` imported as embedded OpenClaw defaults                                     | Claude         |

For bundles installed from ClawHub, the Control UI prefers the exact installed release’s name, summary, detail text, icon, and recommended prompts. OpenClaw saves these display fields at install or update time. Missing or invalid fields fall back to the local bundle; local and Git installs use their own metadata. This does not change the bundle’s ID, permissions, or enabled features.

#### Recommended prompts

Codex bundles can advertise starter prompts with `interface.defaultPrompt` in
`.codex-plugin/plugin.json`. OpenClaw accepts a string or an array of up to three
non-empty strings. Portable Agent Plugins use the same field under
`extensions["com.openai"].interface.defaultPrompt` in root `plugin.json`.

These normalize to OpenClaw's [recommended prompt metadata](/plugins/manifest#recommended-prompts).
Whitespace is trimmed and collapsed to single spaces before enforcing the limit
of 128 Unicode code points per prompt.
An invalid declaration is ignored as a whole with a warning, not silently shortened.
Reading these recommendations never executes bundle content.

#### Skill content

- Bundle skill roots load as normal OpenClaw skill roots.
- Claude `commands/`, `agents/`, and `output-styles/` roots are treated as
  additional skill roots.
- Cursor `commands/` and `.cursor/commands/` are also skill roots.

Markdown files in a bundle's command directory appear as slash commands. For
example, an enabled Cursor bundle's `commands/triage.md` adds `/triage`
to chat. No separate `SKILL.md` is required.

#### Hook packs

Bundle hook roots are collection directories. Put each hook's `HOOK.md` and
`handler.ts` or `handler.js` in its own child directory, such as `hooks/my-hook/`,
and declare `hooks/` as the root. Declaring the hook's leaf directory directly does
not load it.

Plugin inspection lists these hook packs separately from detected JSON automation.
Claude `hooks/hooks.json` remains in the declared capabilities, but does not appear
as a supported hook. A bundle containing both layouts keeps its OpenClaw hook packs.
Inspection does not execute handlers or prove that the running Gateway loaded them.

#### Embedded OpenClaw settings

Claude `settings.json` is imported as default embedded OpenClaw settings when
the bundle is enabled. OpenClaw sanitizes shell override keys before applying
them:

- `shellPath`
- `shellCommandPrefix`

#### Embedded OpenClaw LSP

- Enabled Claude bundles can contribute LSP server config.
- OpenClaw loads `.lsp.json` plus any manifest-declared `lspServers` paths.
- Bundle LSP config is merged into the effective embedded OpenClaw LSP
  defaults.
- Runtime tool allowlists can select bundle LSP tools with `bundle-lsp`,
  `group:plugins`, or matching `lsp_*` names and globs. Each independent
  restriction must permit the tool.
- Only supported stdio-backed LSP servers are runnable; unsupported
  transports still show up in `openclaw plugins inspect <id>`.
- LSP servers do not inherit the Gateway environment; see
  [LSP server environment](/plugins/bundles#lsp-server-environment).
- Canceling a turn or compaction cancels pending LSP startup, stops additional
  servers from starting, and cleans up servers already acquired by that operation.

#### LSP server environment

Bundle LSP servers start from an allowlisted environment, not the full Gateway
environment:

- The process essentials stdio MCP servers get: `HOME`, `LOGNAME`, `PATH`,
  `TERM`, `USER` (the standard system variables on Windows).
- Locale and temp: `LANG`, `LANGUAGE`, `LC_*`, `TZ`, `TMPDIR`, `TMP`, `TEMP`.
- XDG base directories: `XDG_CACHE_HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`,
  `XDG_STATE_HOME`, `XDG_RUNTIME_DIR`, `XDG_CONFIG_DIRS`, `XDG_DATA_DIRS`.
- Toolchain locations: `GOROOT`, `GOMODCACHE`, `GOBIN`, `JAVA_HOME`,
  `RUSTUP_HOME`, `RUSTUP_TOOLCHAIN`.
- Then the server's own `env` from its `.lsp.json` entry.

Provider API keys, Gateway and hook tokens, secret-manager credentials, and
every other Gateway variable are not passed. The host exec env policy applies
on top: it drops inherited `GOPATH` and `CARGO_HOME`, and it refuses some names
even in the server's `env`, including proxy variables (`HTTP_PROXY`,
`HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`), CA bundle variables (`SSL_CERT_FILE`,
`SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`),
`GRADLE_USER_HOME`, `VIRTUAL_ENV`, `PYTHONPATH`, `NODE_OPTIONS`, `NODE_PATH`,
and Go settings such as `GOPATH`, `GOFLAGS`, `GOPROXY`, and `GOPRIVATE`.

To pass a variable a language server needs:

- If the policy allows it (for example `CARGO_TARGET_DIR`, `DOTNET_ROOT`, or
  `ANDROID_HOME`), add it to that server's `env` in the bundle's `.lsp.json`:

  ```json
  {
    "lspServers": {
      "kotlin": {
        "command": "kotlin-language-server",
        "env": { "ANDROID_HOME": "/opt/android-sdk" }
      }
    }
  }
  ```

- If the policy refuses it, the server has to set it itself, for example by
  pointing its `command` at a wrapper script that exports the variable and then
  runs the language server.

When a server starts, the Gateway logs one warning per server naming commonly
needed variables (proxy, CA bundle, Python, Node, Go, Rust, JVM, .NET, and
Android settings) that are set in the Gateway environment but not passed, and
whether the server's `env` can supply them. `openclaw doctor` prints the same
names for configured bundle LSP servers. Both print variable names only, never
values, and skip names that look like secrets.

### Detected but not executed

These are recognized and shown in diagnostics, but OpenClaw does not run them:

- Claude `hooks/hooks.json` automation
- Cursor `.cursor/agents`, `.cursor/hooks.json`, `.cursor/rules`
- Codex `.app.json` metadata beyond capability reporting

## MCP for embedded OpenClaw

- Enabled bundles can contribute MCP server config.
- Stdio commands default their working directory to the plugin config directory.
  Remote HTTP servers do not receive an implicit working directory.
- OpenClaw merges bundle MCP config into the effective embedded OpenClaw
  settings as `mcpServers`.
- OpenClaw exposes supported bundle MCP tools during embedded OpenClaw agent
  turns by launching stdio servers or connecting to HTTP servers.
- The `coding` and `messaging` tool profiles include bundle MCP tools by
  default; use `tools.deny: ["bundle-mcp"]` to opt out for an agent or gateway.
- Project-local embedded agent settings still apply after bundle defaults, so
  workspace settings can override bundle MCP entries when needed.
- Bundle MCP tool catalogs are sorted in a fixed order before registration, so
  upstream `listTools()` order changes do not thrash prompt-cache tool blocks.

### Transports

MCP servers can use stdio or HTTP transport.

**Stdio** launches a child process:

```json
{
  "mcp": {
    "servers": {
      "my-server": {
        "command": "node",
        "args": ["server.js"],
        "env": { "PORT": "3000" }
      }
    }
  }
}
```

**HTTP** connects to a running MCP server, defaulting to `sse` unless
`streamable-http` is requested:

```json
{
  "mcp": {
    "servers": {
      "my-server": {
        "url": "http://localhost:3100/mcp",
        "transport": "streamable-http",
        "headers": {
          "Authorization": "Bearer ${MY_SECRET_TOKEN}"
        },
        "connectionTimeoutMs": 30000
      }
    }
  }
}
```

- `transport` accepts `"streamable-http"` or `"sse"`; omitted defaults to `sse`.
- `type: "http"` is a CLI-native downstream shape; use `transport: "streamable-http"` in OpenClaw config. `openclaw mcp set` and `openclaw doctor --fix` normalize the common alias.
- Only `http:` and `https:` URL schemes are allowed.
- `headers` values support `${ENV_VAR}` interpolation.
- A server entry with both `command` and `url` is rejected.
- URL credentials (userinfo and query params) are redacted from tool
  descriptions and logs.
- `connectionTimeoutMs` overrides the default 30-second connection timeout for
  both stdio and HTTP transports. Request timeout defaults to 60 seconds and
  can be overridden with `requestTimeoutMs`. Tool listing (`tools/list`) at
  session start uses `requestTimeoutMs` when it is set, and 10 seconds
  otherwise.

### Python stdio servers in Agent Plugins bundles

Supply the Python interpreter and the server's dependencies before enabling the
bundle. OpenClaw launches the configured executable; it does not install Python
or run `pip` for you.

For an Agent Plugins bundle with a root `plugin.json`, put this configuration in
`mcp.json`. This format uses `mcpServers` and `type`, rather than the embedded
OpenClaw `mcp.servers` shape above:

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  "mcpServers": {
    "python-tools": {
      "type": "stdio",
      "command": "python",
      "args": ["${PLUGIN_ROOT}/server.py", "--data-dir", "${PLUGIN_DATA}"]
    }
  }
}
```

This example assumes the bundle ships `server.py` with a `--data-dir` argument;
replace both with your server's entry point and arguments. OpenClaw expands
`${PLUGIN_ROOT}` and `${PLUGIN_DATA}` in `args`, `env` values, and `cwd` in one
pass and supplies both variables to the subprocess. This is bundle placeholder
expansion, not shell expansion. Keep mutable data under `PLUGIN_DATA`, outside
the replaceable bundle source in `PLUGIN_ROOT`.

The `command` must be a bare executable name or a `./`-relative path inside the
plugin; an absolute virtual-environment executable path is invalid in this
format. For `command: "python"`, put the intended interpreter's directory on the
Gateway process's `PATH`. If using a virtual environment, that directory is
`bin` on Unix or `Scripts` on Windows. Activating a venv in an interactive shell
does not change an already running Gateway service's environment; configure
the service's `PATH` and restart it. If using the Windows `py` launcher, put
launcher options such as `-3` in `args`, not in `command`, and verify that the
selected interpreter has the required dependencies.

`openclaw plugins inspect <id>` confirms detection and configuration support,
not successful Python startup or tool execution. After enabling the bundle,
start a new agent session and invoke one of its tools to verify the full path.

### Tool naming

OpenClaw registers bundle MCP tools with provider-safe names in the form
`serverName__toolName`. For example, a server keyed `"vigil-harbor"` exposing a
`memory_search` tool registers as `vigil-harbor__memory_search`.

- Characters outside `A-Za-z0-9_-` are replaced with `-`.
- Fragments that would start with a non-letter get a letter prefix, so numeric
  server keys such as `12306` become provider-safe tool prefixes.
- Server prefixes are capped at 30 characters.
- Full tool names are capped at 64 characters.
- Empty server names fall back to `mcp`.
- Colliding sanitized names are disambiguated with numeric suffixes.
- Final exposed tool order is sorted by safe name, keeping repeated
  embedded-agent turns cache-stable.
- Profile filtering treats every tool from one bundle MCP server as
  plugin-owned by `bundle-mcp`, so profile allow/deny lists can reference
  either individual exposed tool names or the `bundle-mcp` plugin key.

## Bundle formats

<AccordionGroup>
  <Accordion title="Agent Plugins bundles">
    Marker: `plugin.json` at the package root, per the open
    [Agent Plugins 1.0.0 standard](https://agent-plugins.org)

    Optional content: `skills/`, `mcp.json`

    Format behavior:

    - The manifest is strict JSON (not JSON5). OpenClaw requires a non-empty
      `name`; other manifest fields are optional and unknown fields are ignored
    - Immediate child directories of `skills/` that contain a `SKILL.md` load as
      skills; children without one are skipped with a warning, and deeper
      directories are not scanned
    - `mcp.json` must declare the 1.0.0 `$schema` and an `mcpServers` object
      only; `stdio`, `streamable-http`, and legacy `sse` transports are
      supported
    - stdio servers launch with `PLUGIN_ROOT` (the plugin root) and
      `PLUGIN_DATA` (a persistent per-plugin data directory OpenClaw creates
      under its state dir) in their environment; `${PLUGIN_ROOT}` and
      `${PLUGIN_DATA}` placeholders expand in `args`, `env` values, and `cwd`
      in a single pass
    - A stdio `command` must be a bare executable name or a `./`-relative path
      inside the plugin; `cwd` must stay inside `PLUGIN_ROOT` or `PLUGIN_DATA`
    - Invalid `mcp.json` disables MCP for the plugin with a diagnostic while
      skills keep loading; invalid individual server entries are skipped
    - `.mcp.json` (dot-prefixed) and inline manifest `mcpServers` are **not**
      read for this format; the standard's closed schema wins
    - OpenClaw reads `extensions["ai.openclaw"]`; it supports only
      `activation` with the same semantics as other bundle manifests
    - Other manifest extension namespaces are ignored and reserved for their
      clients
    - Reverse-domain client directories are ignored and reserved

  </Accordion>

  <Accordion title="Codex bundles">
    Markers: `.codex-plugin/plugin.json`

    Optional content: `skills/`, `hooks/`, `.mcp.json`, `.app.json`

    Codex bundles fit OpenClaw best when they use skill roots and OpenClaw-style
    hook-pack directories (`HOOK.md` + `handler.ts`).

  </Accordion>

  <Accordion title="Claude bundles">
    Two detection modes:

    - **Manifest-based:** `.claude-plugin/plugin.json`
    - **Manifestless:** default Claude layout (`skills/`, `commands/`, `agents/`, `hooks/`, `.mcp.json`, `.lsp.json`, `settings.json`)

    `output-styles/` is not a detection marker. A bundle whose only content is
    `output-styles/` is not recognized as a Claude bundle. Add
    `.claude-plugin/plugin.json`, or one of the markers above, so detection
    succeeds. Detection runs before manifest loading, so an undetected
    directory never reaches the component paths below.

    Claude-specific behavior:

    - `commands/`, `agents/`, and `output-styles/` are treated as skill content
    - `settings.json` is imported into embedded OpenClaw settings (shell override keys are sanitized)
    - `.mcp.json` exposes supported stdio tools to embedded OpenClaw
    - `.lsp.json` plus manifest-declared `lspServers` paths load into embedded OpenClaw LSP defaults
    - `hooks/hooks.json` is detected but not executed
    - Custom component paths in the manifest are additive; they extend defaults, not replace them

  </Accordion>

  <Accordion title="Cursor bundles">
    Markers: `.cursor-plugin/plugin.json`

    Optional content: `skills/`, `commands/`, `.cursor/commands/`, `.cursor/agents/`, `.cursor/rules/`, `.cursor/hooks.json`, `.mcp.json`

    - Markdown files in `commands/` and `.cursor/commands/` appear as slash commands
    - `.cursor/rules/`, `.cursor/agents/`, and `.cursor/hooks.json` are detect-only

  </Accordion>
</AccordionGroup>

## Detection precedence

OpenClaw checks for native plugin format first:

1. `openclaw.plugin.json` or a valid `package.json` with `openclaw.extensions` - treated as a **native plugin**
2. Client-specific bundle markers (`.codex-plugin/`, `.cursor-plugin/`, `.claude-plugin/`) - treated as a **bundle** in that format
3. A root `plugin.json` - treated as an **Agent Plugins bundle**
4. Default manifestless Claude layout (`skills/`, `commands/`, `.mcp.json`, ...) - treated as a **Claude bundle**

If a package carries both a client-specific marker and a root `plugin.json`,
the client-specific format wins so its richer mappings (commands, hooks,
settings) are preserved. If a directory contains both a native manifest and
bundle markers, OpenClaw uses the native path. This prevents dual-format
packages from being partially installed as bundles.

A package that ships a client-specific bundle marker and an
`openclaw.plugin.json` without `openclaw.extensions` has no native runtime
entry, so it loads as a bundle. The plugin id still comes from the bundle
manifest. When the `id` in `openclaw.plugin.json` matches that plugin id,
OpenClaw shows its `name` as the plugin's display name.

## Runtime dependencies and cleanup

- Third-party compatible bundles do not get startup `npm install` repair. They
  should be installed through `openclaw plugins install` and ship everything
  they need in the installed plugin directory.
- OpenClaw-owned bundled plugins are either shipped lightweight in core or
  downloadable through the plugin installer. Gateway startup never runs a
  package manager for them.
- `openclaw doctor --fix` removes stale local bundled-plugin install records
  and can recover downloadable plugins that are missing from the local plugin
  index when config still references them.

## Security

Bundles have a narrower trust boundary than native plugins:

- OpenClaw does **not** load arbitrary bundle runtime modules in-process.
- Skills and hook-pack paths must stay inside the plugin root (boundary-checked).
- Settings files are read with the same boundary checks.
- Supported stdio MCP servers may be launched as subprocesses.

This makes bundles safer by default, but you should still treat third-party
bundles as trusted content for the features they do expose.

## Troubleshooting

<AccordionGroup>
  <Accordion title="Bundle is detected but capabilities do not run">
    Run `openclaw plugins inspect <id>`. If a capability is listed but marked as
    not wired, that is a product limit, not a broken install.
  </Accordion>

  <Accordion title="Claude command, agent, or output-style files do not appear">
    Make sure the bundle is enabled and the markdown files are inside a detected
    `skills/`, `commands/`, `agents/`, or `output-styles/` root. All four load
    through the same skill loader.
  </Accordion>

  <Accordion title="Claude settings do not apply">
    Only embedded OpenClaw settings from `settings.json` are supported. OpenClaw does
    not treat bundle settings as raw config patches.
  </Accordion>

  <Accordion title="Claude hooks do not execute">
    `hooks/hooks.json` is detect-only. If you need runnable hooks, use the
    OpenClaw hook-pack layout or ship a native plugin.
  </Accordion>
</AccordionGroup>

## Related

- [Install and Configure Plugins](/tools/plugin)
- [Building Plugins](/plugins/building-plugins) - create a native plugin
- [Plugin Manifest](/plugins/manifest) - native manifest schema
