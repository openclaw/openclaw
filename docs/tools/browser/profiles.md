---
summary: "The built-in openclaw, user, and chrome profiles, signing in to sites, the Control UI Browser panel, and Browser handoff (Take control)"
title: "Browser profiles"
read_when:
  - You are choosing between the managed browser and a signed-in Chrome session
  - You need a profile that works with nobody at the computer
  - You need to log into sites for browser automation or post to X/Twitter
  - You are using the Browser panel in the Control UI or taking manual control from the agent
---

- `openclaw`: managed, isolated browser (no extension required).
- `user`: built-in Chrome DevTools MCP attach profile for your **real
  signed-in Chrome** session. Chrome shows a blocking "Allow remote debugging?"
  prompt the first time OpenClaw attaches, so someone must be at the computer.
- `chrome`: built-in [Chrome extension](/tools/chrome-extension) profile for
  your **real signed-in Chrome** session. Works from a phone with nobody at the
  desk because it drives tabs through the OpenClaw browser extension instead of
  the remote-debugging port, so there is no "Allow remote debugging?" prompt.

For agent browser tool calls:

- Default: use the isolated `openclaw` browser.
- Prefer `profile="chrome"` (extension) when existing logged-in sessions matter
  and the user is **away from the computer** (Telegram, WhatsApp, etc.).
- Prefer `profile="user"` (Chrome MCP) when existing logged-in sessions matter
  and the user is **at the computer** to approve the attach prompt.
- `profile` is the explicit override when you want a specific browser mode.

Set `browser.defaultProfile: "openclaw"` if you want managed mode by default.

Status and profile listing are passive: they never start a browser, attach Chrome
MCP, or open a CDP WebSocket. Use `browser start` or an explicit browser action
to attach. Chrome MCP and shared extension-relay tab counts reflect the last
explicit tab enumeration; locally owned relays report their current tab metadata.
Live readiness and graphics inspection are available through `browser doctor --deep`.

<a id="isolation-guarantees" />
The managed `openclaw` profile uses a dedicated user data directory that never
touches your personal browser profile, and dedicated CDP ports that avoid `9222`
so it does not collide with dev workflows.

## Sign in to sites

<a id="manual-login-recommended" />
When a site requires login, sign in manually in the host browser's `openclaw`
profile. Automated logins often trigger anti-bot defenses and can lock the
account. For an owner-authorized task, the agent may use owner-supplied
credentials through browser form fills. Keep credentials out of chat and
replies.

Use the host browser for both reading and posting on X/Twitter and other
bot-sensitive sites. Sandboxed browser sessions are more likely to trigger bot
detection. Use `profile="user"` only when existing logged-in sessions matter and
you are at the computer to approve the attach prompt. If you have several
user-browser profiles, name the profile explicitly.

### Sign in through a visible window

Local managed browsers are headless by default. For manual login, use a browser
host with a desktop session and full Chrome/Chromium; headless shell cannot show
a login window. If your profile uses headless shell, create a separate profile
with `executablePath` set to a full browser before signing in. Do not reuse its
data directory across shell/full distributions. See
[Browser configuration](/tools/browser/configuration).

On the browser host, set `browser.headless` to `false`. If the selected profile
has its own `headless` value, set that to `false` too. Remove a
`OPENCLAW_BROWSER_HEADLESS=1` override from the Gateway process environment, or
set it to `0`; it takes precedence over config. Do not pass `start --headless`.

Stop an already-running browser before starting it in headed mode. For the
default `openclaw` profile without a per-profile override:

```bash
openclaw browser stop
openclaw config set browser.headless false
openclaw browser start
openclaw browser open https://x.com
```

Sign in through the visible window. For a non-default profile, put
`--browser-profile <name>` before the subcommand. Keep the same profile when
switching between headed and headless modes of the same full browser. Do not use
`reset-profile`, which removes its saved browser data.

### Passkeys in headless browsers

Chrome's invisible passkey dialog can block clicks and key presses in headless
mode. OpenClaw dismisses modal passkey requests in headless Chromium so the site
can offer another sign-in method, such as a password or one-time code. Passkey
autofill requests and headed browsers keep Chrome's normal behavior.

Use a headed profile to sign in with a passkey or security key. If a page already
requested a passkey before OpenClaw connected, navigate to the same URL to reload
it. Attached and remote browsers must report their headless launch flags; a
failed detection is logged. `existing-session` profiles are unchanged.

<a id="sandboxing-allow-host-browser-access" />
### Sandboxed agents and the host browser

If the agent is sandboxed, its `browser` tool calls default to the sandbox
browser, not the host. To let the agent target the host browser instead:

```json5
{
  agents: {
    defaults: {
      sandbox: {
        mode: "non-main",
        browser: {
          allowHostControl: true,
        },
      },
    },
  },
}
```

Alternatively, disable sandboxing for the agent that posts updates. CLI
invocations always target the host browser, never the sandbox, so you can open
the host browser yourself regardless of this setting.

## Browser panel in the Control UI

The Browser panel follows the current session's latest successful browser tab,
including its profile and host or node. This does not change
`browser.defaultProfile` or another session's selection. Without a session browser target, the panel uses
the configured default routing.

The chat side panel shows only this session's tabs: tabs its agent or panel
opened, plus tabs its conversation used. Other sessions' tabs and tabs opened
outside OpenClaw stay hidden. The Browser dock outside a chat session lists
every tab. Tabs opened from a session's panel belong to that session and follow
the existing session tab cleanup: they close when the session is reset or
deleted, with idle and per-session limits controlled by `browser.tabCleanup`.
Tabs opened from a panel before this ownership existed have no recorded
session, so they stay open but appear only in the Browser dock outside a chat
session.

In managed Chromium with Playwright, tabs the agent opens start muted. Tabs
you open in the panel start unmuted. Select the speaker to change a tab’s sound
without switching tabs. It replaces the site icon while the tab is muted or
playing audio or video. On a quiet tab, hover over the icon or use the keyboard
to reveal the control. Tabs already open when OpenClaw connects keep their own
sound controls.

The panel fits the viewport of an isolated, locally managed browser to its size.
For existing-session Chrome, extension-attached browsers, attach-only CDP, and
remote browsers, the preview scales locally without resizing the browser window
or page viewport. Explicit browser resize actions remain available.

The panel streams the active tab live as the page repaints. It falls back to
screenshots for node-routed browsers, Chrome MCP existing-session profiles,
missing Playwright, or stream connection failures. Navigation rules apply to
the stream: navigating to a blocked address stops it and clears the view.

## Browser handoff

When you click a native dropdown in managed Chrome on macOS, the panel shows the
page’s options. Click an option to select it or press Escape to close the list.

When you click, type, or scroll in a regular tab in the Browser panel, the
agent pauses input on that tab. It can still read the page and work in other
tabs. After four seconds without input, the agent can continue. If you moved
the page or changed the selected field, a waiting click or keystroke could
go to the wrong place. OpenClaw asks the agent to check the page again before
using screen coordinates, sending keys, or running a group of actions.
If an action times out while you work, it won't run later.

This pause works for browsers on the Gateway host. It doesn't apply to session
dashboards or input outside the Browser panel.

For a longer pause across the whole browser, choose **Take control**.

### When your agent asks you to sign in

Use a regular Chromium tab on the browser host. Dashboard tabs and connections
that can change a tab's identity on reconnect, such as Chrome MCP, don't
support sign-in requests.

Check the domain on the sign-in card in chat. If the site has a supported
username and password form, enter your details on the card and choose **Sign in**.
The card sends both fields directly to the browser without putting them in chat,
logs, or model context. When the site redirects away from the sign-in form, your
agent checks the page and continues on the same tab.
Never send passwords or codes as chat messages.

If the site needs another step or the card can’t finish signing you in, choose
**Open in browser**. You can also choose **Sign in on the page instead** from
the start. Finish signing in on the page, then choose **I’m done**. If you
took control, choose **Release control** first.

Choose **Skip** to continue without signing in. Closing the tab also cancels
the request. If you close it outside OpenClaw, the panel detects that change
when it next refreshes the tab list.

While the request is open, the browser tool hides that tab from the agent and
stops existing live views and recordings. Once the tab returns, the agent can
see what the site displays, including any account information on the page. A site can
keep its own copies of what you enter in hidden fields or scripts. OpenClaw
cannot erase those copies, which may become readable after you hand back the tab.

### When to use it

For passwords, passkeys, and one-time codes, ask the agent to
[request sign-in](/tools/browser/profiles#when-your-agent-asks-you-to-sign-in).

Use **Take control** to solve a CAPTCHA or review a form before submitting it.
The agent can still see the page while you have control.

### Taking and releasing control

1. Open the **Browser** panel in the Control UI (from the chat side panel's
   **+** menu, or by asking your agent to show the browser panel).
2. Click **Take control** in the panel toolbar.
3. Solve the CAPTCHA or review the form in the live browser view.
4. Click **Release control** when you are ready for the agent to continue.

Control also releases automatically if you close the Control UI window, if the
connection drops, if the browser runtime stops, or after **5 minutes without
input** from you. **Take control** is available for browsers running on the
Gateway host; it is not available for node-routed browsers.

### What happens while you have control

- **Agent actions pause cleanly:** While your Control UI connection holds
  control of that browser, browser input from anyone else (the agent's browser
  tool, the `openclaw browser` CLI, and other Control UI windows) is refused at
  the route boundary. The agent's browser tool reports that browser input is
  paused while you have control, and its turn continues instead of crashing.
- **In-flight actions and observation continue:** An input action that had
  already started may finish. Read-only observation (such as snapshots,
  screenshots, and PDFs) stays available so the agent can still see the page
  state when you ask it to resume.
- **Other browsers stay unaffected:** Control is scoped to the browser behind
  that profile; other separate browser profiles are unaffected.

### Chrome settings and passwords

You can open `chrome://settings` (for example `chrome://settings/payments`) and
`chrome://password-manager` from the panel's address bar to add a payment card
or manage saved passwords yourself. They always open in a new tab, and only
your authenticated Control UI connection can list, view, or use them. The
agent's browser tool, the `openclaw browser` CLI, and other Gateway clients
cannot open, list, read, capture, or interact with these pages, including while
you have one open. Other `chrome://` pages stay blocked for everyone.

This works for locally managed and CDP-attached Chromium profiles on the Gateway
host. It is not available for node-routed browsers, Chrome MCP existing-session
profiles, or the browser extension, and a profile that runs Chrome's headless
shell has no settings pages to open. Chrome may ask for your device password
before showing a saved password; that prompt appears on the computer running the
browser, not in the panel.

After an established stream disconnects, the panel refreshes its screenshot
and retries the stream automatically after a short delay. Annotation and
inspection keep their captured image until you return to interaction mode.

Browser tool calls appear in chat as ordinary expandable tool results; they do
not add page-preview cards. Tab actions without a page URL still update the
Browser panel's selection. Sandbox browser results remain available to the agent
but do not select a host browser. Expand the tool activity to inspect every
original call and result.

The panel's address bar opens web addresses and searches everything else.
An `http(s)://` URL, or a host with a dot, a port, `localhost` or an IPv6
address, opens as an address, even when its path or query contains spaces.
Other text, such as words with spaces or a single word like `openclaw`,
opens a Google search. For a single name such as `devbox`, the address bar
also offers **Go to `https://devbox/`** to open it as an address instead. None
of the browsers the panel drives exposes its own default search engine to
OpenClaw. Addresses without a scheme open over
`https://`; other schemes such as `javascript:` or `file:` are not opened,
and the address bar says so.

If a listed tab cannot be accessed, the panel explains whether navigation rules
blocked it or its address could not be verified. Select another tab, enter an
allowed address, or refresh after a temporary lookup failure. Blocked URLs stay
hidden; displaying a tab title does not grant access to its contents.

Following a historical tab never starts a stopped managed browser: a fresh
launch cannot contain that tab. The panel shows **Start browser** instead.
Click **Start browser** to launch the browser and show its current tabs.

For local `attachOnly` CDP profiles on macOS and Linux, direct preview screenshots
preserve the active Chrome tab when OpenClaw can verify that the attached browser
is running with a visible window. Headless browsers and browsers whose mode cannot
be verified keep the existing activation behavior so screenshots remain reliable.
Explicit tab-focus actions still activate the requested tab.
