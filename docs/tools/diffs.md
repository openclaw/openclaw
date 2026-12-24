---
summary: "Read-only diff viewer and file renderer for agents (optional plugin tool)"
title: "Diffs"
sidebarTitle: "Diffs"
read_when:
  - You want agents to show code or markdown edits as diffs
  - You want a browser-ready viewer URL or a rendered diff file
  - You need controlled, temporary diff artifacts with secure defaults
---

`diffs` is an optional plugin tool that turns before/after text or a unified patch into a read-only diff.
It returns a viewer URL, a PNG or PDF file, or both.

The [Control UI](/web/control-ui) already shows tool and session diffs without this plugin. Install
`diffs` when you need viewer links or attachments for other channels.

## Quick start

<Steps>
  <Step title="Install the plugin">
    ```bash
    openclaw plugins install @openclaw/diffs
    ```

    Installation applies to a running Gateway automatically; otherwise it takes effect
    on the next startup. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).
    Use `npm:@openclaw/diffs` to install directly from npm.

  </Step>
  <Step title="Enable the plugin">
    ```json5
    {
      plugins: {
        entries: {
          diffs: {
            enabled: true,
          },
        },
      },
    }
    ```
  </Step>
  <Step title="Pick a mode">
    <Tabs>
      <Tab title="view">
        Browser flows: agents call `diffs` with `mode: "view"` and open `details.viewerUrl` in a browser.
      </Tab>
      <Tab title="file">
        Chat file delivery: agents call `diffs` with `mode: "file"` and send `details.filePath` with `message` using `path` or `filePath`.
      </Tab>
      <Tab title="both">
        Combined (default): agents call `diffs` with `mode: "both"` to get both artifacts in one call.
      </Tab>
    </Tabs>
  </Step>
</Steps>

## Disable built-in system guidance

The plugin adds a short instruction to the agent's system prompt. To keep the tool and skill without that
instruction:

```json5
{
  plugins: {
    entries: {
      diffs: {
        enabled: true,
        hooks: {
          allowPromptModification: false,
        },
      },
    },
  },
}
```

## Tool input reference

All fields are optional unless noted.

<ParamField path="before" type="string">
  Original text. Required with `after` when `patch` is omitted.
</ParamField>
<ParamField path="after" type="string">
  Updated text. Required with `before` when `patch` is omitted.
</ParamField>
<ParamField path="patch" type="string">
  Unified diff text. Mutually exclusive with `before` and `after`.
</ParamField>
<ParamField path="path" type="string">
  Display filename for before/after mode.
</ParamField>
<ParamField path="lang" type="string">
  Language override hint for before/after mode. Unknown values and languages outside the default viewer set fall back to plain text unless the
  Diffs Language Pack plugin is installed.
</ParamField>
<ParamField path="title" type="string">
  Viewer title override.
</ParamField>
<ParamField path="mode" type='"view" | "file" | "both"'>
  Output mode. Defaults to plugin default `defaults.mode` (`both`). Deprecated alias: `"image"` behaves identically to `"file"`.
</ParamField>
<ParamField path="theme" type='"light" | "dark"'>
  Viewer theme. Defaults to plugin default `defaults.theme`.
</ParamField>
<ParamField path="layout" type='"unified" | "split"'>
  Diff layout. Defaults to plugin default `defaults.layout`.
</ParamField>
<ParamField path="expandUnchanged" type="boolean">
  Expand unchanged sections when full context is available. Per-call option only (not a plugin default key).
</ParamField>
<ParamField path="fileFormat" type='"png" | "pdf"'>
  Rendered file format. Defaults to plugin default `defaults.fileFormat`.
</ParamField>
<ParamField path="fileQuality" type='"standard" | "hq" | "print"'>
  Quality preset for PNG/PDF rendering.
</ParamField>
<ParamField path="fileScale" type="number">
  Device scale override (`1`-`4`).
</ParamField>
<ParamField path="fileMaxWidth" type="number">
  Max render width in CSS pixels (`640`-`2400`).
</ParamField>
<ParamField path="ttlSeconds" type="number" default="1800">
  Artifact TTL in seconds for viewer and standalone file outputs. Max `21600`.
</ParamField>
<ParamField path="baseUrl" type="string">
  Viewer URL origin override. Overrides plugin `viewerBaseUrl`. Must be `http` or `https`, no query/hash.
</ParamField>

<AccordionGroup>
  <Accordion title="Validation and limits">
    - `before`/`after`: max 512 KiB each.
    - `patch`: max 2 MiB.
    - `path`: max 2048 bytes.
    - `lang`: max 128 bytes.
    - `title`: max 1024 bytes.
    - Patch complexity cap: max 128 files and 120000 total lines.
    - `patch` together with `before`/`after` is rejected.
    - Rendered file safety limits (PNG and PDF):
      - `fileQuality: "standard"`: max 8 MP (8,000,000 rendered pixels).
      - `fileQuality: "hq"`: max 14 MP.
      - `fileQuality: "print"`: max 24 MP.
      - PDF also caps at 50 pages.

  </Accordion>
</AccordionGroup>

## Syntax highlighting

Built-in languages:

`javascript`, `typescript`, `tsx`, `jsx`, `json`, `markdown`, `yaml`, `css`, `html`, `sh`, `python`, `go`, `rust`, `java`, `c`, `cpp`, `csharp`, `php`, `sql`, `docker`, `ruby`, `swift`, `kotlin`, `r`, `dart`, `lua`, `powershell`, `xml`, and `toml`.

Install the Diffs Language Pack plugin for more languages (Astro, Vue, Svelte, MDX, GraphQL, Terraform/HCL, Nix, Clojure, Elixir, Haskell, OCaml, Scala, Zig, Solidity, Verilog/VHDL, Fortran, MATLAB, LaTeX, Mermaid, Sass/Less/SCSS, Nginx, Apache, CSV, dotenv, INI, diff, and more):

```bash
openclaw plugins install @openclaw/diffs-language-pack
```

Without the pack, other languages show as plain text. See [Diffs Language Pack plugin](/plugins/reference/diffs-language-pack).

## Output details contract

All results include `changed`. It is `false`, and no diff is created, when before and after are identical.

<AccordionGroup>
  <Accordion title="Viewer fields (view and both modes)">
    - `changed`
    - `artifactId`
    - `viewerUrl`
    - `viewerPath`
    - `title`
    - `expiresAt`
    - `inputKind`
    - `fileCount`
    - `mode`
    - `context` (`agentId`, `sessionId`, `messageChannel`, `agentAccountId` when available)

  </Accordion>
  <Accordion title="File fields (file and both modes)">
    - `changed`
    - `artifactId`
    - `expiresAt`
    - `filePath`
    - `path` (same value as `filePath`, for message tool compatibility)
    - `fileBytes`
    - `fileFormat`
    - `fileQuality`
    - `fileScale` (for PNG, the scale actually used, which can be lower than requested)
    - `fileMaxWidth`

  </Accordion>
</AccordionGroup>

| Mode     | Returns                                                                                                       |
| -------- | ------------------------------------------------------------------------------------------------------------- |
| `"view"` | Viewer fields only.                                                                                           |
| `"file"` | File fields only, no viewer artifact.                                                                         |
| `"both"` | Viewer fields plus file fields. If file rendering fails, the viewer still works and `fileError` explains why. |

### Collapsed unchanged sections

The viewer shows rows like `N unmodified lines`. You can expand them only when the input contains those
lines, usually with before/after input. Many patches do not, so the row has no expand button.

### Multi-file navigation

Patches with more than one file start with a summary of the changed files, with line counts and links to
each file.

## Plugin defaults

Set plugin-wide defaults in `~/.openclaw/openclaw.json`:

```json5
{
  plugins: {
    entries: {
      diffs: {
        enabled: true,
        config: {
          defaults: {
            fontFamily: "Fira Code",
            fontSize: 15,
            lineSpacing: 1.6,
            layout: "unified",
            showLineNumbers: true,
            diffIndicators: "bars",
            wordWrap: true,
            background: true,
            theme: "dark",
            fileFormat: "png",
            fileQuality: "standard",
            fileScale: 2,
            fileMaxWidth: 960,
            mode: "both",
            ttlSeconds: 21600,
          },
        },
      },
    },
  },
}
```

Tool call parameters override these defaults.

### Persistent viewer URL config

<ParamField path="viewerBaseUrl" type="string">
  Address used in viewer links when a tool call does not pass `baseUrl`. Must be `http` or `https`, no query/hash.
</ParamField>

```json5
{
  plugins: {
    entries: {
      diffs: {
        enabled: true,
        config: {
          viewerBaseUrl: "https://gateway.example.com/openclaw",
        },
      },
    },
  },
}
```

## Security config

<ParamField path="security.allowRemoteViewer" type="boolean" default="false">
  `false`: only this machine can open viewer links. `true`: anyone with the full link can open the diff until it expires.
</ParamField>

```json5
{
  plugins: {
    entries: {
      diffs: {
        enabled: true,
        config: {
          security: {
            allowRemoteViewer: false,
          },
        },
      },
    },
  },
}
```

## Artifact lifecycle and storage

- Diffs expire after 30 minutes by default, and after 6 hours at most (`ttlSeconds`).
- Viewer data is stored in `state/openclaw.sqlite`. PNG and PDF files are in `$TMPDIR/openclaw-diffs`.
- Expired diffs are deleted when a new diff is created.

## Viewer URL and network behavior

Viewer links have the form `/plugins/diffs/view/{artifactId}/{token}`. If you use a reverse proxy, also pass
`/plugins/diffs/assets/*` and `/plugins/diffs-language-pack/assets/*` through.

The address comes from the first of these that is set: the tool call's `baseUrl`, the plugin's
`viewerBaseUrl`, `gateway.publicOrigin`, then the Gateway's own address. `baseUrl` can include a base path,
but no query string or hash.

## Security model

<a id="viewer-hardening" />
<a id="file-rendering-hardening" />

- Viewer links work only on the Gateway machine unless you enable `security.allowRemoteViewer`.
- The viewer page loads only its own scripts and makes no outbound requests. File rendering blocks external
  network requests.
- With remote access, 40 failed lookups in 60 seconds cause a 60-second lockout
  (`429 Too Many Requests`).

## Browser requirements for file mode

`mode: "file"` and `mode: "both"` need a Chromium-compatible browser.

OpenClaw looks for it in this order:

<a id="config" />
<a id="environment-variables" />
<a id="platform-fallback" />

1. `browser.executablePath` in the OpenClaw config
2. `OPENCLAW_BROWSER_EXECUTABLE_PATH`, `BROWSER_EXECUTABLE_PATH`, then
   `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`
3. Common install paths and `PATH`, for Chrome, Chromium, Edge, and Brave

If you see `Diff PNG/PDF rendering requires a Chromium-compatible browser...`, install one of these browsers or
set one of the paths above.

## Troubleshooting

<AccordionGroup>
  <Accordion title="Input validation errors">
    - `Provide patch or both before and after text.` -- include both `before` and `after`, or provide `patch`.
    - `Provide either patch or before/after input, not both.` -- do not mix input modes.
    - `Invalid baseUrl: ...` -- use an `http(s)` origin with optional path, no query/hash.
    - `{field} exceeds maximum size (...)` -- reduce payload size.
    - Large patch rejection -- reduce patch file count or total lines.

  </Accordion>
  <Accordion title="Viewer accessibility">
    - By default, the link points to `127.0.0.1` and works only on the Gateway machine.
    - For remote access, enable `security.allowRemoteViewer`, and set `gateway.publicOrigin`, `viewerBaseUrl`, or `baseUrl`.
    - If `gateway.trustedProxies` includes loopback, for example for Tailscale Serve, direct requests on the same machine are rejected too. Use `mode: "file"`, or enable the remote viewer.

  </Accordion>
  <Accordion title="Unmodified-lines row has no expand button">
    Expected when a patch does not contain the unchanged lines.
  </Accordion>
  <Accordion title="Artifact not found">
    The diff expired, or the link is incomplete. Create it again.
  </Accordion>
</AccordionGroup>

## Operational guidance

- Use `mode: "view"` for reviews in a browser, and `mode: "file"` for chat channels.
- For channels that compress images, such as Telegram or WhatsApp, use `fileFormat: "pdf"`.
- For sensitive diffs, set a short `ttlSeconds` and keep `allowRemoteViewer` off. Do not include secrets.

<Note>
Diff rendering engine powered by [Diffs](https://diffs.com).
</Note>

## Related

- [Browser](/tools/browser)
- [Plugins](/tools/plugin)
- [Tools overview](/tools)
- [`apply_patch`](/tools/apply-patch) — the tool that produces these edits
