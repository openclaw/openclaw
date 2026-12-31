---
summary: "CLI reference for `openclaw browser` (lifecycle, profiles, tabs, actions, state, and debugging)"
read_when:
  - You use `openclaw browser` and want examples for common tasks
  - You want to control a browser running on another machine via a node host
  - You want to attach to your local signed-in Chrome via Chrome MCP
title: "Browser"
---

# `openclaw browser`

Control a browser from the terminal: start it, manage profiles and tabs, take snapshots, and run page actions. Agents use the same browser through the [browser tool](/tools/browser).

## Quick start (local)

```bash
openclaw browser profiles
openclaw browser --browser-profile openclaw start
openclaw browser --browser-profile openclaw open https://example.com
openclaw browser --browser-profile openclaw snapshot
```

## Common flags

| Flag                       | Default                                | Description                                                                              |
| -------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------- |
| `--browser-profile <name>` | `browser.defaultProfile` or `openclaw` | Browser profile.                                                                         |
| `--url <gatewayWsUrl>`     | from config                            | Gateway WebSocket URL.                                                                   |
| `--token <token>`          | from config                            | Gateway token.                                                                           |
| `--timeout <ms>`           | `30000`                                | Request timeout. Some commands use a different default. See [Tabs](#tabs).               |
| `--expect-final`           | off                                    | Wait for a final Gateway response.                                                       |
| `--json`                   | off                                    | JSON output. Put it before the subcommand, for example `openclaw browser --json status`. |

With `--json`, errors are printed to stdout as `ok: false` with `error.type: "cli_error"`, and the command exits `1`.

Stopping the CLI with Ctrl-C does not undo an action the browser already accepted.

## Quick troubleshooting

```bash
openclaw browser --browser-profile openclaw doctor
openclaw browser --browser-profile openclaw start
openclaw browser --browser-profile openclaw tabs
openclaw browser --browser-profile openclaw open https://example.com
```

- `start` fails with `not reachable after start`: OpenClaw cannot connect to the browser.
- `start` and `tabs` work but `open` or `navigate` fails: the navigation security policy usually blocks the address.

See [Browser troubleshooting](/tools/browser/troubleshooting#cdp-startup-failure-vs-navigation-ssrf-block).

### If the command is missing

If `openclaw browser` is an unknown command, check `plugins.allow` in `~/.openclaw/openclaw.json`. If the list exists, add `browser` to it:

```json5
{
  plugins: {
    allow: ["telegram", "browser"],
  },
}
```

Setting `browser.enabled=true` also works. See [Missing browser command or tool](/tools/browser/setup#missing-browser-command-or-tool).

## Lifecycle

```bash
openclaw browser status
openclaw browser doctor
openclaw browser doctor --deep
openclaw browser start
openclaw browser start --headless
openclaw browser stop
openclaw browser --browser-profile openclaw reset-profile   # moves the profile's browser data to Trash
```

- `doctor --deep` also takes a live snapshot of the current tab.
- `status` and `doctor` show graphics details for a running local browser.
- `stop` closes a browser that OpenClaw started. For other browsers it only disconnects. It also clears temporary emulation settings.
- `start --headless` applies to that start only, and has no effect if the browser is already running.

Browsers that OpenClaw starts are headless by default. For a visible window, set `browser.headless=false`, `browser.profiles.<name>.headless=false`, or `OPENCLAW_BROWSER_HEADLESS=0`. Linux then needs `DISPLAY` or `WAYLAND_DISPLAY`.

## Profiles

| Profile          | Browser                                                                     |
| ---------------- | --------------------------------------------------------------------------- |
| `openclaw`       | A separate Chrome that OpenClaw manages. This is the default.               |
| `user`           | Your own signed-in Chrome. See [Existing Chrome](#existing-chrome-via-mcp). |
| your own profile | Another managed browser, or a local or remote CDP address.                  |

```bash
openclaw browser profiles
openclaw browser create-profile --name work
openclaw browser create-profile --name chrome-live --driver existing-session
openclaw browser create-profile --name remote --cdp-url https://browser-host.example.com
openclaw browser --browser-profile work tabs
openclaw browser delete-profile --name work
```

New profiles use OpenClaw's default color. The legacy `--color` flag is accepted and has no effect.

### Import cookies from your browser

On macOS, copy sign-ins from Chrome, Brave, Edge, or Chromium into an OpenClaw profile on the same machine:

```bash
openclaw browser system-profiles
openclaw browser system-profiles --browser brave
openclaw browser import-profile --browser chrome --system Default --into imported
openclaw browser import-profile --system "Profile 1" --into work --domains google.com,youtube.com
```

Approve the Keychain prompt on the Gateway host. macOS can also ask whether Node may access the browser's data; until someone answers, the import times out. Only cookies are copied. Some Google sites can ask you to sign in again.

You can also import from **Settings → General → Browser login** in the macOS app. To turn off all imports, including those started by agents, set `browser.allowSystemProfileImport=false`.

### Cookie sync to a remote Gateway

If the agent's browser runs on another computer, send cookies from this Mac to a profile on that Gateway:

```bash
openclaw browser cookie-sync --domains github.com,news.ycombinator.com --into work
openclaw browser --url wss://gateway.example.com cookie-sync --domains github.com --into work --watch
```

| Flag                       | Description                                                          |
| -------------------------- | -------------------------------------------------------------------- |
| `--domains <list>`         | Required. Only cookies for these domains are sent.                   |
| `--into <name>`            | Managed profile on the Gateway. Default: `imported`.                 |
| `--gateway <url>`, `--url` | Gateway. Default: the configured or local one.                       |
| `--watch`                  | Keep running and send changes. You approve the Keychain prompt once. |

This copies live sign-ins to the other computer, so list only the domains you need. Cookie values are never printed. If a Google site still asks you to sign in, control the browser on the Mac through a [node host](#remote-browser-control-node-host-proxy) instead.

The macOS app has the same feature under **Dashboard → Settings → This Mac → Browser**. It is off by default.

## Chrome extension relay

Run these commands on the machine that runs Chrome. For setup, security, and recovery, see [Chrome extension](/tools/chrome-extension).

```bash
openclaw browser extension install
openclaw browser extension status
openclaw browser extension setup --action verify --browser-profile chrome --json
openclaw browser extension pair --gateway-url wss://gateway.example.com
```

| Command                                 | What it does                                                                                                          |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `extension install`                     | Prepare automatic pairing. On macOS, also request the extension from the Chrome Web Store.                            |
| `extension install --no-store`          | Prepare pairing and print a local folder for **Load unpacked** instead.                                               |
| `extension status`                      | Show installation and approval state. It does not prove a live connection.                                            |
| `extension setup --action <action>`     | `inspect` changes nothing, `install` prepares pairing, `verify` tests the connection.                                 |
| `extension path`                        | Print the extension folder.                                                                                           |
| `extension pair`                        | Print a pairing string for manual setup.                                                                              |
| `extension pair --gateway-url <url>`    | Pair directly with a remote Gateway. Use `wss://` unless it is on this machine.                                       |
| `extension pair --local-gateway --json` | Pair through the local Gateway. The output contains a credential; do not log it.                                      |
| `extension cdp`                         | Print the local CDP addresses. `--auth-version 3` includes the paired listener. It does not print the key.            |
| `extension cdp --legacy-bearer`         | Print the old Bearer header. Works only while `browser.extensionRelay.allowLegacyAuth=true`.                          |
| `extension uninstall-host`              | Remove automatic pairing. The extension stays in Chrome. On Windows, `--remove-store` also removes the store request. |
| `extension uninstall-store`             | macOS only. Remove the Chrome Web Store request. Chrome can remove the extension at its next start.                   |

All support `--json` where they report state. `extension install` also accepts `--wait-ms <ms>`. On Windows, `--native-host-executable <absolute-path>` selects the pairing program.

After `extension install` on macOS, quit and reopen Chrome, then approve OpenClaw. In other browsers and on other platforms, [add OpenClaw from the Chrome Web Store](https://chromewebstore.google.com/detail/openclaw/kcdjddhmeafeomebliikmbpblkmkfoig). If the extension was opened before you ran `install`, restart Chrome once and reopen it.

Keep the Gateway running: `openclaw browser` actions need it.

## Tabs

```bash
openclaw browser tabs
openclaw browser tab             # current tab
openclaw browser tab new --label docs
openclaw browser tab label t1 docs
openclaw browser tab select 2
openclaw browser tab close 2
openclaw browser open https://docs.openclaw.ai --label docs
openclaw browser focus docs
openclaw browser close t1
```

For [Chrome MCP](/tools/browser/existing-session) profiles, set `timeouts["plugin.browser.client.open-tab"]` in milliseconds to limit the whole `open` or `tab new` operation, including connection and page listing. Without it, each phase keeps its own timeout.

The CLI allows 45 seconds for either request, or the configured tab budget plus `plugin.browser.transport-grace` (5 seconds by default), whichever is longer. For example, a 90-second tab budget gives the request 95 seconds. The tab budget respects `plugin.browser.navigation.max`.

For tab commands, `--timeout` takes precedence over `timeouts["plugin.browser.cli.management"]`. Either sets the request limit, even on a node with a different `plugin.browser.proxy.request` setting. Without either override, the node proxy setting replaces the CLI estimate. For a remote browser, configure the tab budget on both the CLI machine and the browser host.

For `navigate`, the CLI allows at least 30 seconds, or the navigation budget plus transport grace if longer. For example, with `plugin.browser.navigation` set to `90000`, the CLI allows 95 seconds by default. A node proxy limit or an explicit `--timeout` can still end the request sooner.

In scripts, store `suggestedTargetId` from `tabs`, or give the tab a label, and pass that to later commands. A raw `targetId` can change when the page navigates. In commands that take `targetId`, you can use a label, a tab ID such as `t1`, or a raw ID.

`webExtensionTabId` appears only for `driver: "extension"` profiles and is only for Chrome's own extension API. Do not pass it to OpenClaw commands.

If `close` cannot confirm the result, check the tab in the browser before you retry. If a page prompt keeps the tab open, answer it first.

## Snapshot / screenshot / actions

### Snapshot

```bash
openclaw browser snapshot
openclaw browser snapshot --urls
openclaw browser snapshot --format aria --limit 200
openclaw browser snapshot --interactive --compact --depth 6
openclaw browser snapshot --efficient
openclaw browser snapshot --labels
openclaw browser snapshot --selector "#main" --interactive
openclaw browser snapshot --frame "iframe#main" --interactive
openclaw browser snapshot --out snapshot.txt
```

`--urls` adds link addresses. See [Snapshots and refs](/tools/browser-control#snapshots-and-refs) for formats and flags.

### Screenshot

```bash
openclaw browser screenshot
openclaw browser screenshot --full-page
openclaw browser screenshot --ref e12
openclaw browser screenshot --labels
```

`--full-page` cannot be combined with `--ref` or `--element`. `--labels` draws the snapshot refs on the image. JSON output adds `annotations` with `ref`, `number`, `role`, `name`, and `box`, except for `existing-session` profiles.

### Actions

```bash
openclaw browser navigate https://example.com
openclaw browser click <ref>
openclaw browser click <ref> --double
openclaw browser click-coords 120 340
openclaw browser type <ref> "hello"
openclaw browser press Enter
openclaw browser hover <ref>
openclaw browser scrollintoview <ref>
openclaw browser drag <startRef> <endRef>
openclaw browser select <ref> OptionA OptionB
openclaw browser fill --fields '[{"ref":"1","value":"Ada"}]'
openclaw browser wait --text "Done"
openclaw browser wait "#main" --url "**/dash" --load networkidle --fn "window.ready===true"
openclaw browser evaluate --fn '(el) => el.textContent' --ref <ref>
openclaw browser evaluate --fn 'const title = document.title; return title;'
openclaw browser evaluate --timeout-ms 30000 --fn 'async () => { await window.ready; return true; }'
```

- Copy each `ref` from `snapshot` unchanged. Actions do not accept CSS selectors. Use `click-coords` when there is no ref.
- `press` accepts keys and shortcuts such as `Escape` and `Control+Shift+T`.
- `fill --fields-file <path>` reads the fields from a UTF-8 file.
- `evaluate --fn` accepts a function, an expression, or statements with `return`. `browser.evaluateEnabled=false` (default: `true`) turns off `evaluate` and `wait --fn`.

See [Wait power-ups](/tools/browser-control#wait-power-ups) for wait options.

### Batch actions

```bash
openclaw browser batch --actions '[{"kind":"wait","timeMs":500},{"kind":"click","ref":"12"},{"kind":"type","ref":"23","text":"hello"}]'
openclaw browser batch --actions-file plan.json
openclaw browser batch --actions-file - --continue
```

A batch runs page actions such as `wait`, `click`, `type`, and `evaluate`. It cannot run `open`, `navigate`, `snapshot`, or `screenshot`.

- It stops at the first error unless you pass `--continue`. Any failed action makes the command exit nonzero.
- `--target-id` runs the whole batch in one tab.
- The input must be UTF-8 and at most 1,000,000 bytes.
- If the page changed and the batch stopped, take a new snapshot before you continue.

See [Browser batch CLI](/tools/browser-control#browser-batch-cli).

For uploads, downloads, dialogs, cookies, storage, emulation, and tracing, see [Browser files, state, and debugging](/cli/browser-files-state-debugging).

## Existing Chrome via MCP

Use the `user` profile, or create an `existing-session` profile:

```bash
openclaw browser --browser-profile user tabs
openclaw browser create-profile --name chrome-live --driver existing-session
openclaw browser create-profile --name brave-live --driver existing-session --user-data-dir "~/Library/Application Support/BraveSoftware/Brave-Browser"
openclaw browser create-profile --name chrome-port --driver existing-session --cdp-url http://127.0.0.1:9222
openclaw browser --browser-profile chrome-live tabs
```

This works only with a browser on the same host. Pass `--cdp-url` if the browser already has a DevTools address. For Docker, Browserless, or another remote browser, use a CDP profile.

Limits of these profiles:

- `click` is left-click only.
- `type` does not support `slowly=true`, and `press` does not support `delayMs`.
- `select` accepts one value.
- `hover`, `scrollintoview`, `drag`, `select`, and `fill` do not accept a timeout. Dialogs do not accept `--timeout`. Other actions time out after 60 seconds by default.
- `wait --load networkidle` is not supported.
- Uploads need `--ref` or `--input-ref`. Screenshots support the page or `--ref`, not `--element`.
- `responsebody`, downloads, PDF export, and `batch` need a managed browser or a CDP profile.

## Remote browser control (node host proxy)

If the browser is on another machine than the Gateway, run a **node host** there. The Gateway sends browser actions to it.

By default, the Gateway uses its own browser first. It uses the node only when it has no browser and exactly one browser node is connected.

| Key                          | Description                                                                      |
| ---------------------------- | -------------------------------------------------------------------------------- |
| `gateway.nodes.browser.mode` | `auto` (default), `manual` (only a node that you select or set below), or `off`. |
| `gateway.nodes.browser.node` | Always use this node, even if the host has a browser.                            |

See [Remote and hosted browsers](/tools/browser/remote) and [Browser security](/gateway/security/browser-control).

## Related

- [CLI reference](/cli)
- [Browser](/tools/browser)
- [Remote access](/gateway/remote)
- [Tailscale](/gateway/tailscale)
