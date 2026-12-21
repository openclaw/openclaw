---
doc-schema-version: 1
summary: "Payload kinds, agent-turn flags, command and script payloads, and session execution styles"
read_when:
  - Choosing a system-event, agent-turn, command, or script payload
  - Setting a per-job model, thinking level, or tool policy
  - Deciding between main, current, isolated, and custom sessions
title: "Automation payloads"
sidebarTitle: "Payloads"
---

What an [automation](/automation/cron-jobs) runs and which session it runs in.

## Payloads

Every job carries exactly one payload kind, chosen by flag:

| Payload       | Flag                                           | Runs                                                       |
| ------------- | ---------------------------------------------- | ---------------------------------------------------------- |
| System event  | `--system-event <text>`                        | An ordinary turn in the owning agent’s main session        |
| Agent message | `--message <text>`                             | A model-backed agent turn                                  |
| Command       | `--command <shell>` or `--command-argv <json>` | A shell/process on the Gateway host, no model call         |
| Script        | `--script <file\|->`                           | A headless code-mode script using the owning agent's tools |

Use `openclaw automations list --all` to list enabled and disabled jobs. Doctor converts heartbeat monitors into editable `agentTurn` jobs; see [Heartbeat migration](/gateway/heartbeat). The Skill Workshop curator payload (`skillCollectionReview`) is retired: the Gateway deletes those rows on load, and the declaration key namespace `skill-collection-review:<agentId>` stays reserved. See [Unused-skill cleanup](/tools/skill-workshop#unused-skill-cleanup).

### Agent-turn options

<a id="param-message" />
<a id="param-model" />
<a id="param-fallbacks" />
<a id="param-clear-fallbacks" />
<a id="param-clear-model" />
<a id="param-thinking" />
<a id="param-clear-thinking" />
<a id="param-light-context" />
<a id="param-skip-if-scratch-empty" />
<a id="param-include-reasoning" />
<a id="param-tools" />

The `--clear-*` flags apply to `automations edit` and cannot be combined with the flag they clear.

| Flag                                                    | Effect                                                                                                                                                        |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--message <text>`                                      | Prompt text (required). A whitespace-only message counts as missing.                                                                                          |
| `--model <model>`                                       | Model override. An unresolved or disallowed model fails the run with a validation error.                                                                      |
| `--clear-model`                                         | Remove the model override and follow normal precedence.                                                                                                       |
| `--fallbacks <list>`                                    | Comma-separated fallback models, for example `openai/gpt-5.6-sol,openrouter/meta-llama/llama-3.3-70b-instruct:free`. `--fallbacks ""` runs with no fallbacks. |
| `--clear-fallbacks`                                     | Remove the fallback override and follow configured fallbacks.                                                                                                 |
| `--thinking <level>`                                    | `off\|minimal\|low\|medium\|high\|xhigh\|adaptive\|max\|ultra`. Available levels depend on the model and runtime.                                             |
| `--clear-thinking`                                      | Remove the thinking override.                                                                                                                                 |
| `--light-context`                                       | Skip workspace bootstrap file injection.                                                                                                                      |
| `--skip-if-scratch-empty`, `--no-skip-if-scratch-empty` | Skip the turn when its stored scratch is explicitly empty. Missing scratch still runs.                                                                        |
| `--include-reasoning`, `--no-include-reasoning`         | Include returned reasoning with a meaningful result. Reasoning alone does not turn a quiet check into a notification.                                         |
| `--tools <list>`                                        | Restrict the job's tools, for example `exec,read`. `--tools ""` disables all agent tools, including those used by a condition trigger.                        |
| `--clear-tools`                                         | Restore `*` (the owner session's current tool policy).                                                                                                        |

#### Tool policy

- Without `--tools` (or with `*`), each run uses the owner session's current tool policy, including group, agent, sandbox, and runtime restrictions. Policy changes apply from the next run.
- Jobs from a `read-only` owner session stay `read-only`: isolated and current-session runs omit managed mutation tools and deny exec.
- Detached jobs inherit the scheduling session's spawn depth, so `agents.defaults.subagents.maxSpawnDepth` bounds `sessions_spawn`.
- An agent that requests a finite list is capped to its creating turn's tools. An entry that matches no captured tool fails the create or edit and is named in the error; fix the name or runtime, or remove it.
- Agent-created script payloads, condition triggers, and jobs that captured Codex app authority store the creating turn's tools. Scripts reach MCP only through servers their list names.
- Converting an account-bound job to another payload kind and back keeps its account restriction.
- If policy metadata is missing, an authenticated operator must explicitly reauthorize the job, or its creator must recreate it with a fresh tool cap. Jobs that predate an explicit tool policy keep their behavior until their policy is edited.
- Scheduled turns can inspect and remove their own job through a self-scoped `automations` tool. It grants no control over other jobs.
- Disabling or removing a job, withdrawing `message`, or revoking its caller or plugin stops further reads from a running occurrence. Re-enabling does not restore revoked access.
- Starting a job manually does not give it the caller's extra permissions.

For Codex Gateway shell access, use `--tools exec,process`; Codex shows these as `gateway_exec` and `gateway_process`. Naming `exec` cannot widen the creator's access. When the creator's `exec` is fixed to the Gateway, the job keeps that target. With `tools.exec.host: "auto"`, the saved target decides placement; a conflicting explicit host or required sandbox blocks the command instead of moving it.

#### Channel reads and Discord writes

With `message` in the tool cap, scheduled turns can read supported channels. Operator jobs use operator read policy; channel-created jobs keep their creator account. Discord history reads from Control UI watches use the selected agent’s bot binding, then Discord’s configured default. Delivery settings grant no read access.

Scheduled turns can also `edit`, `delete`, `pin`, and `unpin` Discord messages. This needs `message` in the tool policy, an enabled account and action, the bot's Discord permissions, and a Discord plugin with [scheduled write support](/plugins/sdk-channel-plugins#scheduled-channel-administration). Agent-created jobs use Discord's delegated target restrictions; operator-created jobs use its operator target policy and can also use `channel-edit`.

Account-bound jobs can use `channel-edit` only after an authenticated Discord turn authorizes their current definition, and Discord's current permissions must allow the edit. An edit to the prompt, model, name, schedule, delivery, or tool policy from the owning conversation and account rebinds the job to that editor; without a matching Discord requester it clears the permission. To authorize again, ask the agent in the original Discord conversation to edit the job with a finite `toolsAllow` list that includes `message`, or recreate it there.

#### Operator continuations and linked jobs

An authenticated operator turn can schedule an `agentTurn` back into its own conversation with `sessionTarget: "session:<same session key>"`, or link a new `isolated` or `current` job to it. The job keeps the authenticated source, so it can finish authorized work (such as merging that conversation's PR) without another operator message. It never exceeds the original scopes, and the tool cap, sandbox, and tool denials still apply.

- Each occurrence rechecks the original scopes, role, device, access grant, and model restrictions. A revoked source disables the job with a terminal failure and asks you to recreate it from an authenticated turn.
- Rotating a shared Gateway token or password refuses jobs created through it. Jobs created through [trusted-proxy authentication](/gateway/trusted-proxy-auth) survive changes to `trustedProxies`, `userHeader`, or `requiredHeaders`, but are refused if you remove the user from `allowUsers`, change its identity scopes, or leave trusted-proxy mode.
- Message edits, branch switches, and resets keep the conversation link. Removing or archiving the conversation pauses the job.
- No source is captured for guests, scripts, unlinked jobs, another conversation, or jobs created without an authenticated operator turn (such as `cron.add` from the CLI). To bind an older job, see [Binding older jobs](/cli/cron#binding-older-jobs-to-their-conversation).
- Executable edits without that authentication discard the source; display-only edits and disable/enable keep it.
- Disabling or removing a job cancels its active occurrence, but a turn it started in another session (for example with `sessions_send`) keeps running.

While an `at` continuation in a named conversation waits for a result, it can call `automations` with `action: "next_check"` and `in: "3m"` to rearm the same job.

An agent-created job cannot use another conversation’s saved workspace or worktree, even with the same owner. Create it from the target conversation with `sessionTarget: "session:<that conversation’s session key>"`. Existing invalid jobs can only be paused, renamed, or removed.

#### Channel requesters and account-bound jobs

A job created by an authenticated channel requester runs with that linked person's current role and identity scopes; a configured command owner keeps its owner grant. A recorded human owner must still match the channel identity. A sender with no recorded owner runs in the sandbox it would get now: none for a command owner, the linked profile's role, or `gateway.roles.default` when unlinked.

An account-bound job created by a verified local administrator can read through its saved creator account. Executable edits need fresh authorization, and remote management cannot supply it. Blocked jobs show a `reauthorizationRequired` count in `openclaw automations status` and a flag on each job. Re-save the `toolsAllow` cap from the creator's authenticated turn, or recreate the job from the intended account.

### Inference account continuity

Scheduled runs use the same account order, keys, and fallbacks as an interactive turn of that agent. Main-session system events use the main session's model. Tool and delivery accounts are separate.

To pin an account, use `model@profile`, for example `openclaw automations edit <jobId> --model "openai/gpt-4.1@work"`. List accounts with `openclaw gateway call models.authStatus`. For Claude CLI's native login, select `anthropic/<model>@anthropic:claude-cli`.

- A pinned run uses only that account. If the profile no longer exists, the run stops before inference; choose another profile or remove the pin with `--model <provider/model>`.
- Older user-selected account bindings stay pinned while their profile exists. Older automatic bindings are ignored. Changing the model or agent removes an older binding.
- If no account can run the job, the run fails with the provider's sign-in error and the job stays enabled.

Model precedence for isolated jobs, highest first:

1. Per-job payload `model`
2. Gmail hook model override, when the run came from Gmail and that override is allowed
3. User-selected stored automation-session model
4. Per-agent `agents.entries.*.subagents.model`
5. Global `agents.defaults.subagents.model`
6. The agent's `model`
7. `agents.defaults.model` (no built-in default; unresolved selection fails the run)

Steps 4-5 also set fallbacks: a per-agent `subagents.model.fallbacks` override wins, even fallback-only, else the selected entry's.

A job with `--model` but no explicit or configured fallback list runs with no fallbacks. A user-selected session model is an [exact selection](/concepts/model-failover#selection-source-policy) in every session style: if it fails, the run fails instead of using configured fallbacks, but per-job `--fallbacks` still apply.

Fast mode for isolated runs resolves from stored session `fastMode`, then `agents.entries.*.fastModeDefault`, `agents.defaults.fastModeDefault`, and the model's `params.fastMode`. Auto mode uses `params.fastAutoOnSeconds` (default 60 seconds).

#### Local endpoint preflight

Before an isolated run, OpenClaw opens a TCP connection to configured `api: "ollama"` and `api: "openai-completions"` providers whose `baseUrl` is loopback, private-network, or `.local`. Providers with [`localService`](/gateway/local-model-services) and endpoints behind a managed proxy are not probed.

- The run is marked `skipped` only when every candidate in the fallback chain is unreachable.
- Results are shared for 5 minutes across scheduled runs; **Run Now** checks again immediately.
- Skipped runs add no error backoff. They follow the [failure-alert policy](/automation/cron-jobs/delivery#failure-notifications) without needing `failureAlert.includeSkipped`.

### Job scratch and quiet results

Each job can keep private task context in scratch, capped at 256 KiB. Scratch is injected into the run and omitted from job lists, definitions, and history.

<Warning>
Do not put API keys, tokens, or other secrets in scratch. It becomes model prompt
context even though it is omitted from job-list and history responses.
</Warning>

```bash
openclaw automations scratch <job-id> --set "Check only for newly blocked work."
openclaw automations scratch <job-id> --json
```

Use `--unset` to remove scratch and `--expected-revision <n>` to pin a known revision on writes. During a run, the `automations` tool exposes these self-scoped actions:

- `scratch_get` returns content and its revision. Large content is paged: continue with the returned `nextRead` until `nextOffset` is null. When `totalChars` is present, `scratch.content.length` must equal `(nextOffset ?? totalChars) - (offset ?? 0)` (UTF-16 units). If a page is truncated or unparseable, retry the same offset and revision with a smaller `maxChars`. If the revision changes, start again. A Code Mode call without `offset` or `maxChars` gets the whole value.
- `scratch_set` replaces the whole content (or clears it with `null`) and requires `expectedRevision`. On a conflict, read again and reconcile.
- `record_result` takes one outcome: `no_change`, `progress`, `done`, `blocked`, or `needs_attention`. All except `no_change` need a 1–2000 character summary. It sends no notification, and a different second result is rejected. Include [checks](/automation/cron-jobs/delivery#owner-conversation-repair) to request or verify repair.

Use a normal final reply for a visible result and `NO_REPLY` for silence. `blocked` and `needs_attention` stay visible in Automations until a later `progress` or `done`. The last meaningful result is included in the next prompt. A run that only failed a tool call and then ended silently is still a failure. `tasks:` blocks and `HEARTBEAT.md` are not read.

With `payload.skipIfScratchEmpty: true`, scratch containing only blank text, comments, headings, fence markers, or empty checklist stubs completes the run without a model call. History records `status: "ok"`, `completionStatus: "succeeded"`, and the summary `Automation scratch is explicitly empty`.

### Command payloads

Command payloads run a process on the Gateway host without a model turn, record stdout/stderr in history, and support `announce`, `webhook`, and `none` delivery.

<Note>
Command payloads run outside agent `tools.exec` policy and approval prompts. For command jobs, on-exit jobs, and Gateway-hosted streams, you need `operator.admin` to create the job, change what runs, enable it, or run it manually. Verified owners with `operator.write` can still pause, rename, delete, or [transfer eligible jobs](/gateway/operator-scopes#automations). A requester whose role requires a sandbox can save only a disabled draft; use an `agentTurn` job instead. Access is rechecked on each run.

When an agent-turn automation's exec needs approval, the run waits for a connected approval surface. **Always allow** grants later occurrences; see [Standing grants for automations](/tools/exec-approvals#standing-grants-for-automations).
</Note>

```bash
openclaw automations create "*/15 * * * *" \
  --name "Queue depth check" \
  --command "scripts/check-queue.sh" \
  --command-cwd "/srv/app" \
  --announce \
  --channel telegram \
  --to "-1001234567890"
```

`--command <shell>` runs through `sh -lc` on macOS and Linux, or `cmd.exe /d /s /c` on Windows (use `cmd.exe` syntax such as `%VAR%`). Use `--command-argv '["node","scripts/report.mjs"]'` for exact argv without shell parsing, or when the Gateway cannot report its platform. If a Windows job fails with `spawn sh ENOENT`, run `openclaw cron edit <job-id> --command <shell>` to store the Windows shell.

| Flag                          | Effect                                             |
| ----------------------------- | -------------------------------------------------- |
| `--command-cwd`               | Working directory                                  |
| `--command-env KEY=VALUE`     | Environment override (repeatable)                  |
| `--command-input`             | Text written to stdin                              |
| `--timeout-seconds`           | Run timeout; default 10 minutes                    |
| `--no-output-timeout-seconds` | Fail when the process prints nothing for this long |
| `--output-max-bytes`          | Captured output cap                                |

On `automations edit`, `--command-env` replaces all stored overrides; repeat every variable to keep.

Delivery sends stdout, or stderr if stdout is empty, or a labeled block if both are present. Output of only `NO_REPLY` posts nothing. Exit code `0` records `ok`; a non-zero exit, signal, or timeout records `error` and can trigger failure alerts.

On Linux, children left in the command's process group are stopped after it exits (a service started with `setsid` keeps running). If the Gateway crashes mid-command, the run is recorded as interrupted and not replayed. Scheduled backups on Linux require the full Gateway install; see [Install the full OpenClaw Gateway on Linux](/platforms/linux#cli-and-ssh-alternative).

### Script payloads

Script payloads run headlessly in the code-mode executor, without an agent turn. They are on by default; `cron.triggers.enabled: false` disables script payloads, condition triggers, and stream schedules. Script jobs support only `main` and `isolated` session targets.

```bash
openclaw automations create "0 * * * *" \
  --name "Hourly queue check" \
  --script ./automation/check-queue.js \
  --script-timeout-seconds 300 \
  --script-tool-budget 50 \
  --session isolated \
  --announce
```

`--script <file|->` reads JavaScript from a file or stdin. `--script-timeout-seconds` defaults to 300 (max 900); `--script-tool-budget` defaults to 50 calls (max 200).

- **Access:** Scripts and condition checks created through an authenticated Gateway connection (including the CLI) need `operator.write` to use arbitrary tools. A script limited to `sessions_list`, `sessions_history`, and `sessions_search` can use `operator.sessions.read`; one with no tools needs no extra scope. Each start uses the requester's current access. If a job is refused, have an administrator grant write access or narrow its tools. Requesters that need a restricted environment must use `agentTurn`.
- **Automation actions:** Scripts get only self-scoped status, list, get, remove, runs, and `next_check`. To resume a conversation later, schedule an `agentTurn`.
- **MCP:** Follow the [MCP rules for condition scripts](/automation/cron-jobs/schedules#mcp-tools-in-scripts). Connection time counts against the script timeout and each call against the tool budget.

The script may return an object with these optional fields:

| Field       | Effect                                                                                                                                                                                                                       |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `notify`    | Text delivered through the job's delivery mode. If omitted, nothing is delivered. For a `main` job, it is posted as a chat notice.                                                                                           |
| `checks`    | [Request repair or verify recovery](/automation/cron-jobs/delivery#owner-conversation-repair) independently of `notify`.                                                                                                     |
| `result`    | A dashboard outcome shaped like `record_result`, for example `{ outcome: "needs_attention", summary: "Disk usage is 96%." }`. Sends nothing.                                                                                 |
| `wake`      | `"now"` processes `notify` (or a compact completion event) in the session immediately. The legacy `"next-heartbeat"` waits for an eligible scheduled automation.                                                             |
| `state`     | JSON state, max 16 KB, saved only after a successful run with confirmed required delivery. The next run receives it as frozen `trigger.state`. A script payload cannot be combined with a condition trigger on the same job. |
| `nextCheck` | A duration such as `"15m"`, valid only for jobs with pacing enabled.                                                                                                                                                         |

After a restart, accepted `wake` follow-ups for recurring jobs resume without rerunning the script if the job, conversation, destination, and requester access still match.

Throws, timeouts, exhausted tool budgets, invalid results, and `nextCheck` without pacing are run errors: they enter history, backoff, and failure alerts without saving state.

## Authoring recurring jobs

Keep the model for judgment and move repeatable work into code:

- Put listing, diffing, dedupe, and checkpoints in a workspace script the payload runs in a single `exec` call.
- Keep detailed instructions in a workspace file and reference it from the message (for example, "Follow `scripts/<job>.md`").
- Name the exact tool ids and argument shapes, and cap `toolsAllow` to what the run needs.
- Use a condition trigger only when a separate read-only check can skip the run. Use a [command](#command-payloads) or [script](#script-payloads) payload for entirely mechanical work.
- Throw from JavaScript or exit non-zero from a command on failure. A script that returns an error field still succeeds and triggers no [failure alert](/automation/cron-jobs/delivery#failure-notifications).
- Use a lighter model for summaries, triage, and status checks, with `--fallbacks` to escalate on failure.

## Execution styles

| Style           | `--session` value   | Runs in                                | Best for                        |
| --------------- | ------------------- | -------------------------------------- | ------------------------------- |
| Main session    | `main`              | Owning agent's main session            | Reminders, system events        |
| Isolated        | `isolated`          | Dedicated `cron:<jobId>`               | Reports, background chores      |
| Current session | `current`           | Child run of the creating conversation | Context-aware recurring work    |
| Custom session  | `session:custom-id` | Persistent named session               | Workflows that build on history |

Agent-turn jobs default to the creating conversation when the request carries session context; otherwise (including most CLI and API callers) they default to `isolated`. System events default to `main`; command and script payloads default to `isolated`.

With `announce`, results go to the delivery destination, or to the creating conversation when there is no external route. See [Automation delivery](/automation/cron-jobs/delivery).

### Codex apps in scheduled automations

Codex-created automations can keep the app IDs and permission ceiling of the authenticated creator thread, narrowed to current app policy. They require the same Codex profile and account. Revoked apps, account or runtime changes, and interactive approvals stop the run with a recovery message. See [Native Codex plugins](/plugins/codex-native-plugins#scheduled-automations).

<AccordionGroup>
  <Accordion title="Main session vs current vs isolated vs custom">
    **Main session** jobs use the owning agent’s session queue and context, and do not extend daily or idle reset freshness. Agent turns support announce delivery, including an owner target; system-event and script jobs cannot use a separate chat announce target. Webhook delivery works for all.

    **Current-session** jobs run as a child of the creating conversation in their own `cron:<jobId>` session. They read a bounded tail of the conversation and use its dashboard, memory, saved workspace, working directory, and required sandbox. Model and credentials follow the scheduled agent. An unlinked or reset job uses the agent's workspace; a removed or archived conversation, or a missing worktree, pauses the job. Resetting the conversation during a run ends the run.

    **Isolated** jobs run a fresh agent turn each time.

    **Custom sessions** (`session:xxx`) keep context across runs and wait for active work in that session. They use the session's saved workspace and worktree; a missing or mismatched worktree stops the run. Requester-scoped jobs can use a saved workspace only for their own conversation; trusted operator jobs can target another. A new `session:custom-id` starts in the agent workspace. Use `delivery: { mode: "none" }` for quiet work.

    To return to the current conversation later (for example, to recheck CI), add a one-shot `at` job with `payload: { kind: "agentTurn", message: "Instructions for your next turn" }` and `sessionTarget: "session:<your session key from Runtime>"`.

    With `session.scope: "global"`, `session:global` targets the agent's global conversation.

  </Accordion>
  <Accordion title="What 'fresh session' means for isolated jobs">
    Each run gets a new transcript and session id. A detached run interrupted by a graceful restart resumes its recorded session once, or ends if that session is unavailable. Preferences carry over (thinking, fast, and verbose settings, labels, sidebar and dashboard presentation, and user-selected model/auth overrides). Conversation context, channel routing, send or queue policy, elevation, origin, and ACP runtime binding do not.

    Detached runs follow the linked conversation's current communication limits; an explicit stricter automation override still applies. Use **Reset** in the session menu's **Advanced** settings to remove a saved override.

    Messages sent to the job's `cron:<jobId>` session reach only its latest run. Put information later runs need in the payload or [scratch](#job-scratch-and-quiet-results).

  </Accordion>
  <Accordion title="Unattended run contract">
    A started run finishes under the configuration it started with; edits apply to the next run.

    Isolated automation and hook turns are unattended: the final reply must be the deliverable, not a plan or a question. An intentionally quiet check returns `NO_REPLY` and can record `{"action":"record_result","outcome":"no_change"}`. Use `no_change`, not `done`, for routine upkeep so it stays out of **Unread** in the Control UI.

    A completed model run does not prove the task succeeded. A blocker report is ordinary output and does not trigger retries, backoff, or failure alerts; runtime failures such as provider errors or timeouts do. See [Failure notifications](/automation/cron-jobs/delivery#failure-notifications).

    In trusted scheduled jobs, the job's instructions can ask for a question or plan, and the agent may remove a job that is no longer needed. External hook turns cannot.

  </Accordion>
  <Accordion title="Subagent and Discord delivery">
    Child completion does not resume an isolated automation turn. To act on child results, spawn with `collect: true` and collect them with `agents_wait` before ending the turn. Fire-and-forget is fine when the child's output is the deliverable.

    Delivery uses the final descendant output and suppresses partial parent updates while descendants run, within the run deadline. With `delivery.mode: "none"`, the child's final reply is recorded but not sent. A child that returns only `NO_REPLY` enters [missing-answer recovery](/tools/subagents/announce#announce), and the automation fails if it still produces nothing. If the child's complete answer is no longer retained, the 4,096-character preview is delivered.

    For text-only Discord announce targets, the final text is sent once. Media and structured payloads are delivered separately.

  </Accordion>
</AccordionGroup>
