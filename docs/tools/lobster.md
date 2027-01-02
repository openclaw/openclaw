---
summary: "Typed workflow runtime for OpenClaw with resumable approval and input gates."
title: Lobster
read_when:
  - You want repeatable multi-step workflows with approvals or structured questions
  - You need to resume a workflow without re-running earlier steps
---

Lobster runs a multi-step workflow as one tool call. The workflow pauses for approval or
input before side effects such as send, post, or delete. Resuming it does not run the
earlier steps again.

<a id="why" />

For example, one call can triage email and stop before it sends anything:

```json
{ "action": "run", "pipeline": "email.triage --limit 20", "timeoutMs": 30000 }
```

```json
{
  "ok": true,
  "status": "needs_approval",
  "output": [{ "summary": "5 need replies, 2 need action" }],
  "requiresApproval": {
    "type": "approval_request",
    "prompt": "Send 2 draft replies?",
    "items": [],
    "resumeToken": "..."
  }
}
```

<a id="how-it-works" />

## Enable

Lobster is an **optional** plugin tool that you install separately:

```bash
openclaw plugins install @openclaw/lobster
```

Installation applies to a running Gateway automatically; otherwise it takes effect
on the next startup. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

Then allow the tool globally:

```json
{
  "tools": {
    "alsoAllow": ["lobster"]
  }
}
```

Or per-agent:

```json
{
  "agents": {
    "entries": {
      "main": {
        "tools": {
          "alsoAllow": ["lobster"]
        }
      }
    }
  }
}
```

<Note>
`alsoAllow` adds `lobster` to the active tool profile. `tools.allow` instead limits the
agent to the tools you list.
</Note>

The tool is not available in sandboxed sessions.

The plugin does not need the standalone Lobster CLI. To use the CLI outside OpenClaw,
install it from the [Lobster repo](https://github.com/openclaw/lobster).

## Pattern: small CLI + JSON pipes + approvals

Build tiny commands that speak JSON, then chain them into one Lobster call.
(Example command names below - swap in your own.)

```bash
inbox list --json
inbox categorize --json
inbox apply --json
```

```json
{
  "action": "run",
  "pipeline": "exec --json --shell 'inbox list --json' | exec --stdin json --shell 'inbox categorize --json' | exec --stdin json --shell 'inbox apply --json' | approve --preview-from-stdin --limit 5 --prompt 'Apply changes?'",
  "timeoutMs": 30000
}
```

If the pipeline requests approval, resume with the token:

```json
{
  "action": "resume",
  "token": "<resumeToken>",
  "approve": true
}
```

Example: map input items into tool calls:

```bash
gog.gmail.search --query 'newer_than:1d' \
  | openclaw.invoke --tool message --action send --each --item-key message --args-json '{"provider":"telegram","to":"..."}'
```

## JSON-only LLM steps (llm-task)

For a structured LLM step in a workflow, enable the optional
[`llm-task`](/tools/llm-task) tool:

```json
{
  "plugins": {
    "entries": {
      "llm-task": { "enabled": true }
    }
  },
  "agents": {
    "entries": {
      "main": {
        "tools": { "alsoAllow": ["llm-task"] }
      }
    }
  }
}
```

### Important limitation: embedded Lobster vs `openclaw.invoke`

The installed plugin runs workflows inside the Gateway. There, `openclaw.invoke` does not
get a Gateway URL or auth automatically, so nested calls such as this one are **not
reliable**. Call `llm-task` directly outside Lobster, or use steps that do not need
`openclaw.invoke`.

With the **standalone Lobster CLI**, configured with the correct Gateway URL and auth,
you can use:

```lobster
openclaw.invoke --tool llm-task --action json --args-json '{
  "prompt": "Given the input email, return intent and draft.",
  "thinking": "low",
  "input": { "subject": "Hello", "body": "Can you help?" },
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

`openclaw.invoke` and `clawd.invoke` read `OPENCLAW_TOKEN` or `CLAWD_TOKEN` only for
`localhost`, `127.0.0.1`, or `[::1]`. For any other endpoint, pass `--token`. This is the
Gateway credential, not the workflow's resume `token`.

If a call times out or fails after it was sent, Lobster does not retry it, because the
Gateway may already have performed the action. Check before you run it again.

## Workflow files (.lobster)

Lobster can run YAML/JSON workflow files with `name`, `args`, `steps`, `env`,
`condition`, and `approval` fields. Set `pipeline` to the file path in the tool
call.

```yaml
name: inbox-triage
args:
  tag:
    default: "family"
steps:
  - id: collect
    command: inbox list --json
  - id: categorize
    command: inbox categorize --json
    stdin: $collect.stdout
  - id: approve
    command: inbox apply --approve
    stdin: $categorize.stdout
    approval: required
  - id: execute
    command: inbox apply --execute
    stdin: $categorize.stdout
    condition: $approve.approved
```

Notes:

- `stdin: $step.stdout` and `stdin: $step.json` pass a prior step's output.
- `condition` (or `when`) can gate steps on `$step.approved`.

### Injected environment variables

Steps inherit the parent environment and these variables:

| Variable             | Value                                                                                                                   |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `LOBSTER_ARG_<NAME>` | One per workflow arg. The name is uppercase, with other characters replaced by `_`: `user-id` is `LOBSTER_ARG_USER_ID`. |
| `LOBSTER_ARGS_JSON`  | All args as one JSON string.                                                                                            |

There are no variables for step output. Use `$step.stdout`, `$step.json`, or
`$step.json.<field>` in a `stdin:`, `env:`, or `condition:` value.

## Tool parameters

### `run`

```json
{
  "action": "run",
  "pipeline": "gog.gmail.search --query 'newer_than:1d' | email.triage",
  "cwd": "workspace",
  "timeoutMs": 30000,
  "maxStdoutBytes": 512000
}
```

Run a workflow file with args:

```json
{
  "action": "run",
  "pipeline": "/path/to/inbox-triage.lobster",
  "argsJson": "{\"tag\":\"family\"}"
}
```

| Field            | Default     | Notes                                                                                                        |
| ---------------- | ----------- | ------------------------------------------------------------------------------------------------------------ |
| `pipeline`       | required    | Inline pipeline string, or a path ending in `.lobster`/`.yaml`/`.yml`/`.json` for a workflow file.           |
| `cwd`            | gateway cwd | Relative working directory; must resolve inside the gateway working directory (absolute paths are rejected). |
| `timeoutMs`      | `20000`     | Aborts the run if exceeded.                                                                                  |
| `maxStdoutBytes` | `512000`    | Aborts if captured stdout, stderr, or the embedded JSON result exceeds this size.                            |
| `argsJson`       | -           | JSON object of args for a workflow file, as a string (ignored for inline pipelines).                         |

### `resume`

```json
{
  "action": "resume",
  "token": "<resumeToken>",
  "approve": true
}
```

For approvals, use `token` or `approvalId` from `requiresApproval` and a boolean
`approve`. For input, use `token` from `requiresInput` and `responseJson`.
To cancel either kind of checkpoint, use `cancel: true` instead of a decision.
Supply exactly one of `approve`, `responseJson`, or `cancel: true`.

### Structured input

A workflow `input` step or an inline `ask` stage returns `needs_input` with the
question, a JSON Schema and a resume token. Optional `defaults` and `subject`
provide suggested values and material to review. For example:

```json
{
  "status": "needs_input",
  "requiresInput": {
    "type": "input_request",
    "prompt": "What feedback should be included?",
    "responseSchema": { "type": "string" },
    "resumeToken": "<resumeToken>"
  }
}
```

The agent presents the question in chat, then sends the user's answer as JSON:

```json
{
  "action": "resume",
  "token": "<resumeToken>",
  "responseJson": "\"Please shorten the introduction.\""
}
```

`responseJson` can encode any value the schema allows. If the answer is not valid, you
can correct it and resume again. A resume can return another question or approval request.

Keep the returned token: the plugin cannot list pending checkpoints. Tokens are not bound
to a user or session, so anyone allowed to use the tool can resume with one.

## Output envelope

Lobster returns a JSON envelope with one of four statuses:

- `ok` - finished successfully
- `needs_approval` - paused; `requiresApproval` carries a `resumeToken` and a
  short `approvalId`, either of which can resume the run
- `needs_input` - paused; `requiresInput` carries the question, answer schema
  and `resumeToken`
- `cancelled` - explicitly denied or cancelled

## Approvals

If `requiresApproval` is present, inspect the prompt and decide:

- `approve: true` - resume and continue side effects
- `approve: false` - cancel and finalize the workflow

Use `approve --preview-from-stdin --limit N` to attach a JSON preview to an approval
request. Paused workflows are stored in `~/.lobster/state`. Set `LOBSTER_STATE_DIR` to
change the directory.

## Safety

- **Runs its own commands**: enabling Lobster and allowing the `lobster` tool lets the
  model run the shell commands in its pipelines on the Gateway host. Exec approvals,
  `tools.exec`, and the exec rules of
  [session permission modes](/gateway/permission-modes) apply to the `exec` tool, not to
  Lobster. To keep an agent from running commands, leave `lobster` out of its tool
  allowlist.
- **Stopping**: stopping the agent turn, or reaching its time limit, stops running
  workflow commands and prevents later steps from starting.

## Troubleshooting

| Error                                                         | Cause / fix                                                                 |
| ------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `lobster runtime timed out`                                   | Pipeline exceeded `timeoutMs`. Increase it or split the pipeline.           |
| `lobster stdout exceeded maxStdoutBytes` (or `stderr`)        | Captured output exceeded the cap. Raise `maxStdoutBytes` or reduce output.  |
| `lobster runtime result exceeded maxStdoutBytes`              | The JSON result exceeded the cap. Raise `maxStdoutBytes` or reduce output.  |
| `run --args-json must be valid JSON`                          | `argsJson` (workflow-file runs) failed to parse. Fix the JSON string.       |
| `run --args-json must be a JSON object`                       | `argsJson` must hold one object, not an array or an object encoded twice.   |
| `lobster runtime failed` (or another `runtime_error` message) | The workflow runtime returned an error. Check the Gateway logs for details. |

<a id="learn-more" />

## Case study: community workflows

[brain-cli](https://github.com/bloomedai/brain-cli) uses Lobster pipelines such as
`weekly-review` and `inbox-triage`, each with approval gates, to manage three Markdown
vaults. See the
[announcement thread](https://x.com/plattenschieber/status/2014508656335770033).

## Related

- [Automation](/automation) - all automation mechanisms
- [Plugins](/tools/plugin) - install and manage plugins
- [Plugin tool authoring](/plugins/building-plugins#registering-agent-tools)
- [Tools Overview](/tools) - all available agent tools
- [Lobster plugin reference](/plugins/reference/lobster) - manifest, config, and tool reference for the plugin
