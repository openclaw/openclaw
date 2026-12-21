---
summary: "Terminal UI (TUI): connect to the Gateway or run locally in embedded mode"
read_when:
  - You want a beginner-friendly walkthrough of the TUI
  - You need the complete list of TUI features, commands, and shortcuts
title: "TUI"
---

## Quick start

### Gateway mode

1. Start the Gateway.

```bash
openclaw gateway
```

2. Open the TUI.

```bash
openclaw tui
```

3. Type a message and press Enter.

Remote Gateway:

```bash
openclaw tui --url ws://<host>:<port> --token <gateway-token>
```

Use `--password` if your Gateway uses password auth.

### Local mode

Run the TUI without a Gateway:

```bash
openclaw chat
# or
openclaw tui --local
```

- `openclaw chat` and `openclaw terminal` are aliases for `openclaw tui --local`.
- `--local` cannot be combined with `--url`, `--token`, or `--password`.
- Local mode uses the embedded agent runtime directly. Most local tools work, but Gateway-only features are unavailable.
- Bare `openclaw` (no subcommand) picks a target automatically. An unconfigured install runs inference onboarding. Invalid config opens classic doctor guidance. A reachable configured Gateway opens this TUI shell in gateway mode. Otherwise, a configured local model opens it in local mode.

## What you see

- Header: connection URL, current agent, current session.
- Chat log: user messages, assistant replies, system notices, tool cards.
- On terminals with hyperlink support, Markdown links open their authored destination, including wrapped links and URL-shaped labels.
- On terminals with image support, image attachments appear as inline previews in messages and tool output.
- Status line: connection/run state (connecting, running, streaming, idle, error).
- Footer: agent + session + model + goal state + think/fast/verbose/trace/reasoning + token counts + deliver.
- Input: text editor with autocomplete.

## Mental model: agents + sessions

- Agents are unique slugs (e.g. `main`, `research`). The Gateway exposes the list.
- Sessions belong to the current agent.
- Session keys are stored as `agent:<agentId>:<sessionKey>`.
  - If you type `/session main`, the TUI expands it to `agent:<currentAgent>:main`.
  - If you type `/session agent:other:main`, you switch to that agent session explicitly.
- Session scope:
  - `per-sender` (default): each agent has many sessions.
  - `global`: the default and `main` selections use the `global` session (the picker may be empty).
- The current agent + session are always visible in the footer.
- If the session has a [goal](/tools/goal), the footer shows its compact state:
  `Pursuing goal`, `Goal paused (/goal resume)`, `Goal blocked (/goal resume)`, or `Goal achieved`.
- When started without `--session`, gateway-mode TUI resumes the last selected session. The gateway, agent, and session scope must match, and that session must still exist. Passing `--session`, `/session`, `/new`, or `/reset` remains explicit.
- If the remembered chat cannot be checked, the TUI temporarily shows Home without forgetting that chat. A healthy reconnect tries the same chat again, even if another terminal has since selected a different chat. Choosing a session explicitly in this TUI, including Home, cancels that retry. An initial `--message` waits for the remembered chat and is sent once after a healthy reconnect restores it. If that reconnect finds the remembered chat no longer exists, the TUI stays on Home and reports that the initial message was not sent. An explicit session selection still takes precedence.
- Session details and remembered-session restoration keep the selected agent and exact conversation, even when another agent has the same session name. After reconnecting, metadata from the previous connection is discarded.
- Bare `global` selects the agent's Home: `agent:<id>:main` in per-sender scope, or `global` in global scope. An explicit `agent:<id>:global` selects that stored conversation when it exists. If an exact history read confirms it is absent, the legacy alias selects the same agent's Home. History errors never select a fallback conversation.
- Unsent drafts stay with their chat while the TUI is open. Switch back to continue a draft. Text typed after a picker selection goes to the selected chat; text typed while `/new` opens a chat stays in the new chat’s editor.
- Submitting a message while the current session is busy follows the session's effective queue mode (`/queue`, `messages.queue`, or the `/settings` **Busy Enter** override: `auto`, `steer`, or `queue`). In `steer` mode, pressing `Enter` while a run is actively streaming sends immediately with `queueMode: "steer"`. In `queue` / `followup` mode (or while a prior send is still awaiting ack, or for forwarded slash commands like `/compact` and `!` shell commands), entries queue in order in a compact strip above the editor and drain as each turn finishes. Press `Up` on the first line of the editor to pull queued entries back into the editor to edit or clear, press `Ctrl+Enter` (or `Ctrl+X Ctrl+S`) to interrupt and send queued messages right away, press `Esc` to abort the current turn while keeping queued entries, or run `/stop` to abort and clear queued entries. Queued entries stay scoped to their session.
- Messages submitted while a new session selection is loading stay in the editor. Press Enter again after it is ready. If history fails to load, retry `/session <key>` or select another session; session-dependent commands also remain unavailable until the selection is ready.

## Sending + delivery

- Messages always go to the Gateway (or embedded runtime in local mode). Delivering the assistant's reply back out to a chat provider is a separate, off-by-default step.
- The TUI is an internal source surface like WebChat, not a generic outbound channel. Harnesses that require `tools.message` for visible replies can satisfy the active TUI turn with a targetless `message.send`. Explicit provider delivery still uses normal configured channels and never falls back to `lastChannel`.
- Delivery is fixed for the whole TUI session when it starts. Start with `openclaw tui --deliver` to turn it on. There is no `/deliver` slash command or Settings toggle to flip it mid-session. Restart the TUI to change it.
- Delivered turns return to idle when their persisted completion arrives, even without a chat reply event. Escape clears stale local busy state after confirming that the session is idle; a run that is still finishing keeps its completion tracking.

## Pickers + overlays

- Model picker: list the selected agent's published models and set the session override. Unavailable choices stay visible with their reason. Selecting one shows guidance without changing the session. Choices with unknown availability remain selectable. Gateways predating published catalogs retain their existing selection behavior.
- Agent picker: choose a different agent.
- Session picker: shows up to 50 sessions for the current agent updated in the last 7 days. Use `/session <key>` to jump to an older known session.
- Settings (`/settings`): toggle tool output expansion, thinking visibility, and Busy Enter (`auto`, `steer`, or `queue`). Showing or hiding thinking keeps a visible `/btw` answer on screen. This panel does not control delivery.

Esc or Ctrl+C closes a picker. You can dismiss the agent or session picker while its list loads without stopping a running reply. In the session picker, the first press clears a nonempty filter. Press again to close it.

Picker searches and [`openclaw resume`](/cli/resume) match canonically equivalent
Unicode text, so composed and decomposed names can find the same entries.
Session keys and selected model or agent values retain their original spelling.

The model picker opens immediately, showing a checking state if no models are known yet.
In Gateway mode, it reuses the selected agent's last known list while refreshing in the
background. Catalog changes update an open picker without clearing its search or
moving its highlighted choice when that model is still present.
It lists the current model and each provider's
[recommended models](/concepts/recommended-models) first. Choose **All models (N)**
to show the rest; typing a search always matches every model.

## Questions

When the agent calls [`ask_user`](/tools/ask-user), the TUI opens a question
prompt for the active session. This works in Gateway mode and local mode
(`openclaw chat` or `openclaw tui --local`). Prompts with up to three questions
show one at a time, with a stepper and the time remaining.

Use arrow keys or number keys to choose an option, then Enter to continue.
For multi-select questions, toggle the choices you want and accept them.
**Other…** always lets you type your own answer, and **Skip** declines the entire prompt.
After the final question, the TUI submits the answers and shows a compact
system notice.

Press Esc to collapse the prompt and return to the composer. The question
stays pending with a slim status indicator. `/question` reopens it. A normal
reply still answers eligible pending questions from an active run. Expired
questions and questions answered elsewhere close automatically. Reconnecting
or switching sessions restores pending questions for the selected session.
In local mode, pending questions last only for the current TUI process.

Gateway-connected [`secrets`](/tools/secrets) requests use a masked input that
renders bullets and keeps the value out of chat and input history. The prompt
shows the entry name, reason, and proposed allowed hosts. Hosts are read-only
here: submitting accepts the list as shown. Use the Control UI to edit it.
Local mode cannot fulfill store-bound requests. Use `openclaw secrets store`
or the Control UI with a running Gateway. Enter credentials only in a masked
prompt, never in the composer.

## Keyboard shortcuts

- Enter: send message
- Shift+Enter or Ctrl+J: insert a newline without sending
- Esc: collapse an open question prompt, or abort the active run from the composer. When connected to a Gateway, Esc also stops the subagents that run started; if subagents from earlier turns are still running, the chat log says how many, and `/stop` stops them
- Ctrl+C: clear input and show an exit hint in the chat log (press twice to exit); the active run status stays visible
- Ctrl+D: exit
- Ctrl+L: model picker
- Ctrl+G: agent picker
- Ctrl+P: session picker
- Ctrl+O: toggle tool output expansion
- Ctrl+T: show or hide thinking without dismissing a visible `/btw` answer

## Slash commands

Multiline input follows the normal chat path instead of the TUI's local command
dispatcher. Pasting `/exit` with a trailing newline keeps the TUI open. Shared
chat commands such as `/stop` and `/btw` retain their normal meaning.

Core:

- `/help`
- `/status` (Gateway-forwarded, shows session/model summary)
- `/gateway-status` (alias `/gwstatus`) shows Gateway version, channel configuration summaries, and stored session inventory, including archived sessions.
- `/agent <id>` (or `/agents`)
- `/session <key>` (or `/sessions`)
- `/model <provider/model|default>` (or `/models`). `default` clears the session override.
- `/question` (reopen the active session's pending question)

Gateway-connected model updates honor the optional
[`agents.defaults.modelSelectionScope`](/gateway/config-agents/models#agentsdefaultsmodelselectionscope)
setting. When it is unset, they retain their existing configured-default behavior
for admins. The embedded local TUI stays session-only regardless of this setting.

Session controls:

- `/think <off|minimal|low|medium|high|default>` (higher tiers may add levels like `xhigh`/`max` depending on the model). `default` clears the session override.
- `/fast <status|auto|on|off|default>` (`default` clears the session override)
- `/verbose <on|full|off>`
- `/trace <on|off>`
- `/reasoning <on|off|stream>`
- `/usage <off|tokens|full|cost|reset>` (`cost` shows session, today, and 30-day costs). `reset`/`inherit`/`clear`/`default` clears the session override.
- `/goal <objective> | /goal [status] | /goal start <objective> | /goal edit <objective> | /goal pause|resume|complete|block|clear`
- `/btw <side question>` (alias: `/side`) asks without changing future session context. If the Gateway is disconnected or a session change is still in progress, a blocked question stays in the editor. Press Return once the Gateway reconnects or the session change finishes to send it. An answer already on screen stays visible when the TUI reconnects to the same session. Reopening the TUI does not restore it.
  Multiline questions follow the same ephemeral path in local mode; neither the
  question nor its answer is added to the main session transcript.
- `/elevated <on|off|ask|full>` (alias: `/elev`)
- `/activation <mention|always>`
- `/queue <steer|followup|collect|interrupt> [debounce:<duration>] [cap:<n>] [drop:<summarize|old|new>]`
- `/queue default` (or `/queue reset`) clears the session override
- `/followup <message>` starts a separate turn without changing the queue mode. If you submit it during `/reset`, the message stays in the editor. Press Return after the reset to send it.

Session lifecycle:

- `/new` (spawn a fresh, isolated session under a new key). It does not affect other TUI clients on the old session.
- `/reset` (reset the current session key in place). `/reset soft [message]` is forwarded to the Gateway, which keeps the transcript and reruns startup; it is not available in local mode.
- `/abort` (abort the active run)
- `/stop` (stop all work in the session: the active or queued run, background subagents from earlier turns and `/btw` side answers. A participant who is not the session's creator or an admin stops only the current turn, and the chat log says so. In local mode `/stop` stops the current turn, like Esc)
- `/settings`
- `/exit` (or `/quit`)

During Gateway startup, messages and `/new` wait up to five minutes. Stop cancels
requests that are still waiting for startup admission. Once a request is sent, the
TUI keeps its response and original deadline; repeated input cannot submit a
second copy while that response is pending. Stop still asks the Gateway to abort
active runs.

When the current session is reset, the TUI reports it after refreshing the transcript. This includes resets started by another client.

Local mode only:

- `/auth [provider]` opens the provider auth/login flow inside the TUI.
  After sign-in, the TUI resumes and uses the saved credentials for subsequent
  messages without changing the selected model. Canceling sign-in returns to the TUI.

Local mode implements the same queue modes inside the embedded runtime. A
mid-run prompt follows the session's `/queue` policy: `steer` injects when the
runtime can accept it, `followup` waits for a separate turn, `collect` combines
pending prompts, and `interrupt` stops the current run before starting the new
one. Explicit `/steer <message>` is Gateway-only. Use `/queue steer` plus a
normal message in local mode.

OpenClaw:

- `/openclaw [request]` returns from the normal agent TUI to the [OpenClaw](#openclaw-setup-and-repair-helper) setup/repair chat, optionally forwarding one request.

Other Gateway slash commands (for example, `/context`) are forwarded to the Gateway and shown as system output. See [Slash commands](/tools/slash-commands).

## Local Chrome setup

Use `/browser-setup` (or `/browser-setup inspect`) to inspect Chrome extension
setup on the **TUI process host**, not the connected Gateway.
`/browser-setup install` explicitly prepares automatic local setup;
`/browser-setup verify` checks the local authenticated extension relay.
No pairing code is requested for supported local native bootstrap. Chrome still
requires its own extension installation and permission approval, and existing
pairings and automatic-setup opt-outs are preserved.

These commands are local CLI operations, not messages to the agent.
Do not paste credentials into them. `/stop`, `/abort`, Escape, or exiting the TUI
cancels a pending setup command. After interruption, inspect again to reconcile
any preparation that already completed. When the TUI runs through SSH, setup runs
on the SSH host; the physical terminal viewer is not assumed to host Chrome.

## Local shell commands

- Prefix a line with `!` to run a local shell command on the TUI host.
- The TUI prompts once per session to allow local execution. Declining keeps `!` disabled for the session.
- Commands run in a fresh, non-interactive shell in the TUI working directory (no persistent `cd`/env).
- Local shell commands receive `OPENCLAW_SHELL=tui-local` in their environment.
- A lone `!` is sent as a normal message. Leading spaces do not trigger local exec.

## OpenClaw setup and repair helper

OpenClaw is the ring-zero setup/repair assistant. It is exposed as `openclaw setup` after the configured default model passes a live inference check. If inference is unavailable, an interactive invocation returns to inference onboarding and automation fails with repair guidance. It runs inside the same local TUI shell as `openclaw tui --local`, backed by an AI agent restricted to OpenClaw's typed, approval-gated operations:

```bash
openclaw setup                       # start interactively
openclaw setup -m "status"           # run one request and exit
openclaw setup -m "set default model openai/gpt-5.2" --yes   # apply a config write
```

- Persistent config writes need approval: either approve interactively or pass `--yes`.
- `--json` prints the startup overview as JSON instead of starting the chat.
- From inside OpenClaw, an `open-tui` request exits OpenClaw and opens the regular agent TUI. One example is asking to talk to a normal agent. Use `/openclaw` there to come back.

Use local mode when the current config already passes validation and you want the embedded agent to work on it. That agent inspects the config on the same machine, compares it against the docs, and helps repair drift. Local mode does not depend on a running Gateway.

If `openclaw config validate` is already failing, start with `openclaw configure` or `openclaw doctor --fix` first. `openclaw chat` still needs a loadable config to start.

Typical loop:

1. Start local mode:

```bash
openclaw chat
```

2. Ask the agent what you want checked, for example:

```text
Compare my gateway auth config with the docs and suggest the smallest fix.
```

3. Use local shell commands for exact evidence and validation:

```text
!openclaw config file
!openclaw docs gateway auth token secretref
!openclaw config validate
!openclaw doctor
```

4. Apply narrow changes with `openclaw config set` or `openclaw configure`, then rerun `!openclaw config validate`.
5. If Doctor recommends an automatic migration or repair, review it and run `!openclaw doctor --fix`.

Tips:

- Prefer `openclaw config set` or `openclaw configure` over hand-editing `openclaw.json`.
- `openclaw docs "<query>"` searches the live docs index from the same machine.
- `openclaw config validate --json` is useful when you want structured schema and SecretRef/resolvability errors.

## Tool output

- Tool calls show as cards with args + results.
- Ctrl+O toggles between collapsed/expanded views.
- While tools run, partial updates stream into the same card.

## Image previews

The TUI displays static previews of received and generated image attachments in
compatible terminals, including Ghostty, iTerm2, and Kitty. Previews also appear
when reopening a conversation or reconnecting. Tool image results appear in
their tool cards; restored tool output follows the session's verbose setting.

Gateway mode retrieves managed attachments from the connected Gateway using the
same media access rules as the Control UI. Local mode reads managed attachments
through the local media store. Image links in ordinary Markdown do not trigger
downloads.

Gateway image previews work even when Control UI hosting is disabled.

Previews preserve aspect ratio and fit within 60 columns and 20 rows. The TUI
keeps up to four previews per message and the 24 most recent previews in the
visible transcript. PNG, JPEG, GIF, and WebP inputs are displayed as static PNG
thumbnails; GIF animation is not supported. Large or unavailable images show a
preview notice. Use the Control UI to inspect the original image or resolve a
media access failure.

Terminals without a supported graphics protocol keep text output. Images are
disabled by default inside tmux and GNU Screen. Sixel is not supported.

## Terminal colors

- The TUI keeps assistant body text in your terminal's default foreground so dark and light terminals both stay readable.
- If your terminal uses a light background and auto-detection is wrong, set `OPENCLAW_THEME=light` before starting `openclaw tui`.
- To force the original dark palette instead, set `OPENCLAW_THEME=dark`.

## History + streaming

- On connect, the TUI loads the latest history (default 200 messages).
- Reconnect and event-gap recovery reconcile active runs with history. They retain concurrent and newly observed runs. They do not revive runs that exact history has excluded.
- Streaming responses update in place until finalized.
- Long words, email addresses, and identifiers wrap to the terminal width without inserting spaces into message text.
- Failed assistant attachments show an actionable warning alongside any reply text. Attachment summaries use generic media kinds without exposing filenames or source URLs.
- Messages sent to the same session from another client appear automatically.
- The TUI also listens to agent tool events for richer tool cards.

## Connection details

- The TUI connects with client id `openclaw-tui` under the coarse `ui` client mode. Control UI and WebChat use that same mode for Gateway policy.
- Reconnects show a system message. Event gaps are surfaced in the log.

## Options

- `--local`: Run against the local embedded agent runtime
- `--url <url>`: Gateway WebSocket URL (defaults to `gateway.remote.url` from config, or `ws://127.0.0.1:<port>` on loopback)
- `--token <token>`: Gateway token (if required)
- `--password <password>`: Gateway password (if required)
- `--tls-fingerprint <sha256>`: Expected TLS certificate fingerprint for a pinned `wss://` Gateway
- `--session <key>`: Session key (default: `main`, or `global` when scope is global)
- `--deliver`: Deliver assistant replies to the provider (default off)
- `--thinking <level>`: Override thinking level for sends
- `--message <text>`: Send an initial message after connecting. If the selected history is unavailable, the TUI reports that the initial message was not sent; it does not replay it automatically after session recovery.
- `--timeout-ms <ms>`: Agent timeout in ms (defaults to `agents.defaults.timeoutSeconds`)
- `--history-limit <n>`: History entries to load (default `200`)

<Warning>
When you set `--url`, the TUI does not fall back to config or environment credentials. Pass `--token` or `--password` explicitly, plus `--tls-fingerprint` when the target uses a pinned certificate. Missing explicit credentials is an error. In local mode, do not pass `--url`, `--token`, `--password`, or `--tls-fingerprint`.
</Warning>

## Troubleshooting

No output after sending a message:

- Run `/status` in the TUI to check the Gateway is connected and idle/busy.
- Check the Gateway logs: `openclaw logs --follow`.
- Check the agent can run: `openclaw status` and `openclaw models status`.
- If you expect messages in a chat channel, check the TUI was started with `--deliver`. Delivery cannot be turned on later without restarting.

## Connection troubleshooting

- `disconnected`: check that the Gateway is running and your `--url/--token/--password` are correct.
- No agents in picker: check `openclaw agents list` and your routing config.
- Empty session picker: you might be in global scope or have no sessions yet.

## Related

- [Control UI](/web/control-ui) — web-based control interface
- [Config](/cli/config) — inspect, validate, and edit `openclaw.json`
- [Doctor](/cli/doctor) — guided repair and migration checks
- [CLI Reference](/cli) — full CLI command reference
- [`openclaw resume`](/cli/resume) — attach the TUI to a recent Gateway session
- [`openclaw tui`](/cli/tui) — command reference and flags for the terminal UI
