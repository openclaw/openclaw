---
summary: "The built-in openclaw, user, and chrome profiles, signing in to sites, the Control UI Browser panel, and Browser handoff (Take control)"
title: "Browser profiles"
read_when:
  - You are choosing between the managed browser and a signed-in Chrome session
  - You need a profile that works with nobody at the computer
  - You need to log into sites for browser automation or post to X/Twitter
  - You are using the Browser panel in the Control UI or taking manual control from the agent
---

OpenClaw has three built-in browser profiles:

| Profile    | Browser                                                                               | Use it when                                                                         |
| ---------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `openclaw` | Managed, isolated browser                                                             | Default. You do not need your own logins.                                           |
| `user`     | Your signed-in Chrome, through [Chrome DevTools MCP](/tools/browser/existing-session) | You are **at the computer** to approve Chrome's "Allow remote debugging?" prompt.   |
| `chrome`   | Your signed-in Chrome, through the [Chrome extension](/tools/chrome-extension)        | You are **away from the computer**, for example on Telegram or WhatsApp. No prompt. |

Set the default with `browser.defaultProfile`. Agents can pass `profile` on each call.

`openclaw browser status` never starts or attaches a browser. Use
`openclaw browser start` for that, and `openclaw browser doctor --deep` for a live check.

<a id="isolation-guarantees" />
The `openclaw` profile has its own data directory and never touches your personal
browser profile. It also avoids CDP port `9222`, so it does not collide with other
development tools.

When OpenClaw launches separate managed browsers for `openclaw` and `work`, each
keeps its own cookies and sign-ins. Signing in to a site in `openclaw` does not
sign you in to that site in `work`. You can use a different account there.

A profile that attaches to a browser uses that browser's sign-ins. `user` and `chrome`
use the sign-ins of the Chrome profile they connect to. Two OpenClaw profiles attached to
the same browser profile share its sign-ins.

## Sign in to sites

<a id="manual-login-recommended" />
When a site requires login, sign in manually in the host browser's `openclaw`
profile. Automated logins often trigger anti-bot defenses and can lock the account.
Keep credentials out of chat.

For X/Twitter and other bot-sensitive sites, use the host browser for both reading
and posting. Sandboxed browser sessions are more likely to trigger bot detection.

### Sign in through a visible window

Managed browsers are headless by default. To sign in, you need a host with a desktop
session and full Chrome or Chromium. Headless shell cannot show a login window; if your
profile uses it, create a separate profile with `executablePath` set to a full browser.

Set `browser.headless` to `false`. If the profile has its own `headless` value, set that
too. Remove `OPENCLAW_BROWSER_HEADLESS=1` from the Gateway environment, because it takes
precedence. Then restart the browser:

```bash
openclaw browser stop
openclaw config set browser.headless false
openclaw browser start
openclaw browser open https://x.com
```

Sign in through the visible window. For another profile, put
`--browser-profile <name>` before the subcommand. Logins stay in the profile when you
switch back to headless mode. Do not use `reset-profile`: it removes the saved browser
data.

### Passkeys in headless browsers

Headless browsers cannot show Chrome's passkey dialog. OpenClaw dismisses passkey
requests there, so the site can offer a password or one-time code instead. To sign in
with a passkey or security key, use a visible window.

If a page asked for a passkey before OpenClaw connected, open the same URL again.
`existing-session` profiles keep Chrome's normal behavior.

<a id="sandboxing-allow-host-browser-access" />

### Sandboxed agents and the host browser

A sandboxed agent uses the sandbox browser by default. To let it use the host browser:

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

You can also disable sandboxing for the agent that posts updates. The
`openclaw browser` CLI always uses the host browser.

## Browser panel in the Control UI

The Browser panel follows the browser tab that the current session used last. It shows
a live view, or screenshots when live view is not available, for example with
node-routed browsers and Chrome MCP profiles.

- **Tabs:** the chat side panel shows only this session's tabs. The Browser dock outside
  a chat shows every tab. Tabs opened from a session's panel close when the session is
  reset or deleted; see [Tab cleanup](/tools/browser/configuration#tab-cleanup-ownership).
- **Address bar:** web addresses open over `https://` unless you type a scheme. Other
  text opens a Google search. For a single name such as `devbox`, choose
  **Go to `https://devbox/`** to open it as an address. Schemes such as `javascript:` and
  `file:` are refused.
- **Sound:** in managed Chromium with Playwright, tabs the agent opens start muted. Select
  the speaker icon to change a tab's sound.
- **Size:** the panel resizes a local managed browser to fit. For other browsers it only
  scales the preview.
- **Stopped browser:** the panel does not start a browser on its own. Click
  **Start browser**.
- **Blocked tabs:** if navigation rules block a tab, the panel says so and hides its URL.
  Select another tab or enter an allowed address.
- **Dropdowns:** in managed Chrome on macOS, native dropdown options appear in the panel.
  Click one, or press Escape to close the list.

### Chrome settings and passwords

You can open `chrome://settings` and `chrome://password-manager` from the address bar to
add a payment card or manage saved passwords. Only your Control UI connection can see and
use these pages. The agent, the CLI, and other Gateway clients cannot. Other `chrome://`
pages stay blocked for everyone.

This works for local managed and CDP-attached Chromium profiles on the Gateway host. It
does not work for node-routed browsers, Chrome MCP profiles, the browser extension, or
headless shell. Chrome may ask for your device password on the computer that runs the
browser.

## Browser handoff

You and the agent can view the same browser at the same time. When you want to do a step
yourself, take over without losing the session or the tab.

### When your agent asks you to sign in

To see a sign-in card in chat, connect to the Gateway as an administrator. The Gateway
must offer the Browser panel. Access to a browser dashboard alone isn’t enough.

Ask your agent to use the host browser’s managed `openclaw` profile or a supported
Chromium profile attached over CDP. Only a locally managed browser can offer a username
and password form on the card. With remote CDP or attach-only profiles, sign in on the
page instead. Paired browser nodes, sandboxes, dashboards, Chrome extension tabs and
Chrome MCP tabs don’t support sign-in requests.

1. Check the domain on the card.
2. If the card has a form, enter your details and choose **Sign in**. The Gateway processes
   your details and sends them to the browser, not to the chat or model. Use a secure
   connection to a Gateway you trust. If the card closes after submission, your agent
   can check the same tab and continue.
3. If the card offers **Open in browser**, choose it even if the site already accepted
   your sign-in. You can also choose **Sign in on the page instead** from the start.
   Finish any remaining steps on the page. Choose **I'm done** to hand the tab back.
   If you took control, choose **Release control** first. [Passkeys and security keys require a visible window](#passkeys-in-headless-browsers).

Choose **Skip** to continue without signing in. Closing the tab also cancels the request.

<Warning>
Never send passwords or codes as chat messages.
</Warning>

The agent cannot see the tab while the request is open. Afterward it can see what the site
displays, including account information. A site can keep copies of what you entered in
hidden fields or scripts, and OpenClaw cannot erase those.

<a id="when-to-use-it" />

### Taking and releasing control

Use **Take control** to solve a CAPTCHA or review a form before it is submitted. For
passwords, passkeys, and one-time codes, ask the agent to
[request sign-in](/tools/browser/profiles#when-your-agent-asks-you-to-sign-in) instead.

1. Open the **Browser** panel from the chat side panel's **+** menu.
2. Click **Take control**.
3. Do the step in the live view.
4. Click **Release control**.

Control also releases when you close the Control UI, the connection drops, the browser
stops, or you give no input for **5 minutes**. **Take control** works for browsers on the
Gateway host, not for node-routed browsers.

### What happens while you have control

- Browser input from the agent, the CLI, and other Control UI windows is refused. The
  agent is told that input is paused, and its turn continues.
- An action that already started may finish.
- The agent can still see the page, for example through snapshots and screenshots.
- Other browser profiles are not affected.

## Related

- [Browser](/tools/browser)
- [Browser configuration](/tools/browser/configuration)
- [Chrome extension](/tools/chrome-extension)
