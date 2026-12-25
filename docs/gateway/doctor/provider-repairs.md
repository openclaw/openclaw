---
summary: "Provider override, browser, OAuth TLS, and route repairs (checks 2b-2g)"
title: "Provider and route repairs"
read_when:
  - Doctor warns about a provider override, Codex route, or Chrome MCP readiness
---

These checks cover provider overrides, browser setup, OAuth certificates, and old Codex routes.

## Checks 2b-2g

<AccordionGroup>
  <Accordion title="2b. OpenCode provider overrides">
    Doctor warns when `models.providers.opencode`, `opencode-zen`, or `opencode-go` overrides the catalog of the official plugin you have enabled. The override can send models to the wrong API or show their cost as zero. Remove the entry to use the plugin's catalog. Without the plugin, the entry works as a normal custom provider.
  </Accordion>
  <Accordion title="2c. Browser migration and Chrome MCP readiness">
    **Extension relay**

    - Doctor removes a retired relay `cdpUrl` from extension profiles.
    - Doctor warns while `browser.extensionRelay.allowLegacyAuth` is on. Update your paired Chrome extensions and CDP clients, then set it to `false`.
    - Doctor does not inspect your personal browser profiles. On the machine that runs Chrome, check the extension with `openclaw browser extension status --json`.

    To repair the extension registration after an upgrade:

    ```bash
    openclaw browser extension install --no-store
    ```

    For first-time setup, run `openclaw browser extension install`. On macOS with Google Chrome, reopen Chrome and approve OpenClaw when prompted. On other browsers and platforms, install the extension from the Store yourself.

    **Chrome MCP**

    If you use `defaultProfile: "user"` or an `existing-session` profile, Doctor checks that Chrome is installed on the same host and is version 144 or newer. You must also:

    1. Turn on remote debugging in the browser, for example at `chrome://inspect/#remote-debugging`, `brave://inspect/#remote-debugging`, or `edge://inspect/#remote-debugging`.
    2. Approve the first attach prompt in the browser.

    `responsebody`, PDF export, download interception, and batch actions still need a managed browser or a raw CDP profile. This check does not apply to Docker, sandbox, or remote browsers.

  </Accordion>
  <Accordion title="2d. OAuth TLS prerequisites">
    With an OpenAI Codex OAuth profile, Doctor checks that Node can validate the certificate of the OpenAI login endpoint. If this fails, for example with `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`, Doctor prints the fix for your platform. On macOS with Homebrew Node, the fix is usually `brew postinstall ca-certificates`. With `--deep`, the check also runs when the Gateway is healthy.
  </Accordion>
  <Accordion title="2e. Codex OAuth provider overrides">
    Old transport settings under `models.providers.openai-codex` can stop Codex OAuth from working. Doctor warns so you can remove them. Custom proxies and header-only overrides do not trigger the warning.
  </Accordion>
  <Accordion title="2f. Codex route repair">
    `openclaw doctor --fix` moves old Codex settings to the current form, in config and in saved sessions:

    | Old | Current |
    | --- | --- |
    | `openai-codex/gpt-*` model refs | `openai/gpt-*` |
    | `agentRuntime.id: "codex-cli"` | `agentRuntime.id: "codex"` |
    | Runtime pins on saved sessions | Removed. The provider or model sets the runtime. |

    Your fallback lists and per-model settings are kept. An `openai/` prefix does not by itself select Codex. See [OpenAI implicit agent runtime](/providers/openai#implicit-agent-runtime).

    In chat, `/codex ...` controls a native Codex conversation. `/acp ...` uses the external ACP adapter.

  </Accordion>
  <Accordion title="2g. Session route cleanup">
    After you move models away from a plugin such as Codex, old sessions can keep automatic settings for the old route. `openclaw doctor --fix` clears them.

    Doctor reports models that you picked yourself but does not change them. Switch those sessions with `/model ...`, or start over with `/new`.

  </Accordion>
</AccordionGroup>

## Related

- [Doctor](/gateway/doctor)
- [Config and migration repairs](/gateway/doctor/config-migrations)
