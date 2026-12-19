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

What a job runs and where it runs: the four payload kinds, their flags, and the four session execution styles. Part of the [Automations](/automation/cron-jobs) guide.

## Payloads

Every job carries exactly one payload kind, chosen by flag:

| Payload       | Flag                                           | Runs                                                       |
| ------------- | ---------------------------------------------- | ---------------------------------------------------------- |
| System event  | `--system-event <text>`                        | An ordinary turn in the owning agent’s main session        |
| Agent message | `--message <text>`                             | A model-backed agent turn                                  |
| Command       | `--command <shell>` or `--command-argv <json>` | A shell/process on the Gateway host, no model call         |
| Script        | `--script <file\|->`                           | A headless code-mode script using the owning agent's tools |

Doctor converts heartbeat monitors into ordinary editable `agentTurn` jobs; see [Heartbeat migration](/gateway/heartbeat). Use `openclaw automations list --all` to inspect both enabled and disabled jobs.

The Skill Workshop curator job (declaration key `skill-collection-review:<agentId>`, payload kind `skillCollectionReview`) is retired: the Gateway deletes those rows on load, and the key namespace stays reserved. See [Unused-skill cleanup](/tools/skill-workshop#unused-skill-cleanup).

### Agent-turn options

<ParamField path="--message" type="string" required>
  Prompt text for an agent-turn job, including main, isolated, current, and custom sessions.
  Leading and trailing whitespace in nonblank prompts is kept; a whitespace-only message counts as missing.
</ParamField>
<ParamField path="--model" type="string">
  Model override; must resolve to an allowed model or the run fails with a validation error.
</ParamField>
<ParamField path="--fallbacks" type="string">
  Per-job fallback model list, for example `--fallbacks openai/gpt-5.6-sol,openrouter/meta-llama/llama-3.3-70b-instruct:free`. Pass `--fallbacks ""` for a strict run with no fallbacks.
</ParamField>
<ParamField path="--clear-fallbacks" type="boolean">
  On `automations edit`, removes the per-job fallback override so the job follows configured fallback precedence. Cannot combine with `--fallbacks`.
</ParamField>
<ParamField path="--clear-model" type="boolean">
  On `automations edit`, removes the per-job model override so the job follows normal automation model precedence (stored automation-session override, else subagent/agent/default model selection). Cannot combine with `--model`.
</ParamField>
<ParamField path="--thinking" type="string">
  Thinking level override (`off|minimal|low|medium|high|xhigh|adaptive|max|ultra`). Available levels depend on the selected model and agent runtime.
  When the model catalog lists supported levels, the Control UI asks you to choose one before saving a new model and level combination. A job whose level the model no longer offers can still be paused or edited.
</ParamField>
<ParamField path="--clear-thinking" type="boolean">
  On `automations edit`, removes the per-job thinking override. Cannot combine with `--thinking`.
</ParamField>
<ParamField path="--light-context" type="boolean">
  Skip workspace bootstrap file injection.
</ParamField>
<ParamField path="--skip-if-scratch-empty" type="boolean">
  Skip an agent turn when its stored scratch is explicitly empty. Missing scratch still runs. Use `--no-skip-if-scratch-empty` to turn this off.
</ParamField>
<ParamField path="--include-reasoning" type="boolean">
  Include reasoning returned by the agent alongside a meaningful result. Reasoning alone does not turn a quiet check into a notification. Use `--no-include-reasoning` to keep it out of delivery. This is separate from the model's thinking level.
</ParamField>
<ParamField path="--tools" type="string">
  Restrict which tools the job can use, for example `--tools exec,read`. Pass `--tools ""` for an empty allowlist that disables all agent tools, including tools used by a condition trigger.
</ParamField>

#### Tool policy

- A job created without `--tools` (or with `*`) stores `*`: each run uses the owner session's current tool policy, including group, agent, sandbox, and runtime restrictions. `automations edit --clear-tools` restores `*`.
- A `read-only` owner session stays `read-only` for its isolated and current-session jobs: runs omit managed mutation tools and deny exec.
- A detached job inherits its scheduling session's spawn depth, so `agents.defaults.subagents.maxSpawnDepth` also bounds `sessions_spawn` from isolated and current-session runs.
- An agent that requests a finite list is capped to the tools of its creating turn and cannot widen it. If a requested name, group, or pattern matches no captured tool (including Codex app tools the creator runtime cannot carry), creation or the tool-cap edit fails and names that entry. Use a supported tool name and runtime, or remove the entry.
- Agent-created script payloads, condition triggers, and jobs that captured Codex app authority store the creating turn's tools. Scripts reach MCP only through servers their list names.
- Converting an account-bound job to another payload kind and back keeps its account restriction; it does not reauthorize the job as operator-created.
- Management edits cannot restore missing policy metadata. An authenticated operator can explicitly reauthorize such a job, or its creator can recreate it with a fresh tool cap.
- Jobs that predate an explicit tool policy keep their current behavior until their tool policy is edited or the job is recreated.

For Codex Gateway shell access, use the canonical capabilities `exec` and `process` (CLI: `--tools exec,process`). Codex shows them as `gateway_exec` and `gateway_process`. Naming `exec` cannot widen the creator's tool access or turn a Gateway-pinned grant into an unrestricted shell.

When the creator's `exec` is fixed to the Gateway, the job keeps that target. With `tools.exec.host: "auto"`, the saved target decides placement; a conflicting explicit host setting or required sandbox isolation blocks the command instead of moving it. Current tool and approval policies still apply.

Scheduled turns can inspect and remove their own job through a self-scoped `automations` tool. It grants no control over other jobs, and tool-policy denials still apply.

Current global, agent, profile, and provider tool policy is checked when each scheduled invocation starts; configuration changes apply to later invocations. Disabling or removing a job, withdrawing its `message` capability, or revoking its caller or plugin authority stops further reads from that occurrence. Re-enabling the job does not restore revoked access.

Manual runs use the same execution context as timer-fired runs. Starting a job manually does not grant it the caller's extra permissions.

#### Channel reads and Discord writes

With `message` in the tool cap, scheduled turns can read supported channels. Operator jobs use operator read policy; channel-created jobs keep their creator account. For Discord history, Control UI watches use the selected agent’s bot binding, then Discord’s configured default; no personal Discord link is needed. Delivery settings grant no read access.

Scheduled turns can also `edit`, `delete`, `pin`, and `unpin` Discord messages. This needs `message` in the tool policy, an enabled account and action, the bot's Discord permissions, and a Discord plugin with [scheduled write support](/plugins/sdk-channel-plugins#scheduled-channel-administration). Agent-created jobs use their creator account and Discord's delegated target restrictions; operator-created jobs use Discord's operator target policy. Trusted operator jobs can also use `channel-edit`.

Account-bound jobs can use `channel-edit` only after an authenticated Discord turn authorizes their current definition, and Discord's current channel or thread permissions must allow the edit. Executable edits (prompt, model, name, schedule, delivery, tool policy) from the owning conversation and account rebind the job to that editor; an executable edit without a matching Discord requester clears the permission. Description and display-label edits keep it. To authorize a job again, ask the agent in the original Discord conversation to edit the job with a finite `toolsAllow` list that includes `message`, or recreate it there.

#### Operator continuations and linked jobs

An authenticated operator turn can schedule an `agentTurn` back into its own conversation with `sessionTarget: "session:<same session key>"`, or link a new `isolated` or `current` job to that conversation. The job privately keeps the authenticated source, so it can finish authorized work (for example, merging that conversation's PR) without another operator message. It keeps the original scope ceiling; it is not a new permission. The stored tool cap, sandbox, and current tool denials still apply.

- Each occurrence revalidates the original operator scopes, role, device, access grant, and model restrictions when it starts. A revoked source refuses the next occurrence, asks you to recreate the automation from an authenticated turn, and disables the job. It is recorded as a terminal failure, not retried.
- Rotating a shared Gateway token or password refuses jobs created through it. Jobs created through [trusted-proxy authentication](/gateway/trusted-proxy-auth) follow the proxy user's grant: changing `trustedProxies`, `userHeader`, or `requiredHeaders` keeps them; removing the user from `allowUsers`, changing its identity scopes, or leaving trusted-proxy mode refuses them.
- The conversation is linked by key, so message edits, branch switches, and resets keep the link and its workspace, memory, and sandbox requirement. A removed or archived conversation pauses the job.
- No source is captured for guests, scripts, unlinked jobs, jobs created without an authenticated operator turn (such as `cron.add` from the CLI), or another conversation. To bind an older job, see [Binding older jobs](/cli/cron#binding-older-jobs-to-their-conversation).
- Executable edits without that authentication discard the source; display-only edits and disable/enable keep it. Disabling or removing a job cancels its active occurrence. A turn the occurrence started in another session (for example with `sessions_send`) keeps running.

While an `at` continuation in a named conversation waits for a result, it can call `automations` with `action: "next_check"` and `in: "3m"` to rearm the same job without changing its task, target, or permissions. Pausing and resuming after that run restores the pending check at its original time.

An agent-created job cannot use another conversation’s saved workspace or worktree, even with the same owner. OpenClaw rejects that target on create, retarget, execution edit, or enable. Create the automation from the target conversation with `sessionTarget: "session:<that conversation’s session key>"` instead. Existing invalid jobs can still be paused, renamed, or removed.

#### Channel requesters and account-bound jobs

For a job with authenticated channel-requester provenance, each occurrence applies the linked person's current role and identity scopes. If the job records a human owner, the channel identity must still belong to that person. A configured command owner keeps its owner grant. A channel sender with no recorded owner runs in the sandbox that sender would get now: none for a command owner, their linked profile's role, or `gateway.roles.default` when unlinked.

An account-bound job created by a verified local administrator can read through its saved creator account. Editing its `toolsAllow` cap from the same local source reauthorizes it. Description, display-label, and no-op edits keep the source; executable edits need fresh authorization. Remote management alone cannot supply local-source authorization. Blocked jobs show as a `reauthorizationRequired` count in `openclaw automations status` and a `reauthorizationRequired` flag on each job. Re-save the tool cap from the creator's authenticated turn to unblock it, or recreate it from the intended account.

### Inference account continuity

Scheduled runs select models and credentials like an interactive turn of the same agent: the agent's account order and default profile, configured keys, and configured fallback models. Main-session system events use the main session's model.

To pin an agent-turn automation to an account, use `model@profile`, for example `openclaw automations edit <jobId> --model "openai/gpt-4.1@work"`. List accounts with `openclaw gateway call models.authStatus` while the Gateway runs.

- A pinned run uses only that account. If the pinned profile no longer exists, the run stops before inference; pick another account with `--model <provider/model>@<profile>` or remove the pin with `--model <provider/model>`.
- Older user-selected account bindings stay pinned while their profile exists. Older automatic bindings are ignored; a binding to a missing profile logs a warning with the job and profile id. Changing the model or agent removes an older binding.
- If no account on the provider can run the job, the run fails with the provider's sign-in error and the job stays enabled.
- To use Claude CLI's native login, select `anthropic/<model>@anthropic:claude-cli`.
- Tool and delivery accounts are separate from the inference account.

`--model` selects the job's primary model ahead of the session's saved `/model` preference without erasing it. An unresolved or disallowed model fails the run with a validation error. A job with `--model` but no explicit or configured fallback list runs with no fallbacks. A fallback after a provider timeout continues the same turn without duplicating the prompt.

Pick the model for the job's difficulty. Summaries, triage, classification, and status checks run well on a lighter, cheaper model; use `--fallbacks` to escalate on failure.

Model-selection precedence for isolated jobs, highest first:

1. Per-job payload `model` (a disallowed model fails the run)
2. Gmail hook model override (only when the run came from Gmail and that override is allowed)
3. User-selected stored automation-session model override
4. The agent's `subagents.model` (`agents.entries.*.subagents.model`)
5. The global subagent default (`agents.defaults.subagents.model`)
6. The agent's own `model` (`agents.entries.*.model`)
7. Default model selection (`agents.defaults.model`, then the built-in default)

Isolated jobs share the subagent model selector with native subagent spawning, so a configured `subagents.model` wins over the agent's own `model`.

Fallbacks resolve separately from the primary model. When step 4 or 5 selects the model and the job has no per-job `model`, the subagent fallback policy applies:

- A fallback override on the agent's own `subagents.model` (`agents.entries.*.subagents.model.fallbacks`) wins first, even when the primary came from `agents.defaults.subagents.model`. A fallback-only entry such as `agents.entries.main.subagents.model: { "fallbacks": [] }` keeps the global primary but disables inherited fallbacks for that agent.
- Otherwise the fallbacks configured on the selected entry apply: the agent's `subagents.model` entry, else the global `agents.defaults.subagents.model` entry.

Explicit per-job `--fallbacks` always win, and a per-job `model` keeps its own candidate chain. When step 6 or 7 selects the model, the job uses normal fallback resolution instead of the subagent policy.

A user-selected stored session model is an exact selection ([selection source policy](/concepts/model-failover#selection-source-policy)): if it fails, the run reports the failure instead of using configured fallbacks. This also applies to main and custom (`session:<key>`) sessions. Per-job `--fallbacks` still apply.

Fast mode for isolated runs resolves from stored session `fastMode`, then `agents.entries.*.fastModeDefault`, then `agents.defaults.fastModeDefault`, then the model's `params.fastMode`. Auto mode uses `params.fastAutoOnSeconds` (default 60 seconds).

When a runtime reports tokens without a cost, estimates use the agent's local `models.json` prices.

If a run hits a live model switch, the scheduler retries with the switched provider/model, up to 2 switch retries after the initial attempt.

#### Local endpoint preflight

Before an isolated run, OpenClaw opens a TCP connection to configured `api: "ollama"` and `api: "openai-completions"` providers whose `baseUrl` is loopback, private-network, or `.local`. It sends no HTTP request or credentials. Providers with [`localService`](/gateway/local-model-services) and endpoints behind a managed proxy are not probed.

- The check walks the job's fallback chain and marks the run `skipped` only when every candidate is unreachable. `--fallbacks ""` or a user-selected session model limits it to that one model.
- Results are shared for 5 minutes across scheduled runs; **Run Now** checks again immediately. Timeouts are not cached.
- Skipped preflight runs do not add error backoff. They use the [failure-alert policy](/automation/cron-jobs/delivery#failure-notifications) without requiring `failureAlert.includeSkipped`, and recurring jobs recover when the endpoint returns.

### Job scratch and quiet results

Each job can keep private task context in scratch, capped at 256 KiB. Scratch is injected into the run context and omitted from job lists, job definitions, and run history.

<Warning>
Do not put API keys, tokens, or other secrets in scratch. It becomes model prompt
context even though it is omitted from job-list and history responses.
</Warning>

```bash
openclaw automations scratch <job-id> --set "Check only for newly blocked work."
openclaw automations scratch <job-id> --json
```

Writes are revision-checked; `--expected-revision <n>` pins a known revision. During a run, the `automations` tool exposes self-scoped `scratch_get`, `scratch_set`, and `record_result` actions.

- `scratch_get` returns content and its revision. Large content comes in pages: `scratch.content` with a `nextOffset`. When `totalChars` is present, `scratch.content.length` must equal `(nextOffset ?? totalChars) - (offset ?? 0)` (UTF-16 units). If a page is unparseable, truncated, or the wrong length, retry the same offset and revision with a smaller `maxChars`; the returned `nextRead` keeps that size until `nextOffset` is null. An explicit Codex `tool_output_token_limit` is accounted for. If the revision changes, discard the pages and start again. A Code Mode call without `offset` or `maxChars` gets the whole value.
- `scratch_set` replaces the whole content (or clears it with `null`) and requires `expectedRevision`. On a conflict, read again and reconcile. If the prompt says scratch was shortened, read it in full first.
- `record_result` takes one outcome: `no_change`, `progress`, `done`, `blocked`, or `needs_attention`. Every outcome except `no_change` needs a 1–2000 character summary. It sends no notification. A different second result is rejected. Include [checks](/automation/cron-jobs/delivery#owner-conversation-repair) to request or verify repair.

Use a normal final reply for a visible result and `NO_REPLY` for silence. `blocked` and `needs_attention` stay visible in Automations until a later `progress` or `done`. The last meaningful result is saved with the job and included in the next prompt, even when the reply is silent; quiet checks and failures do not overwrite it. A summary outcome replaces the generic `⚠️ <tool> failed` notice for a tool failure the run recovered from; a run that only failed a call and then ended silently is still a failure. Scratch is context, not a scheduler: `tasks:` blocks and `HEARTBEAT.md` are not read.

With `payload.skipIfScratchEmpty: true` (`--skip-if-scratch-empty`), scratch containing only blank text, comments, headings, fence markers, or empty checklist stubs completes the run without a model call. History records `status: "ok"` and `completionStatus: "succeeded"` with the summary `Automation scratch is explicitly empty`. Removing scratch with `--unset` does not suppress runs; disable the job instead.

### Command payloads

Command payloads run a process on the Gateway host without a model turn. They capture stdout/stderr, record the run in history, and use the same `announce`, `webhook`, and `none` delivery modes as agent turns.

OpenClaw refuses to create an enabled command automation when the requester's role requires a sandbox; a disabled draft can still be saved. Each run rechecks a retained requester's access. Use an `agentTurn` automation for work that needs a restricted environment.

<Note>
When an agent-turn automation's exec needs approval, the card goes to connected approval surfaces and the run waits; **Always allow** mints a scoped standing grant for later occurrences. See [Standing grants for automations](/tools/exec-approvals#standing-grants-for-automations).

Command payloads are an operator-admin Gateway surface, not an agent `tools.exec` call. Creating, updating, removing, or manually running jobs requires `operator.admin`. Agent exec policy (`tools.exec.mode`, approval prompts, per-agent tool allowlists) does not apply to command payloads.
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

`--command <shell>` stores the Gateway host's shell: `argv: ["sh", "-lc", <shell>]` on macOS and Linux, or `argv: ["cmd.exe", "/d", "/s", "/c", <shell>]` on Windows (use `cmd.exe` syntax such as `%VAR%`). If the Gateway cannot report its platform, the command fails and asks for `--command-argv`. A Windows job that fails with `spawn sh ENOENT` has an old `sh -lc` argv; run `openclaw cron edit <job-id> --command <shell>` to store the Windows shell. Use `--command-argv '["node","scripts/report.mjs"]'` for exact argv without shell parsing.

| Flag                          | Effect                                             |
| ----------------------------- | -------------------------------------------------- |
| `--command-env KEY=VALUE`     | Environment override (repeatable)                  |
| `--command-input`             | Text written to stdin                              |
| `--timeout-seconds`           | Run timeout; default 10 minutes                    |
| `--no-output-timeout-seconds` | Fail when the process prints nothing for this long |
| `--output-max-bytes`          | Captured output cap                                |

On `automations edit`, `--command-env` replaces all stored overrides; repeat every variable to keep. The CLI warns on stderr with the dropped key names, never their values.

Delivered text: non-empty stdout wins; otherwise non-empty stderr; if both are present, a small `stdout:` / `stderr:` block. Exit code `0` records `ok`; non-zero exit, signal, timeout, or no-output timeout records `error` and can trigger failure alerts. Output of only `NO_REPLY` posts nothing. A command stopped by the run deadline keeps its captured output and timeout reason in history, and no delivery starts.

On Linux, the command runs in its own process group, and children left in that group are stopped after it exits successfully (a service started with `setsid` keeps running). If the Gateway crashes mid-command, the next Gateway records the run as interrupted without replaying it. Scheduled backups on Linux require the full Gateway install, which can confirm every descendant has stopped; otherwise the backup fails before starting. See [Install the full OpenClaw Gateway on Linux](/platforms/linux#cli-and-ssh-alternative).

### Script payloads

Script payloads run headlessly in the code-mode executor used by trigger scripts, without a conversational agent turn. They are on by default; `cron.triggers.enabled: false` disables script payloads together with condition-trigger scripts and stream schedules. Script jobs support only `main` and `isolated` session targets.

Scripts and condition checks created through an authenticated Gateway connection (including the CLI) keep their requester and need `operator.write` to use arbitrary tools. A script limited to `sessions_list`, `sessions_history`, and `sessions_search` can use `operator.sessions.read`; a script with no tools needs no extra scope. Each start uses the requester's current access, and timing or display edits do not authorize new tools. If a job is refused, have an administrator grant write access or narrow the job's tools. OpenClaw also refuses a script or condition whose requester's role or parent chat requires a restricted environment; use an `agentTurn` automation there.

Scripts get only self-scoped `automations` actions (status, list, get, remove, runs, and next_check), with no add, update, run, or wake. To resume a conversation later, schedule an `agentTurn` instead.

```bash
openclaw automations create "0 * * * *" \
  --name "Hourly queue check" \
  --script ./automation/check-queue.js \
  --script-timeout-seconds 300 \
  --script-tool-budget 50 \
  --session isolated \
  --announce
```

`--script <file|->` reads JavaScript from a file or stdin; quote paths with leading or trailing spaces. `--script-timeout-seconds` defaults to 300 (max 900); `--script-tool-budget` defaults to 50 calls (max 200). These are separate from trigger-gate budgets.

Scripts call configured MCP tools as `MCP.<server>.<tool>({ ...input })`. MCP is opt-in per server: name the server in `toolsAllow` (`--tools`) with an exact tool such as `wispr-flow__search_meetings` or a server glob such as `wispr-flow__*`. A bare `*`, missing `toolsAllow`, unprefixed glob, or a script that never mentions `MCP` starts no server. Connection time counts against the timeout and each call against the tool budget. A server that fails to start is absent; if the script then fails, the error ends with `MCP server "<name>" is unavailable: <reason>`. See [Event triggers](/automation/cron-jobs/schedules#event-triggers-condition-watchers).

The script may return an object with these optional fields:

- `notify`: Text delivered through the job's `announce`, `webhook`, or `none` delivery mode. If omitted, nothing is delivered. For a `main` job, the text is posted as a chat notice.
- `checks`: [Request repair or verify recovery](/automation/cron-jobs/delivery#owner-conversation-repair) independently of `notify`.
- `result`: A dashboard outcome shaped like `record_result`, for example `{ outcome: "needs_attention", summary: "Disk usage is 96%." }`. It sends nothing on its own.
- `wake`: `"now"` processes `notify` (or a compact completion event) in the session immediately. The legacy `"next-heartbeat"` waits for an eligible scheduled automation, then starts a follow-up under the script's requester.
- `state`: JSON state, capped at 16 KB, saved only after a successful run with confirmed required delivery. The next run receives it as frozen `trigger.state`. A script payload cannot be combined with a condition trigger on the same job.
- `nextCheck`: A duration such as `"15m"`, valid only for jobs with pacing enabled.

Throws, timeouts, exhausted tool budgets, invalid results, and `nextCheck` without pacing are normal run errors: they enter history, backoff, and failure alerts without saving state. If setup fails after a plugin reload, OpenClaw refreshes tools once within the deadline; run history explains when that recovery failed. A stopped Docker sandbox container is restarted before the script starts. Editing a running job's script or state protects the edit from the old run's returned state.

## Authoring recurring jobs

If the agent should run on schedule, omit `trigger` even when some runs should stay quiet. Use a condition trigger only when a separate read-only check can skip the run. For entirely mechanical work, use a [script payload](#script-payloads).

A recurring job repeats the same instructions every fire, so keep the model for judgment and move repeatable parts into code:

- Put listing, diffing, dedupe, and checkpoints in a workspace script the payload runs in a single `exec` call.
- Keep detailed instructions in a workspace file next to the script and reference it from the message (for example, "Follow `scripts/<job>.md`"), so most fixes need no job update.
- Name the exact tool ids and argument shapes in the message.
- Cap `toolsAllow` to the tools the run needs.
- When a script can decide there is nothing to do, use a condition trigger, a [command payload](#command-payloads), or a [script payload](#script-payloads) so quiet fires skip the model. Triggers and script payloads are unavailable when `cron.triggers.enabled` is `false`.
- Make failures fail: throw from trigger or script JavaScript, or exit non-zero from a command. A script that returns an error field still succeeds. The [failure alert](/automation/cron-jobs/delivery#failure-notifications) handles consecutive failures.

## Execution styles

### Codex apps in scheduled automations

Codex-created automations can keep the app IDs and permission ceiling of the authenticated creator thread. At run time, OpenClaw requires the same Codex profile and account and narrows the stored cap to current app policy. Revoked apps, account or runtime changes, and interactive approval requirements stop the run with a recovery message; they never fall back to other credentials. See [Native Codex plugins](/plugins/codex-native-plugins#scheduled-automations).

| Style           | `--session` value   | Runs in                                | Best for                        |
| --------------- | ------------------- | -------------------------------------- | ------------------------------- |
| Main session    | `main`              | Owning agent's main session            | Reminders, system events        |
| Isolated        | `isolated`          | Dedicated `cron:<jobId>`               | Reports, background chores      |
| Current session | `current`           | Child run of the creating conversation | Context-aware recurring work    |
| Custom session  | `session:custom-id` | Persistent named session               | Workflows that build on history |

Agent-turn jobs default to the creating conversation when the request carries session context; callers without a session key (including most CLI and API callers) default to `isolated`. System events default to `main`; command and script payloads default to `isolated`.

With `announce`, results go to the delivery destination, or to the creating conversation when there is no external route. An isolated run does not read that conversation's history. See [Automation delivery](/automation/cron-jobs/delivery).

<AccordionGroup>
  <Accordion title="Main session vs current vs isolated vs custom">
    **Main session** jobs run through the owning agent’s session queue with that session's context. The job stays running until the turn settles. Automation turns do not extend daily or idle reset freshness. Main-session events are self-contained: put required instructions in the payload or scratch. Main-session agent turns support announce delivery, including an owner target; main-session system-event and script jobs cannot use a separate chat announce target. Webhook delivery works for all main-session jobs.

    **Current-session** jobs run as a child of the creating conversation, each in its own `cron:<jobId>` run session. They read a bounded tail of the conversation and use its dashboard, memory, saved workspace (at the root), working directory, and required sandbox while it is current. Model and credentials follow the scheduled agent's interactive rules, with an optional `--model <provider/model>@<profile>` pin. An unlinked or reset job uses the agent's workspace; a removed or archived conversation, or a missing worktree, pauses the job. Resetting the conversation during a run ends the run. A checkout path in the prompt grants no access, so confirm the job can reach the required checkout and tools before using it for repository work.

    **Isolated** jobs run a fresh agent turn each time.

    **Custom sessions** (`session:xxx`) keep context across runs, for example a daily standup that builds on earlier summaries. Turns wait in the session's queue for active work. They use the session's saved workspace and worktree; a missing or mismatched worktree stops the run. Requester-scoped jobs can use a saved workspace only for their own conversation; trusted operator jobs can target another. A new `session:custom-id` starts in the agent workspace. Use `delivery: { mode: "none" }` for quiet named-session work.

    To return to the current conversation later (for example, to recheck CI), add a one-shot `at` job with `payload: { kind: "agentTurn", message: "Instructions for your next turn" }` and `sessionTarget: "session:<your session key from Runtime>"`.

    With `session.scope: "global"`, `session:global` targets the agent's global conversation, like its main-session alias.

  </Accordion>
  <Accordion title="What 'fresh session' means for isolated jobs">
    Each run gets a new transcript and session id, except that a detached run interrupted by a graceful restart resumes its recorded session once; if that session is unavailable, the run ends rather than starting over. OpenClaw carries safe preferences (thinking/fast/verbose settings, labels, display names, sidebar placement, categories, icons and colors, dashboard presentation, user-selected model/auth overrides) but not conversation context: channel/group routing, reply send or queue policy, elevation, origin, or ACP runtime binding. Use `current` or `session:<id>` to build on a conversation.

    Detached runs check the linked conversation's current communication limits whenever a peer message is sent or received, including cross-agent and resumed runs. These limits are not copied to the automation. Changes apply to the next message; an explicit stricter automation override still applies. Use **Reset** in the session menu's **Advanced** settings to remove a saved override.

    Messages sent to the job's `cron:<jobId>` session, for example with `sessions_send`, reach only its latest run; later runs start without them. Put information later runs need in the payload or [scratch](#job-scratch-and-quiet-results).

  </Accordion>
  <Accordion title="Unattended run contract">
    A started run finishes under the configuration it started with; edits apply to the next run.

    Isolated automation and hook turns are unattended: the final reply must be the deliverable, not a plan or a question. A job that asks for a report every run returns it even if nothing changed. An intentionally quiet check returns `NO_REPLY` and can record `{"action":"record_result","outcome":"no_change"}`. Routine upkeep with nothing to read is `no_change`, not `done`, so it stays out of **Unread** in the Control UI. For machine-checkable conditions, use a condition trigger or script instead of a model turn.

    A completed model run does not prove the task succeeded. A blocker report is ordinary output: it follows the delivery policy and does not trigger retries, backoff, or failure alerts. Runtime failures such as provider errors or timeouts fail the run. See [Failure notifications](/automation/cron-jobs/delivery#failure-notifications).

    For trusted scheduled jobs, the job's instructions win when they ask for a question or plan, and the agent may remove a job that is no longer needed. External hook turns get only the common unattended contract.

  </Accordion>
  <Accordion title="Subagent and Discord delivery">
    Child completion does not resume an isolated automation turn. To act on child results, spawn with `collect: true` and collect them with `agents_wait` before ending the turn. Fire-and-forget is fine when the child's output is the deliverable.

    Delivery prefers the final descendant output over stale parent text and suppresses partial parent updates while descendants are still running, within the run deadline. With `delivery.mode: "none"`, a run that only handed work to a child records the child's final reply without sending it. Subagents must return a result or a concrete blocker; a child that returns only `NO_REPLY` enters [missing-answer recovery](/tools/subagents/announce#announce), and the automation fails if it still produces nothing. Spawn-only handoffs use the child's complete final answer while it is retained, otherwise the 4,096-character preview.

    For text-only Discord announce targets, the final text is sent once. Media and structured payloads are delivered separately.

  </Accordion>
</AccordionGroup>
