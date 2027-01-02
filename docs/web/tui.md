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
- Most local tools work. Gateway-only features do not.
- `openclaw` without a subcommand opens the TUI when OpenClaw is set up: in Gateway mode if the Gateway is reachable, otherwise in local mode. Without a working setup, it starts onboarding or shows Doctor guidance.

## What you see

- Header: connection URL, current agent, current session.
- Chat log: messages, replies, system notices, and tool cards.
- Status line: connecting, running, working, idle, or error.
- Footer: agent, session, model, [goal](/tools/goal) state, thinking and output settings, token counts, and delivery.
- Input: text editor with autocomplete. Type an emoji shortcode such as `:heart:`, or `:hea` for suggestions (`Tab` or `Enter` inserts, `Esc` dismisses).

Type `$` to find a skill by name or description, or `@` to find an agent by name or ID alongside file suggestions. Use the arrow keys and Tab or Enter to insert the reference. Esc closes the menu. For a file, you can also type `@./` or a quoted path.

The editor, queue, and your messages highlight known `$skills`, `@agents`, and leading `/commands`. Formatting stays in the terminal. An `@agent` reference doesn't switch sessions or forward your message. Use `/agent` to change the active agent.

## Agents and sessions

Each session belongs to an agent. `/session main` opens the current agent's `main` session. `/session agent:other:main` switches to another agent's session.

- With `per-sender` scope (default), each agent has many sessions. With `global` scope, there is one `global` session, and the picker may be empty.
- Without `--session`, the TUI resumes your last session. If that session is no longer available or its saved reference is damaged, it opens Home. An initial `--message` is then not sent: the TUI puts it in the input box and tells you why.
- Unsent drafts stay with their chat while the TUI is open.
- If history fails to load, run `/session <key>` again or choose another session.

## Sending and delivery

The TUI shows replies in your terminal. It does not also send them to a chat channel. To deliver replies, start it with `openclaw tui --deliver`. You cannot change this during a session.

## Sending while the agent works

What Enter does during a run depends on **Busy Enter** in `/settings`:

| Busy Enter       | Enter during a run                                                                                                                               |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `auto` (default) | Follows the session's [`/queue`](/concepts/queue) mode. In `followup` mode the message waits above the input; other modes send it straight away. |
| `steer`          | Sends the message into the current run.                                                                                                          |
| `queue`          | Holds the message above the input until the run ends.                                                                                            |

Commands that start work, such as `/compact` or a skill, and `!` shell lines always wait for the run to end. Commands such as `/status`, `/approve`, `/steer`, `/btw`, and `/stop` run at once. While something is queued, new messages wait behind it in every mode.

If the agent is waiting for an answer to a [question](#questions), a message you send goes straight to it, even when other items are queued. If the TUI replies that the agent is busy, your text stays in the input; use `/question` to answer instead.

Queued items run one at a time, in order, in the session you typed them in:

- Press Up on the first line to edit queued messages. Commands and shell lines come back one at a time, into an empty input.
- Press Ctrl+Enter, or Ctrl+X then Ctrl+S, to stop the current run and send the next item now. Text in the input is added to the end of the queue first.
- Esc stops the current run, and the next queued item starts. `/stop` also clears the queue.
- If a send fails or the session is reset, the queue pauses. Press Enter on a new message or send now to continue.

The queue exists only while the TUI is open. If you exit with items waiting, the TUI prints them so you can copy them.

## Pickers and overlays

- **Model picker:** shows the current model and [recommended models](/concepts/recommended-models) first. Choose **All models (N)** for the rest, or type to search them all. Unavailable models show a reason.
- **Agent picker:** choose a different agent.
- **Session picker:** shows up to 50 sessions from the last 7 days. For an older session, use `/session <key>` or [`openclaw resume`](/cli/resume).
- **Settings (`/settings`):** toggle tool output, thinking, and emoji shortcodes, and choose what Enter does during a run.

Esc or Ctrl+C closes a picker. In the session picker, the first press clears the filter.

## Questions

When the agent calls [`ask_user`](/tools/ask-user), the TUI opens a question prompt with the time remaining. Choose with arrow or number keys, then press Enter. **Other…** lets you type an answer, and **Skip** declines the whole prompt.

Press Esc to return to the composer. The question stays pending: type your answer and press Enter, or use `/question` to reopen the prompt. In local mode, pending questions are lost when you close the TUI.

[`secrets`](/tools/secrets) requests use a masked input that keeps the value out of chat and input history. Check the allowed hosts before you submit; to edit them, use the Control UI. Local mode cannot answer these requests. Use `openclaw secrets store` instead. Enter credentials only in a masked prompt, never in the composer.

## Keyboard shortcuts

| Key                               | Action                                                                                                                                                       |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Enter                             | Send the message                                                                                                                                             |
| Ctrl+Enter, or Ctrl+X then Ctrl+S | Stop the active run and send the next queued item                                                                                                            |
| Up                                | In an empty draft after an interrupted send, restore the earlier message and images. On the first line, edit queued messages; otherwise recall input history |
| Shift+Enter or Ctrl+J             | Insert a new line                                                                                                                                            |
| Ctrl+V or Alt+V                   | Paste an image from the clipboard                                                                                                                            |
| Backspace                         | On an empty prompt, remove the last attached image                                                                                                           |
| Esc                               | Collapse an open question, or stop the active run and the subagents it started. `/stop` also stops older subagents.                                          |
| Ctrl+C                            | Clear the input; press twice to exit                                                                                                                         |
| Ctrl+D                            | Exit                                                                                                                                                         |
| Ctrl+L                            | Model picker                                                                                                                                                 |
| Ctrl+G                            | Agent picker                                                                                                                                                 |
| Ctrl+P                            | Session picker                                                                                                                                               |
| Ctrl+O                            | Expand or collapse tool output                                                                                                                               |
| Ctrl+T                            | Show or hide thinking                                                                                                                                        |

To attach a local PNG, JPEG, WebP, or GIF, drag it into the terminal, paste its path, or use `/attach <path>`.
If you press Enter while an image is loading, press Esc to cancel the paste and restore your unsent text.

## Slash commands

TUI commands work on a single line. A multiline message that starts with `/exit`, for example, is sent as chat.

Core:

| Command                                        | Effect                                                                                                                                                                                 |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/help`                                        | List commands                                                                                                                                                                          |
| `/status`                                      | Session and model summary                                                                                                                                                              |
| `/gateway-status` (`/gwstatus`)                | Gateway version, channels, and stored sessions                                                                                                                                         |
| `/agent <id>` (or `/agents`)                   | Switch agent                                                                                                                                                                           |
| `/session <key>` (or `/sessions`)              | Switch session                                                                                                                                                                         |
| `/model <provider/model\|default>` (`/models`) | Set the session's model. `default` clears the override. In Gateway mode, see [`agents.defaults.modelSelectionScope`](/gateway/config-agents/models#agentsdefaultsmodelselectionscope). |
| `/question`                                    | Reopen the pending question                                                                                                                                                            |
| `/settings`                                    | Open settings                                                                                                                                                                          |
| `/exit` (or `/quit`)                           | Close the TUI                                                                                                                                                                          |

Session controls:

| Command                                                                                                               | Effect                                                                                                                       |
| --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `/think <off\|minimal\|low\|medium\|high\|default>`                                                                   | Thinking level. Some models add levels such as `xhigh` or `max`.                                                             |
| `/fast <status\|auto\|on\|off\|default>`                                                                              | Fast mode                                                                                                                    |
| `/verbose <on\|full\|off>`                                                                                            | Tool output detail                                                                                                           |
| `/trace <on\|off>`                                                                                                    | Trace output                                                                                                                 |
| `/reasoning <on\|off\|stream>`                                                                                        | Reasoning output                                                                                                             |
| `/usage <off\|tokens\|full\|cost\|reset>`                                                                             | Usage display. `cost` shows session, today, and 30-day costs. `reset`, `inherit`, `clear`, and `default` clear the override. |
| `/goal <objective>`, `/goal [status]`, `/goal start\|edit <objective>`, `/goal pause\|resume\|complete\|block\|clear` | Manage the session's [goal](/tools/goal)                                                                                     |
| `/btw <side question>` (`/side`)                                                                                      | Ask without adding to the session's context. The answer is not saved.                                                        |
| `/elevated <on\|off\|ask\|full>` (`/elev`)                                                                            | Elevated execution                                                                                                           |
| `/activation <mention\|always>`                                                                                       | When the agent responds                                                                                                      |
| `/queue <steer\|followup\|collect\|interrupt> [debounce:<duration>] [cap:<n>] [drop:<summarize\|old\|new>]`           | What happens to messages you send during a run. `/queue default` or `/queue reset` clears the override.                      |
| `/followup <message>`                                                                                                 | Start a separate turn without changing the queue mode                                                                        |

Session lifecycle:

| Command  | Effect                                                                                                                                                                                          |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/new`   | Start a new session                                                                                                                                                                             |
| `/reset` | Reset the current session. `/reset soft [message]` keeps the transcript and reruns startup; it needs a Gateway.                                                                                 |
| `/abort` | Stop the active run                                                                                                                                                                             |
| `/stop`  | Stop all work in the session, including queued runs, background subagents, and `/btw` answers. Participants who are not the creator or an admin stop only the current turn. So does local mode. |

Local mode adds `/auth [provider]`, which signs you in to a provider. It does not change the selected model. Local mode does not support `/steer <message>`; use `/queue steer` and a normal message.

`/openclaw [request]` opens the [setup and repair chat](#openclaw-setup-and-repair-helper), optionally with one request.

The Gateway handles other commands, such as `/context`. See [Slash commands](/tools/slash-commands).

## Local Chrome setup

These commands set up the Chrome extension on the computer that runs the TUI, not on the Gateway. Over SSH, that is the SSH host.

| Command                                      | Effect                                      |
| -------------------------------------------- | ------------------------------------------- |
| `/browser-setup` or `/browser-setup inspect` | Show the current setup                      |
| `/browser-setup install`                     | Prepare local setup                         |
| `/browser-setup verify`                      | Check the connection to the local extension |

Chrome still asks you to install the extension and approve its permissions. Do not paste credentials into these commands. If you cancel a command, run `inspect` again to see what finished.

## Local shell commands

Start a line with `!` to run a shell command on the computer that runs the TUI.

- The TUI asks for permission once per session. If you decline, `!` stays off for the session.
- Each command runs in a new shell in the TUI's working directory, so `cd` and variables do not carry over.
- Commands get `OPENCLAW_SHELL=tui-local` in their environment.
- A lone `!`, or a line with leading spaces, is sent as a message.

## OpenClaw setup and repair helper

`openclaw setup` opens an assistant that can inspect and change your OpenClaw setup. It needs a working default model. Without one, it starts model onboarding, or exits with guidance when it is not interactive.

```bash
openclaw setup                       # start interactively
openclaw setup -m "status"           # run one request and exit
openclaw setup -m "set default model openai/gpt-5.2" --yes   # apply a config write
```

- Config changes need your approval, or `--yes`.
- `--json` prints the startup overview as JSON.
- Ask to talk to your agent to switch to the normal TUI. Use `/openclaw` there to come back.

### Repair config with your agent

You can also ask your own agent for help in local mode. The config must be valid enough to load. If `openclaw config validate` fails, run `openclaw configure` or `openclaw doctor --fix` first.

1. Run `openclaw chat`.
2. Ask, for example: "Compare my gateway auth config with the docs and suggest the smallest fix."
3. Check the facts with local shell commands:

```text
!openclaw config file
!openclaw docs gateway auth token secretref
!openclaw config validate --json
!openclaw doctor
```

4. Apply changes with `openclaw config set` or `openclaw configure`, then validate again.
5. If Doctor recommends a repair, review it and run `!openclaw doctor --fix`.

## Tool output

Tool calls appear as cards with their arguments and results. Press Ctrl+O to expand or collapse them.

## Image previews

The TUI shows static previews of image attachments in terminals such as Ghostty, iTerm2, and Kitty. It supports PNG, JPEG, GIF, and WebP, without animation.

Previews are off by default inside tmux and GNU Screen. Sixel is not supported. Other terminals show text only. The TUI keeps up to four previews per message and the 24 most recent. To see the original image, use the Control UI.

## Terminal colors

If the TUI is hard to read, set `OPENCLAW_THEME=light` or `OPENCLAW_THEME=dark` before you start it.

## Screen reader mode

Start with `openclaw tui --screen-reader` or `openclaw chat --screen-reader`. To enable it for every TUI session, set the optional boolean `ui.tui.screenReader` to `true`. The default is off.

The TUI announces that the mode is on. Messages have speaker labels, tools report their state in words, and static status text replaces the spinner. Streaming replies appear one completed terminal row at a time. Short replies appear when they finish. The cursor follows the active option in pickers and questions. If a question does not fit, press Page Up or Page Down to read the full prompt, including descriptions and secret-store details. Use the arrows to read line by line or Page Up/Page Down to move by a page. Esc returns to the same choice or input; reading does not change or submit an answer.

When you send a side question with `/btw`, the TUI announces it. A wait notice after one minute does not mean the question failed. When an answer is ready, the TUI announces it without moving your cursor. An unread count beside the editor keeps the shortcut visible after chat history refreshes. From the editor, even with suggestions open, press Ctrl+X then Ctrl+O to open the oldest unread answer without changing your draft. The TUI keeps the latest 200 unread answers and tells you if it discards an older one. Use the arrow or Page Up/Page Down keys to read it, or Esc or Enter to close it. In a direct local terminal, press `c` to copy the answer. Over SSH or in a multiplexer such as tmux, GNU Screen, or Zellij, select the answer text in your terminal to copy it. In those sessions, `c` shows that guidance without writing to the host clipboard. Closing an overlay or resizing the terminal can redraw earlier messages.

## Options

| Option                       | Default                                                      | Effect                                                         |
| ---------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------- |
| `--local`                    | Off                                                          | Run without a Gateway                                          |
| `--url <url>`                | `gateway.remote.url`, or `ws://127.0.0.1:<port>` on loopback | Gateway WebSocket URL                                          |
| `--token <token>`            | Config or environment                                        | Gateway token                                                  |
| `--password <password>`      | Config or environment                                        | Gateway password                                               |
| `--tls-fingerprint <sha256>` | None                                                         | Expected certificate fingerprint for a pinned `wss://` Gateway |
| `--session <key>`            | `main`, or `global` with global scope                        | Session to open                                                |
| `--deliver`                  | Off                                                          | Deliver replies to the chat channel                            |
| `--screen-reader`            | `ui.tui.screenReader`, otherwise off                         | Enable [screen reader mode](#screen-reader-mode)               |
| `--thinking <level>`         | None                                                         | Thinking level for messages you send                           |
| `--message <text>`           | None                                                         | Send a message after connecting                                |
| `--timeout-ms <ms>`          | `agents.defaults.timeoutSeconds`                             | Agent timeout                                                  |
| `--history-limit <n>`        | `200`                                                        | History entries to load. See [CLI options](/cli/tui#options).  |

<Warning>
With `--url`, the TUI does not use credentials from config or the environment. Pass `--token` or `--password`, plus `--tls-fingerprint` when the target uses a pinned certificate. In local mode, do not pass any of these options.
</Warning>

<a id="connection-troubleshooting" />

## Troubleshooting

No output after sending a message:

- Run `/status` to check the connection.
- Check the Gateway logs: `openclaw logs --follow`.
- Check that the agent can run: `openclaw status` and `openclaw models status`.
- If you expect messages in a chat channel, start the TUI with `--deliver`.

Connection problems:

- `disconnected`: check that the Gateway is running and that your `--url`, `--token`, or `--password` is correct.
- No agents in the picker: check `openclaw agents list` and your routing config.
- Empty session picker: you may use global scope, or have no recent sessions.

## Related

- [Control UI](/web/control-ui) — web-based control interface
- [Config](/cli/config) — inspect, validate, and edit `openclaw.json`
- [Doctor](/cli/doctor) — guided repair and migration checks
- [CLI Reference](/cli) — full CLI command reference
- [`openclaw resume`](/cli/resume) — attach the TUI to a recent Gateway session
- [`openclaw tui`](/cli/tui) — command reference and flags for the terminal UI
