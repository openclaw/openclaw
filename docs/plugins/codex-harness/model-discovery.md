---
summary: "Codex app-server model discovery, offline hints, and catalog rules"
read_when:
  - You are debugging the Codex model picker
  - You need the offline fallback model hints
  - You are pointing Codex at a custom catalog or broker
title: "Codex model discovery"
sidebarTitle: "Model discovery"
---

How OpenClaw finds Codex models, and what to do when one is missing. Part of the [Codex harness](/plugins/codex-harness) guide.

## Model discovery

The Codex plugin asks the app-server which models it offers. The list depends on your account and on the Codex version in use. `/codex models` shows the live list. A listed model isn't proof that your account can use it.

OpenClaw starts Codex for discovery when you open a model picker, create a Codex session, run a turn, or ask for account status, so the first use of an idle agent can take a few seconds. An unused process stops after five minutes.

To refresh the full list, use **Refresh** on the Models page, or call `models.list` with `view: "all"` and `refresh: true`. If you change Codex configuration outside OpenClaw, reload or restart Codex first. After an account or configuration change, models stay unavailable until discovery succeeds again.

### Settings

| `plugins.entries.codex.config` field | Default | Meaning                                                                                                    |
| ------------------------------------ | ------- | ---------------------------------------------------------------------------------------------------------- |
| `discovery.enabled`                  | `true`  | `false` skips native model and account checks completely.                                                  |
| `discovery.timeoutMs`                | `10000` | Time in milliseconds for account checks and all catalog pages after sign-in and shared app-server startup. |

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: { discovery: { enabled: true, timeoutMs: 10000 } },
      },
    },
  },
}
```

If you omit `discovery.timeoutMs`, OpenClaw uses `timeouts["plugin.codex.model-discovery"]`, then 10 seconds. An explicit value takes precedence, even if it is 10 seconds. Codex can need five seconds to refresh its list or fall back.

When you switch models, Codex checks whether the new model needs a new thread. This check allows 10 seconds per page, independent of catalog discovery. Set `timeouts["plugin.codex.thread.model-switch-page"]` in milliseconds to change that limit. If a page times out, OpenClaw skips the version comparison.

The local login check has its own 3-second timeout (`timeouts["plugin.codex.native-auth.probe"]`). It and [shared startup](/plugins/codex-harness/timeouts) do not use up the catalog timeout.

### A model fails or is missing

- **The model needs a newer Codex.** GPT-6.3 Astra needs Codex `0.177.0` or newer. [Install a newer Codex](/plugins/codex-harness/app-server-transport#newer-installed-codex), or use the OpenClaw harness, which has no Codex version requirement.
- **Discovery is unavailable.** The subscription route shows the offline list below. It doesn't prove account access. A successful response always replaces it, even an empty one, and HTTP `401` or `403` gives an empty list.
- **The ChatGPT subscription list is separate.** If OpenAI returns an empty list, OpenClaw keeps the last one.

| Offline model | Display name | Reasoning efforts             |
| ------------- | ------------ | ----------------------------- |
| `gpt-5.6-sol` | GPT-5.6 Sol  | low, medium, high, xhigh, max |
| `gpt-5.5`     | GPT-5.5      | low, medium, high, xhigh      |
| `gpt-5.5-pro` | gpt-5.5-pro  | medium, high, xhigh           |

Codex manages delegation for `ultra` and the turn budget for [`persistent`](/tools/thinking). `persistent` appears only when Codex lists it. Astra, like GPT-6.2, starts with a 272K context window and has a 1M maximum; account limits take precedence.

### Speed options

On the Codex runtime, **Ultrafast** appears only when your account's own discovery lists it for that model. It stays hidden for native-only accounts and for logins that can't run discovery. With an API key, the Codex catalog must list the tier. On the OpenClaw runtime, an API key is enough. The tier isn't guaranteed for each request; see [Fast mode](/providers/openai/advanced#fast-mode).

A local `model_catalog_json` that lists no faster tiers for a model hides the speed selector for it on Codex.

### Custom catalogs and brokers

Set a custom catalog with Codex's startup setting `model_catalog_json`; a change to one thread doesn't reload it. Keep each model's complete metadata.

- To hide real model names behind an alias, set both `id` and `model` to the alias, with the `displayName` you want. A picker label alone doesn't hide the real ID from requests or session state.
- A catalog doesn't block other models. The broker must check the model on every request.
- A custom endpoint must still be a [supported Codex route](/plugins/codex-harness/routing), even with `agentRuntime.id: "codex"`. Don't remove safety metadata or weaken approval review to make a test pass.
- If the endpoint rejects grammar-format tools, see [Direct tools for a strict endpoint](/plugins/codex-harness/dynamic-tools#direct-tools-for-a-strict-endpoint).
- To keep existing native history out of the sidebar, set `sessionCatalog.enabled: false`.
