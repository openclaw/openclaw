---
summary: "Per-tool settings for exec, delegated administration, loop detection, web search and fetch, media understanding, and the plan tool"
read_when:
  - Tuning `exec` timeouts, approvals, or `apply_patch`
  - Controlling approvals for delegated OpenClaw setup and repair
  - Configuring web search, web fetch, or inbound media understanding
  - Turning tool-loop detection or `progress_card` on or off
title: "Configuration — built-in tool settings"
---

Settings for individual built-in tools. Whether a run may call them at all is decided by [tool policy](/gateway/config-tools/tool-policy).

## `tools.exec`

```json5
{
  tools: {
    exec: {
      backgroundMs: 10000,
      timeoutSeconds: 1800,
      cleanupMs: 1800000,
      approvalRunningNoticeMs: 10000,
      notifyOnExit: true,
      notifyOnExitEmptySuccess: true,
      commandHighlighting: false,
      applyPatch: {
        enabled: true,
        allowModels: ["gpt-6-astra"],
      },
    },
  },
}
```

The example shows the defaults, except `applyPatch.allowModels`. It is unset by default, which allows any compatible model.

| Key                       | Description                                                                                                                                                                                                                             |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backgroundMs`            | A command still running after this long moves to the background.                                                                                                                                                                        |
| `timeoutSeconds`          | Command timeout.                                                                                                                                                                                                                        |
| `approvalRunningNoticeMs` | Post a notice when an approved command runs longer than this. `0` disables it.                                                                                                                                                          |
| `grantExpiryDays`         | Days (1–3650) that **Always allow** lasts for automations. When unset, it lasts until you revoke it or change the automation. Applies to new grants only. See [Standing grants](/tools/exec-approvals#standing-grants-for-automations). |

## `tools.openclaw`

`autoApproveChanges` decides whether the agent can change OpenClaw's own setup
through the `openclaw` tool without asking you.

| Value   | Effect                                                              |
| ------- | ------------------------------------------------------------------- |
| Omitted | Sessions with Full access do not ask. Restricted sessions do.       |
| `false` | Always ask, unless the operator chose Full access for this session. |
| `true`  | Do not ask for permitted changes.                                   |

Set it for one agent with
`agents.entries.<agentId>.tools.openclaw.autoApproveChanges`.

To require approval for every agent by default:

```json5
{
  tools: {
    openclaw: {
      autoApproveChanges: false,
    },
  },
}
```

<Warning>
With `true`, the agent can change services and install plugins, which can run code
on the host. This applies even when its exec or edit tools are denied.
</Warning>

See [Delegated setup and repair](/gateway/permission-modes#delegated-setup-and-repair).

## `tools.loopDetection`

OpenClaw stops an agent that repeats the same tool call. The third identical call
gets a warning. The twentieth is blocked. By default the turn ends with
`tool_repeat_limit` if every call in the batch is blocked. For in-process embedded
turns, including the Gateway and `openclaw agent --local`, set `recoveryAttempts`
to `1` or `2` for extra model requests per user message (default: `0`).
Worker-hosted turns ignore `recoveryAttempts` and still stop when the guard
blocks the whole batch.
Override individual fields with `agents.entries.*.tools.loopDetection`. See
[Tool-loop detection](/tools/loop-detection).

```json5
{
  tools: {
    loopDetection: {
      enabled: false, // turn the repeat guard off
    },
  },
}
```

## `tools.web`

```json5
{
  tools: {
    web: {
      search: {
        enabled: true,
        provider: "brave", // optional; omit for auto-detect
        maxResults: 5,
        timeoutSeconds: 30,
        cacheTtlMinutes: 15,
      },
      fetch: {
        enabled: true,
        provider: "firecrawl", // optional; omit for auto-detect
        maxChars: 20000,
        maxCharsCap: 20000,
        maxResponseBytes: 750000,
        timeoutSeconds: 30,
        cacheTtlMinutes: 15,
        maxRedirects: 3,
        readability: true,
        userAgent: "custom-ua",
      },
    },
  },
  plugins: {
    entries: {
      brave: {
        config: {
          webSearch: { apiKey: "brave_api_key" }, // or BRAVE_API_KEY env
        },
      },
    },
  },
}
```

The `tools.web` values shown are the defaults, except `provider` and `userAgent`.

- Put search API keys under `plugins.entries.<plugin>.config.webSearch`. See [Web search](/tools/web#storing-api-keys).
- `maxChars` cannot exceed `maxCharsCap`. Raise both for longer pages.
- `maxResponseBytes` must be between 32,000 and 10,000,000.

## `tools.media`

Lets the agent understand images, audio, and video that people send:

```json5
{
  tools: {
    media: {
      concurrency: 2,
      models: [
        { provider: "openai", model: "gpt-4o-mini-transcribe", capabilities: ["audio"] },
        {
          type: "cli",
          command: "whisper",
          args: ["--model", "base", "{{AttachmentPath}}"],
          capabilities: ["audio"],
        },
        { provider: "ollama", model: "gemma4:26b", capabilities: ["image"] },
        { provider: "google", model: "gemini-3-flash-preview", capabilities: ["video"] },
      ],
      audio: { enabled: true, preferredModel: "openai/gpt-4o-mini-transcribe" },
      image: { enabled: true, preferredModel: "ollama/gemma4:26b" },
      video: { enabled: true },
    },
  },
}
```

Each entry in `models` lists what it can handle. If a model fails, the next one is tried. `preferredModel` moves a model to the front. It accepts `provider/model`, a model id, `provider:<id>`, or `cli:command`.

Settings such as `maxBytes` and `timeoutSeconds` under `audio`, `image`, and `video` are defaults. A model entry can override them.

<a id="media-model-entry-fields" />

### Model entry keys

| Key                                                            | Applies to | Description                                                                                                                       |
| -------------------------------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `capabilities`                                                 | all        | `image`, `audio`, `video`, or several.                                                                                            |
| `prompt`, `maxChars`, `maxBytes`, `timeoutSeconds`, `language` | all        | Overrides for this model. `timeoutSeconds` on an image model also applies to the `view_image` tool.                               |
| `type`                                                         | all        | `"provider"` (default) or `"cli"`.                                                                                                |
| `provider`, `model`                                            | provider   | Provider and model id.                                                                                                            |
| `profile`, `preferredProfile`                                  | provider   | Auth profile to use.                                                                                                              |
| `command`, `args`                                              | cli        | Program to run and its arguments. `args` accepts [template variables](/gateway/config-automation#media-model-template-variables). |

`openclaw doctor --fix` changes the old `{input}` placeholder to `{{AttachmentPath}}`.

<a id="toolsupdateplan"></a>

## `tools.updatePlan`

`progress_card` is the tool agents use to show a plan and status for longer work. It is on by default for every model. Set `false` to remove it:

```json5
{
  tools: {
    updatePlan: false, // hide progress_card from every run
  },
}
```

In tool policies, use the name `progress_card`. The old name `update_plan` still works.

`openclaw doctor --fix` moves the older `tools.experimental.planTool` setting here.
