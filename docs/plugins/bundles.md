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

<a id="why-bundles-exist" />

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

#### Recommended prompts

Codex bundles can advertise starter prompts with `interface.defaultPrompt` in
`.codex-plugin/plugin.json`. OpenClaw accepts a string or an array of up to three
non-empty strings. Portable Agent Plugins use the same field under
`extensions["com.openai"].interface.defaultPrompt` in root `plugin.json`.

These normalize to OpenClaw's [recommended prompt metadata](/plugins/manifest#recommended-prompts).
Each prompt can have up to 128 Unicode code points. An invalid declaration is ignored as
a whole with a warning.

#### Skill content

Claude agents also load from flat Markdown files such as `agents/reviewer.md`.
Manifest-declared agent paths are additive. Existing `<name>/SKILL.md` layouts
continue to work and can include supporting files; flat agents load only their
Markdown instruction file.

##### v1 worker reference limit

Workers receiving v1 skill bundles preserve directory-reference rewriting, even
for folders containing only `SKILL.md`. Absolute paths ending in `agents/<name>.md`
get exact instruction-file rewrites instead, except `skill.md` and `skills.md`
spellings in any case, which retain legacy directory handling. Directory-style
prefix rewrites can still affect other references beneath that prefix; exact
instruction references are handled first.

The v1 bundle does not identify file-only admission. An explicitly selected
`SKILL.md`, a custom or nested agent path, or a logical workspace location without
its original path can therefore get directory-style reference rewrites. Conversely,
a custom directory instruction stored as `agents/<name>.md` can receive exact-file
rewrites. Prefer direct instruction-file references for standalone agents and
`<name>/SKILL.md` layouts when directory-relative references are needed.

This is a text-reference limitation: flat agents still load and copy only their
selected instruction. Rewriting a sibling path does not copy that sibling or
authorize reading its source. Local and attached-workspace paths that retain
file-scope metadata keep their exact mapping.

Markdown files in a bundle's command directory appear as slash commands. For
example, an enabled Cursor bundle's `commands/triage.md` adds `/triage`
to chat. No separate `SKILL.md` is required.

#### Hook packs

Bundle hook roots are collection directories. Put each hook's `HOOK.md` and
`handler.ts` or `handler.js` in its own child directory, such as `hooks/my-hook/`,
and declare `hooks/` as the root. Declaring the hook's leaf directory directly does
not load it.

Plugin inspection lists hook packs separately from detected JSON automation. It does
not run handlers or prove that the running Gateway loaded them.

#### Embedded OpenClaw settings

Claude `settings.json` is imported as default embedded OpenClaw settings when
the bundle is enabled. The shell override keys `shellPath` and `shellCommandPrefix` are
sanitized first.

#### Embedded OpenClaw LSP

- OpenClaw loads `.lsp.json` plus any manifest-declared `lspServers` paths from enabled
  Claude bundles.
- Tool allowlists can select bundle LSP tools with `bundle-lsp`, `group:plugins`, or
  matching `lsp_*` names and globs. Each independent restriction must permit the tool.
- Only stdio LSP servers run. Unsupported transports still show up in
  `openclaw plugins inspect <id>`.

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

When a server starts, the Gateway logs one warning that names commonly needed variables
it did not pass, and whether the server's `env` can supply them. `openclaw doctor` prints
the same names. Neither prints values.

### Detected but not executed

These are recognized and shown in diagnostics, but OpenClaw does not run them:

- Claude `hooks/hooks.json` automation
- Cursor `.cursor/agents`, `.cursor/hooks.json`, `.cursor/rules`
- Codex `.app.json` metadata beyond capability reporting

## MCP for embedded OpenClaw

- Supported MCP servers from enabled bundles are available during embedded OpenClaw agent
  turns.
- Stdio commands default their working directory to the plugin config directory.
- The `coding` and `messaging` tool profiles include bundle MCP tools by
  default; use `tools.deny: ["bundle-mcp"]` to opt out for an agent or gateway.
- Workspace embedded agent settings override bundle MCP entries.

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

- `transport` accepts `"streamable-http"` or `"sse"`; omitted defaults to `sse`. The common alias `type: "http"` is fixed by `openclaw mcp set` and `openclaw doctor --fix`.
- Only `http:` and `https:` URL schemes are allowed.
- `headers` values support `${ENV_VAR}` interpolation.
- A server entry with both `command` and `url` is rejected.
- URL credentials are redacted from tool descriptions and logs.

| Timeout               | Default    | Applies to                                                                             |
| --------------------- | ---------- | -------------------------------------------------------------------------------------- |
| `connectionTimeoutMs` | 30 seconds | Connecting over stdio or HTTP                                                          |
| `requestTimeoutMs`    | 60 seconds | Requests. Tool listing at session start uses this value when set, otherwise 10 seconds |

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

Replace `server.py` and `--data-dir` with your server's entry point and arguments.
OpenClaw expands `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` in `args`, `env` values, and
`cwd`, and passes both variables to the subprocess. Keep mutable data under
`PLUGIN_DATA`; files in `PLUGIN_ROOT` can be replaced.

The `command` must be a bare executable name or a `./`-relative path inside the
plugin, not an absolute path. For `command: "python"`:

- Put the interpreter's directory on the Gateway service's `PATH`, then restart the
  Gateway. For a virtual environment, that is `bin` on Unix or `Scripts` on Windows.
  Activating a venv in your shell does not change a running service.
- For the Windows `py` launcher, put options such as `-3` in `args`, not in `command`.

`openclaw plugins inspect <id>` does not prove that Python starts. Start a new agent
session and invoke one of the tools to check.

### Tool naming

OpenClaw registers bundle MCP tools with provider-safe names in the form
`serverName__toolName`. For example, a server keyed `"vigil-harbor"` exposing a
`memory_search` tool registers as `vigil-harbor__memory_search`.

- Characters outside `A-Za-z0-9_-` are replaced with `-`.
- Fragments that would start with a non-letter get a letter prefix.
- Server prefixes are capped at 30 characters, and full tool names at 64.
- Empty server names fall back to `mcp`.
- Colliding names get numeric suffixes.
- Allow and deny lists can use individual tool names or the `bundle-mcp` plugin key.

## Bundle formats

<AccordionGroup>
  <Accordion title="Agent Plugins bundles">
    Marker: `plugin.json` at the package root, per the open
    [Agent Plugins 1.0.0 standard](https://agent-plugins.org)

    Optional content: `skills/`, `mcp.json`

    Format behavior:

    - The manifest is strict JSON (not JSON5) and needs a non-empty `name`; unknown
      fields are ignored
    - Immediate child directories of `skills/` that contain a `SKILL.md` load as
      skills; deeper directories are not scanned
    - `mcp.json` must declare the 1.0.0 `$schema` and an `mcpServers` object
      only; `stdio`, `streamable-http`, and legacy `sse` transports are
      supported
    - A stdio `command` must be a bare executable name or a `./`-relative path
      inside the plugin; `cwd` must stay inside `PLUGIN_ROOT` or `PLUGIN_DATA`
    - Invalid `mcp.json` disables MCP for the plugin with a diagnostic while
      skills keep loading; invalid individual server entries are skipped
    - `.mcp.json` (dot-prefixed) and inline manifest `mcpServers` are **not**
      read for this format
    - `extensions["ai.openclaw"]` supports only `activation`; other extension
      namespaces are ignored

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

    A bundle whose only content is `output-styles/` is not detected. Add
    `.claude-plugin/plugin.json` or one of the markers above.

    Claude-specific behavior:

    - `commands/`, `agents/`, and `output-styles/` are treated as skill content
    - A `commands` map in `plugin.json`, such as `{"triage": {"source": "./actions/triage.md"}}`, adds each entry's `source` file as a slash command named by its key (`/triage`). Files in `commands/` keep their file-name commands too, so a listed file there answers to both names. Entries that set inline `content` instead of `source` are not loaded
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

A client-specific format wins over a root `plugin.json`, and a native manifest wins over
bundle markers.

A package that has a client-specific bundle marker and an `openclaw.plugin.json` without
`openclaw.extensions` loads as a bundle. The plugin id comes from the bundle manifest.
When the `id` in `openclaw.plugin.json` matches it, OpenClaw shows that file's `name`.

## Runtime dependencies and cleanup

- Install third-party bundles through `openclaw plugins install`. They must ship
  everything they need; Gateway startup never runs `npm install` for them.
- `openclaw doctor --fix` removes stale local bundled-plugin install records
  and can recover missing downloadable plugins that config still references.

## Security

Bundles have a narrower trust boundary than native plugins:

- OpenClaw does **not** load arbitrary bundle runtime modules in-process.
- Skills, hook-pack, and settings paths must stay inside the plugin root.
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
