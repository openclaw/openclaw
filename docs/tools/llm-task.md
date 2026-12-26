---
summary: "JSON-only LLM tasks for workflows (optional plugin tool)"
read_when:
  - You want a JSON-only LLM step inside workflows
  - You need schema-validated LLM output for automation
title: "LLM task"
---

`llm-task` is a bundled **optional plugin tool** that makes one LLM call and returns
JSON, optionally validated against a JSON Schema. Use it to add an LLM step to a
workflow engine such as Lobster.

## Enable

1. Enable the plugin:

```json
{
  "plugins": {
    "entries": {
      "llm-task": { "enabled": true }
    }
  }
}
```

2. Allow the tool:

```json
{
  "tools": {
    "alsoAllow": ["llm-task"]
  }
}
```

`alsoAllow` adds `llm-task` to the active tool profile. `tools.allow` instead limits the
agent to the tools you list.

## Config (optional)

```json
{
  "plugins": {
    "entries": {
      "llm-task": {
        "enabled": true,
        "llm": {
          "allowModelOverride": true,
          "allowedCompletionModels": ["openai/gpt-5.6-sol"],
          "allowAuthProfileOverride": true
        },
        "config": {
          "defaultProvider": "openai",
          "defaultModel": "gpt-5.6-sol",
          "defaultAuthProfileId": "main",
          "maxTokens": 800,
          "timeoutMs": 30000
        }
      }
    }
  }
}
```

| Key                            | Effect                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------- |
| `llm.allowModelOverride`       | Lets calls select a model other than the agent default.                                           |
| `llm.allowedCompletionModels`  | Restricts every call to these models. Include the agent's default model as well as any overrides. |
| `llm.allowAuthProfileOverride` | Permits `defaultAuthProfileId` and the per-call `authProfileId` parameter.                        |
| `config.*`                     | Defaults used when a call omits the matching parameter.                                           |

If an older release created your `llm-task` entry, run `openclaw doctor --fix` once. It
adds the `llm` permissions and moves `config.allowedModels` to
`llm.allowedCompletionModels`.

## Tool parameters

| Parameter       | Type   | Notes                                                                                                                                         |
| --------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt`        | string | Required. Task instruction for the LLM.                                                                                                       |
| `input`         | any    | Optional payload; serialized to JSON and appended to the prompt.                                                                              |
| `schema`        | object | Optional JSON Schema. OpenClaw validates the output against it.                                                                               |
| `provider`      | string | Overrides `defaultProvider` / the agent's default provider.                                                                                   |
| `model`         | string | Overrides `defaultModel`; accepts bare model ids, aliases, or a `provider/model` ref (a duplicate provider prefix is stripped automatically). |
| `thinking`      | string | Reasoning level (e.g. `low`, `medium`); must be one supported by the resolved model.                                                          |
| `authProfileId` | string | Overrides `defaultAuthProfileId`.                                                                                                             |
| `temperature`   | number | Best-effort; not all providers honor it.                                                                                                      |
| `maxTokens`     | number | Best-effort cap on output tokens.                                                                                                             |
| `timeoutMs`     | number | Run timeout; default `30000`.                                                                                                                 |

## Output

Returns `details.json` (the parsed JSON) plus `details.provider` and `details.model`,
which name what actually ran.

Each call starts fresh. The model does not see the agent's conversation, the call does
not run lifecycle hooks or post to a channel, and OpenClaw does not fall back to another
provider or model.

Not every runtime can do this:

- A runtime without support fails with `does not support isolated completion`. The
  bundled Claude and Gemini CLI runtimes are supported.
- Gemini CLI needs Gemini API-key or Vertex auth. Google OAuth and compute/Code Assist
  auth are rejected. Prompts that contain `@path` includes or start with a `/command`
  also fail.
- Agents API may keep its own built-in helpers available to the model. Use another
  runtime if your workflow must run with no tools at all.

## Example: Lobster workflow step

### Important limitation

The example below works only with the **standalone Lobster CLI**, where
`openclaw.invoke` has the correct Gateway URL and auth.

Nested `openclaw.invoke` calls are **not reliable** in the **embedded** Lobster runner
inside OpenClaw. There, call `llm-task` directly outside Lobster, or use Lobster steps
that do not need `openclaw.invoke`.

For embedded Lobster, use the plugin’s native `llm.invoke --provider embedded` stage. It runs a tool-free completion as the calling agent through the host’s `api.runtime.subagent.complete` API and does not invoke this separate optional `llm-task` tool. Without a model it uses that agent’s configured models; an explicit model override needs a request allowed to override models (an `operator.admin` caller), or, for a request without an operator client, `plugins.entries.lobster.subagent.allowModelOverride` and `subagent.allowedModels`. As with this tool, `isolated-agent-runtime` may retain built-in helpers, so it is not a literal zero-tool guarantee for every harness. See [Lobster](/tools/lobster) for the embedded workflow syntax.

Standalone Lobster CLI example:

```lobster
openclaw.invoke --tool llm-task --action json --args-json '{
  "prompt": "Given the input email, return intent and draft.",
  "thinking": "low",
  "input": {
    "subject": "Hello",
    "body": "Can you help?"
  },
  "schema": {
    "type": "object",
    "properties": {
      "intent": { "type": "string" },
      "draft": { "type": "string" }
    },
    "required": ["intent", "draft"],
    "additionalProperties": false
  }
}'
```

## Safety notes

- The model gets no tools, except for the Agents API limitation above.
- Treat output as untrusted unless you validate it with `schema`.
- Put approvals before any side-effecting step (send, post, exec) that consumes
  this output.

## Related

- [Thinking levels](/tools/thinking)
- [Sub-agents](/tools/subagents)
- [Slash commands](/tools/slash-commands)
