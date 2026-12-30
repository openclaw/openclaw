---
summary: "Named browser profiles and attaching to a running Chrome session through Chrome DevTools MCP"
title: "Multi-profile and existing-session attach"
read_when:
  - You want the agent to use your signed-in browser session
  - You are creating extra named browser profiles
  - You need the Chrome MCP launch overrides or the existing-session limits
---

## Profiles (multi-browser)

A profile tells OpenClaw which browser to use:

- **openclaw-managed**: a dedicated Chromium-based browser with its own data directory and CDP port
- **remote**: an explicit CDP URL for a browser that runs elsewhere
- **existing session**: your own Chrome, through Chrome DevTools MCP

The `openclaw` and `user` profiles are built in. Create other existing-session
profiles with `--driver existing-session`. Deleting a profile moves its local data
directory to Trash.

Select a profile with `--browser-profile` in the CLI or `?profile=<name>` on control
endpoints.

## Existing session via Chrome DevTools MCP

OpenClaw can attach to a running Chromium-based browser through the official
Chrome DevTools MCP server. It reuses the tabs and logins already open in that
browser.

<Warning>
The agent acts inside your signed-in browser session. This is riskier than the
isolated `openclaw` profile. Use it only when you are at the computer to approve the
attach prompt.
</Warning>

The built-in `user` profile targets your default local Google Chrome profile. For
Brave, Edge, Chromium, or a non-default Chrome profile, create a profile with
`userDataDir`. `~` expands to your home directory:

```json5
{
  browser: {
    profiles: {
      brave: {
        driver: "existing-session",
        attachOnly: true,
        userDataDir: "~/Library/Application Support/BraveSoftware/Brave-Browser",
      },
    },
  },
}
```

Then, in that browser:

1. Open the remote debugging page: `chrome://inspect/#remote-debugging`,
   `brave://inspect/#remote-debugging`, or `edge://inspect/#remote-debugging`.
2. Enable remote debugging.
3. Keep the browser running and approve the connection prompt when OpenClaw attaches.

Test the connection:

```bash
openclaw browser --browser-profile user start
openclaw browser --browser-profile user status
openclaw browser --browser-profile user tabs
openclaw browser --browser-profile user snapshot --format ai
```

`status` should show `driver: existing-session`, `transport: chrome-mcp`, and
`running: true`. `tabs` should list your open tabs.

If attaching does not work, check that:

- the browser is version `144` or later
- remote debugging is enabled on the inspect page
- you accepted the attach prompt
- `cdpUrl` points to the DevTools endpoint, if you started Chrome with
  `--remote-debugging-port`

Then check the `browser/chrome-mcp` logs. `openclaw doctor` checks that Chrome is
installed, but it cannot enable remote debugging for you.

Good to know:

- In agent calls, use `profile="user"` or the name of your custom profile.
- OpenClaw attaches to this browser but never starts or closes it.
- The browser must run on the selected host or on a connected browser node.
  Otherwise use [remote CDP](/tools/browser/remote).
- Refs are valid only for their tab and its latest snapshot. Take a new snapshot
  after navigation. After the MCP server restarts, run `browser tabs` again and
  select a tab first.

See also Chrome's
[setup guide](https://developer.chrome.com/blog/chrome-devtools-mcp-debug-your-browser-session)
and the [Chrome DevTools MCP README](https://github.com/ChromeDevTools/chrome-devtools-mcp).

### Custom Chrome MCP launch

OpenClaw includes a Chrome DevTools MCP server. You can replace it per profile with
your own executable or version:

| Field        | What it does                                                                                                     |
| ------------ | ---------------------------------------------------------------------------------------------------------------- |
| `mcpCommand` | Server executable. Omitted or `npx` selects the included server.                                                 |
| `mcpArgs`    | Extra arguments for the server. Connection options here override `cdpUrl` and the generated auto-connect option. |

A custom server must support Chrome MCP's connection arguments and streamed
uploads. It must also expose the `click_at` tool for `click-coords`; pass its feature
flag in `mcpArgs` if needed.

To attach to a DevTools endpoint, set `cdpUrl`:

- `http(s)://...` is passed as `--browserUrl <url>` (DevTools HTTP discovery).
- `ws(s)://...` is passed as `--wsEndpoint <url>` (direct WebSocket).

With an endpoint, `userDataDir` is ignored. Supply only one valid endpoint:
invalid, duplicate, or conflicting endpoint arguments fail before launch. The
[SSRF policy](/tools/browser/configuration#ssrf-policy) also applies, including
`blockedHostnames`.

### Existing-session feature limitations

Compared to the managed `openclaw` profile:

| Feature         | Limit                                                                                                                                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Targeting       | `click`, `type`, `hover`, `scrollIntoView`, `drag`, and `select` need snapshot refs, not CSS selectors.                                                                                                                 |
| `click`         | Left button only, without modifiers.                                                                                                                                                                                    |
| `click-coords`  | Left clicks and double clicks only, without delays. No ref needed.                                                                                                                                                      |
| `type`, `press` | No `slowly=true` (use `fill` or `press`). No `delayMs` for `press`.                                                                                                                                                     |
| `select`        | One exact HTML option value.                                                                                                                                                                                            |
| `timeoutMs`     | Not supported on `type`, `hover`, `scrollIntoView`, `drag`, `select`, and `fill`. `evaluate` supports it.                                                                                                               |
| `batch`         | Not supported. Send actions one at a time.                                                                                                                                                                              |
| Screenshots     | Page and `--ref` captures work. CSS `--element` does not.                                                                                                                                                               |
| `wait`          | `--load networkidle` is not supported. `--url` accepts exact, substring, and glob patterns, but plain patterns match as substrings and braces are literal. See [Wait power-ups](/tools/browser-control#wait-power-ups). |
| Uploads         | Need `ref` or `inputRef`, not CSS `element`. Pass several paths if the page's file input accepts them.                                                                                                                  |
| Dialogs         | No timeout overrides and no `dialogId`.                                                                                                                                                                                 |
| Not available   | PDF export, download interception, `responsebody`, and the agent actions `requests`, `errors`, `text`, and `emulate`. Use `snapshot` to inspect a page.                                                                 |

Cookies, web storage, offline mode, extra headers, HTTP credentials, and geolocation
are not available on existing-session profiles.

If a custom server returns ambiguous iframe refs, OpenClaw discards the snapshot.
Update the server, or use a managed profile.

## Related

- [Browser profiles](/tools/browser/profiles)
- [Browser configuration](/tools/browser/configuration)
- [Remote and hosted browsers](/tools/browser/remote)
