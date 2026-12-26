---
summary: "Give the agent its own browser, and find the browser page that matches your task"
read_when:
  - Adding agent-controlled browser automation
  - Debugging why openclaw is interfering with your own Chrome
  - Implementing browser settings + lifecycle in the macOS app
  - You are looking for the Browser page that matches your task
title: "Browser (OpenClaw-managed)"
---

OpenClaw can run a **separate Chrome, Brave, Edge, or Chromium profile** for the agent. The agent opens tabs, reads pages, clicks, and types there. This `openclaw` profile never touches your personal browser profile.

The built-in `user` profile is different: it attaches to your real signed-in Chrome session.

If you already use [OpenCode Browse with Chrome](/cli/mcp/registry#opencode-browse-with-chrome), connect it separately as an MCP server. It does not use OpenClaw's browser profiles or Browser panel.

<a id="quick-start" /><a id="plugin-control" /><a id="agent-guidance" /><a id="missing-browser-command-or-tool" />
<a id="profiles%3A-openclaw%2C-user%2C-chrome" /><a id="profiles-openclaw-user-chrome" /><a id="browser-panel-in-the-control-ui" /><a id="browser-handoff" />
<a id="configuration" /><a id="tab-cleanup-ownership" /><a id="screenshot-vision-(text-only-model-support)" /><a id="screenshot-vision-text-only-model-support" />
<a id="ports-and-reachability" /><a id="ssrf-policy" /><a id="profile-behavior" /><a id="use-brave-or-another-chromium-based-browser" />
<a id="macos" /><a id="windows" /><a id="linux" /><a id="local-vs-remote-control" />
<a id="node-browser-proxy-(zero-config-default)" /><a id="node-browser-proxy-zero-config-default" /><a id="browserless-(hosted-remote-cdp)" /><a id="browserless-hosted-remote-cdp" />
<a id="browserless-docker-on-the-same-host" /><a id="direct-websocket-cdp-providers" /><a id="browserbase" /><a id="notte" />
<a id="security" /><a id="profiles-(multi-browser)" /><a id="profiles-multi-browser" /><a id="existing-session-via-chrome-devtools-mcp" />
<a id="custom-chrome-mcp-launch" /><a id="existing-session-feature-limitations" /><a id="isolation-guarantees" /><a id="browser-selection" />
<a id="control-api-(optional)" /><a id="control-api-optional" /><a id="troubleshooting" /><a id="cdp-startup-failure-vs-navigation-ssrf-block" />
<a id="agent-tools-%2B-how-control-works" /><a id="agent-tools-+-how-control-works" />

<a id="where-each-section-moved" />

Open the page that matches your task:

| Page                                                                         | Read it when                                                                                                                             |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| [Browser setup](/tools/browser/setup)                                        | You are turning the browser on for the first time, or the tool is missing.                                                               |
| [Browser profiles](/tools/browser/profiles)                                  | You are choosing a profile, signing in to sites, or using [Browser handoff](/tools/browser/profiles#browser-handoff) (**Take control**). |
| [Browser configuration](/tools/browser/configuration)                        | You need the config block, ports, SSRF policy, or a different Chromium binary.                                                           |
| [Remote and hosted browsers](/tools/browser/remote)                          | The browser lives on another machine, or you use a hosted CDP provider.                                                                  |
| [Multi-profile and existing-session attach](/tools/browser/existing-session) | You want extra named profiles or the agent inside your signed-in browser.                                                                |
| [Browser troubleshooting](/tools/browser/troubleshooting)                    | The browser will not start, a navigation is blocked, or you run Linux or a WSL2 Gateway with Windows Chrome.                             |
| [Browser agent tools](/tools/browser/agent-tools)                            | You need the browser tool actions and the arguments an agent passes.                                                                     |
| [Browser control API](/tools/browser-control)                                | You are scripting the loopback HTTP API, snapshots and refs, batches, or waits.                                                          |
| [Browser security](/gateway/security/browser-control)                        | You are reviewing browser risks, control-API auth, remote CDP tokens, or the SSRF policy.                                                |

## What you get

- Tab control, clicks, typing, snapshots, screenshots, and PDFs.
- Answers about a page without returning the whole page.
- Downloads, saved to the managed downloads directory. From a Docker sandbox browser, one download can be at most 100 MiB.
- A [Browser panel](/tools/browser/profiles#browser-handoff) where you can sign in when the agent asks. **Take control** pauses the agent for steps such as CAPTCHAs.
- Several profiles, such as `openclaw`, `work`, and `remote`.

On macOS, you can copy cookies from your own Chrome-family profile into a managed profile. Local storage and IndexedDB are not copied. See [Profiles](/tools/browser/existing-session#profiles-multi-browser).

## Related

- [Tools Overview](/tools) - all available agent tools
- [Sandboxing](/gateway/sandboxing) - browser control in sandboxed environments
- [Security](/gateway/security) - browser control risks and hardening
- [Web fetch](/tools/web-fetch) - retrieve a page without driving a browser
- [Diffs](/tools/diffs) - read-only diff viewer and file renderer for agents
- [Sign in to sites](/tools/browser/profiles#sign-in-to-sites) - signing a profile into a site before automating it
