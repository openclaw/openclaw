---
summary: "Pause for a human decision or a required manual step without losing the task"
read_when:
  - You want an agent to ask the user a structured question
  - You are answering or debugging an ask_user prompt
  - You need the ask_user schema, timeout, or channel behavior
title: "Ask user"
---

`ask_user` lets the agent ask you one to three questions and wait for the answer. It is for
decisions that are yours to make, or for a step only you can do, such as a browser sign-in.

| Surface                                                        | How the agent asks               |
| -------------------------------------------------------------- | -------------------------------- |
| Control UI, WebChat, TUI, and the iOS, macOS, and Android apps | Question panel or card           |
| Discord, Slack, Telegram                                       | Native buttons or text           |
| ACP bridge, iMessage, Mattermost, Signal, WhatsApp, others     | Ordinary text, without this tool |

Hidden subagents and ACP sessions do not have the tool. You can deny it with the normal tool
policy.

<Warning>
Never answer `ask_user` with a password or API key. For credentials, the agent uses the
[`secrets` tool](/tools/secrets), which keeps the value out of the chat and the model.
</Warning>

## Answer a question

- **Control UI:** a panel opens above the message box. Press a number key to choose, and Ctrl+Enter (Cmd+Enter on macOS) to continue. **Other** takes your own answer. You can collapse the panel without canceling the question.
- **TUI:** use the arrow or number keys, **Other…**, or **Skip**. Press Esc to return to the message box, then `/question` to reopen the question.
- **iOS, macOS, and Android:** questions appear as cards in the chat.
- **Telegram, Discord, and Slack:** one question that takes one choice has buttons. For several questions, or a question that takes several choices, reply in text.
- **Text reply on a channel:** send a number, an option label (you can leave out `(Recommended)`), or your own answer. Separate several choices with commas. If the prompt shows `⏎` for a line break, choose that option by number. If any part is not one of the options, nothing is selected and the agent reads your whole message as your own answer. For several questions, write one line per question and start every line with the label shown in the prompt: `Question 2: No`. This is the reliable form. Once any line has a label, every question needs exactly one labeled line; otherwise nothing is saved and the prompt stays open. Without any labels, a reply with only numbered lines (`2. No`) is normally asked again, because options are numbered too. Lines such as `2: No` still work in any order. Other replies are read in the order of the questions, so an answer can end up on the wrong one. This works only if you have the same permissions as the person who started the run.

**Skip** declines the whole prompt. An answer never gives the agent more permissions.

In the Control UI, questions from a child session also appear in the parent chat, marked
**Asked by**. You can answer in either place. A reply in the main message box can answer a
single question; with several questions, the agent reads it as a new instruction.

### Who can answer

- With `messages.queue.allowCollaborativeSteering: false`, only the person who started a channel turn can use its buttons.
- Guests with `operator.sessions.write` can answer ordinary questions in sessions they created. They cannot see questions in other people's sessions, and secret or administrative questions need privileged access.
- Answer questions from an [attached MCP client](/cli/attach) in the Control UI, TUI, or a native app, not in a channel message.

## Required manual steps

For a step only you can do, the panel shows the reason, the instructions, and sometimes
**Open link** or **Open desktop**. Do the step, then choose:

| Choice               | Result                                                               |
| -------------------- | -------------------------------------------------------------------- |
| **Ready to recheck** | The agent checks that the step worked, then continues.               |
| **Skip**             | Work that needs the step stays blocked. The agent can do other work. |
| **Stop this task**   | Ends the task.                                                       |

Opening the link or desktop does not complete the step. A new message replaces the request
without completing it. If the Gateway restarts, the step stays unfinished.

**Open desktop** shows the desktop view-only. Use **Take control** to do the step. The desktop
source must already be enabled; see
[native desktop presentation](/tools/screen#native-desktop-presentation).

<a id="platform-behavior" />

## Async questions

Codex can ask a question and keep working. It appears in the same Control UI panel without
taking keyboard focus. Use the arrows to switch between questions; your drafts are kept.

- Your answer is sent as an ordinary chat message.
- **Skip** removes the question without answering.
- After a later run completes successfully, the question moves into the chat as **No longer pending**. Choose **Answer** to reopen it.
- If delivery fails, **Retry answer** sends the same message again. **Discard** removes it and reopens your draft.

## Timeout and no answer

The default timeout is 900 seconds. The wait can end earlier if the run stops or reaches its
own time limit. When an ordinary question expires or is canceled, the agent gets
`status: "no_answer"` and continues with its best judgment.

## Tool schema

```ts
{
  questions?: Array<{
    id: string; // unique snake_case answer key
    header: string; // short label; truncated to 12 characters
    question: string; // actual question only; supports Markdown
    options: Array<{
      label: string;
      description?: string;
    }>; // 2-4 options
    multiSelect?: boolean;
  }>; // 1-3 questions
  requiredAction?: { // use instead of questions
    reason: string; // specific observed blocker
    instructions: string; // supported human-only step
    url?: string; // verified HTTP(S), no embedded credentials
  };
  timeoutSeconds?: number; // integer; default 900, clamped to 30-3600
}
```

The user can always type a free-text answer, so do not add an `Other` option.

An answered result. `answers.answers` maps each question `id` to an array of values:

```json
{
  "status": "answered",
  "answers": {
    "answers": {
      "deploy_target": ["Staging (Recommended)"]
    }
  }
}
```

| `status`            | Meaning                                                                                                                                      |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `answered`          | The user answered.                                                                                                                           |
| `no_answer`         | An ordinary question expired or was canceled.                                                                                                |
| `ready_to_verify`   | The user reports that a manual step is done. This is not proof.                                                                              |
| `action_unresolved` | A manual step was not done. `nextAction` says what to do. `reason` is `declined` (**Stop this task**), `cancelled` (**Skip**), or `expired`. |

### Desktop steps

For a step on a desktop the agent already observed with `computer`, `requiredAction` also takes
`desktop.source`:

- Gateway host: `{ kind: "host" }`
- Paired node: `{ kind: "node", nodeId }`
- Cloud desktop: `{ kind: "environment", environmentId }`, attached to this task

After `ready_to_verify`, the agent calls `computer` with `action: "take_control"` on the same
desktop: `target: "gateway"`, `target: "node"` with `node`, or `environmentId`.

### Gateway clients

Question records include the optional `runId` of the run that asked. Use `question.list` or
`question.get` to restore questions after reconnecting. Clients that advertise
`question-form-message` get an MCP form's explanation in the `message` field; others get it at
the start of each question's text.

## Model guidance

- Ask only when the answer or action must come from the user. Otherwise use a sensible default.
- Ask one question at a time, unless the answers are needed together.
- Put the recommended option first and add `(Recommended)` to its label.
- Put background and progress in a normal message before the call, not in the question.
- Use `requiredAction` only for a step the user can complete while the run waits. Verify the result before you continue. Do not use it for approvals.

## Related

- [Secrets](/tools/secrets) — the credential-safe path when the answer is a secret
- [Control UI](/web/control-ui) — where the docked answer panel appears
- [Tools overview](/tools) — the rest of the built-in tool surface
