---
summary: "Pause for a human decision or a required manual step without losing the task"
read_when:
  - You want an agent to ask the user a structured question
  - You are answering or debugging an ask_user prompt
  - You need the ask_user schema, timeout, or channel behavior
title: "Ask user"
---

`ask_user` lets the agent ask the human one to three structured questions and
wait for the answers. It is for decisions that genuinely belong to the user,
not routine confirmation or information the agent can derive from the request,
code, or a sensible default. Alternatively, `requiredAction` waits for a necessary
human-only step before the agent rechecks its prerequisite and continues the
original task.

The tool is available in primary sessions, including visible sessions created
with `sessions_spawn`, on a surface that supports question input: Discord,
Slack, Telegram, and WebChat (including the Control UI and native OpenClaw
clients). Hidden subagents, ACP sessions, and other non-primary runs do not
receive it, and an explicit tool denial still takes precedence.

On the ACP bridge, iMessage, Mattermost, Signal, WhatsApp, and other surfaces without
question input, the agent asks in ordinary plain text instead of calling
`ask_user`. Approval reactions are separate and remain available. Native agent
runtimes can have their own question tools; this availability rule applies to
OpenClaw's built-in `ask_user` tool.

## Answer a question

You can answer from any supported conversation surface:

- The web Control UI docks a question panel directly above the composer. For
  multi-question prompts, the panel shows one question at a time and advances
  through a short stepper. After resolution, the panel closes and the chat
  keeps the full question alongside your answer in a compact summary. Skipped
  or expired questions keep their wording alongside the outcome. When you reply
  in the main composer instead, your text stays visible as a user message and
  the resolved question disappears without a summary or **Skipped** rows.
  A pending question from a direct child session also docks in the parent
  chat, marked **Asked by** with a link to the child's session. The parent's
  composer stays available, including its draft and attachments. Collapsing the
  panel does not cancel the question. Answering in either session resolves the
  same question; its history stays in the child's transcript.
  When `sessions_send` starts a peer's run, its ordinary questions and required
  manual steps appear in the requesting chat if you can participate there and
  answer the original question. Answering the panel resumes the waiting peer.
  Switching between pending questions preserves both selected choices and typed
  answers, even when typed text matches an option label.
  Use number keys to choose an option and Ctrl+Enter (Cmd+Enter on macOS) to
  continue while the panel, a choice, or an answer field is focused. Plain Enter
  adds a line in **Other**; links, file pickers, and action buttons keep their
  native keyboard behavior.
- The TUI shows a question prompt in both Gateway and local modes. Use arrow
  keys or number keys to choose an option, **Other…** to type an answer, or
  **Skip**. Multi-select prompts let you toggle choices before confirming;
  multi-question prompts advance one question at a time. Press Esc to return
  to the composer without answering, then `/question` to reopen the prompt.
- Telegram renders each choice as a full-width native button for one
  single-select question. **Other…** switches to Telegram's reply input without
  resolving the question.
- Discord and Slack render native buttons for a single-choice, single-question
  prompt.
- On a supported messaging channel, a plain-text reply can answer a question
  created by an active OpenClaw run when your current permissions match the
  creator's. Reply with a number, an option label, or your own answer. For
  multi-select questions, separate choices with commas.

With `messages.queue.allowCollaborativeSteering: false`, native channel buttons for a channel-started turn accept answers only from the person who started that turn. Other admitted participants can answer when collaborative steering is enabled. This does not change questions started by Gateway clients, including `chat.send` with `deliver: true`.

Questions from a standalone [attached MCP client](/cli/attach) do not carry an
OpenClaw run's creator binding. Answer those using the question controls in the
Control UI, TUI, or native app, not an ordinary channel message.

Guests with `operator.sessions.write` can answer ordinary questions from their
own authorized agent run in a session they created. The Control UI restores
those pending questions after reconnecting. Access to another person's session
does not expose their questions or make them answerable. Secret, administrative,
and sessionless questions keep their existing privileged access requirements.
Answering a question does not grant the agent additional permissions.

An accepted answer belongs to the waiting agent turn, which can save its tool
result and continue after the answer enters conversation history. An unrelated
new user turn, a changed transcript branch, or revoked run authority still
prevents that older turn from appending a response.

If a standalone question link cannot refresh after reconnecting, use **Retry**
to load it again without losing the answer you typed in that page. A question
that is no longer available remains unavailable.

The Control UI renders Markdown, including hyperlinks and fenced code blocks,
in the question area. Other clients retain their platform formatting. Put only
the actual question or human-action request in the question arguments. Send
preamble, progress, context, commands, and explanatory prose in a regular
assistant message **before calling the tool**, not in the question or its options.

For ordinary decision questions, OpenClaw enables a free-text **Other** answer. The agent must not add an
`Other` option to the authored option list.

Never answer `ask_user` with a credential. When the agent needs an API key it
uses the [`secrets` tool](/tools/secrets), whose masked prompt stores the value
without it entering the chat, the transcript, or the model's context.

## Required manual steps

If a tool fails to start, try supported recovery within the task's permissions
and finish independent work. Use `requiredAction` instead of `questions` for an
observed step only the human can perform, such as a browser sign-in. The panel
shows the reason, instructions, and optional **Open link** while the run waits.
Keep `reason` to the brief observed blocker and `instructions` to the actual
human-only action request. Explain the background and detailed steps in a regular
assistant message before calling the tool.

The user must be able to complete the step while the run waits. A control that
requires an idle session cannot be used this way. Use the existing approval
flow for permission requests.

For a step on a desktop already observed by `computer` in this run, the agent includes
`requiredAction.desktop.source` with its exact source:

- Gateway host: `{ kind: "host" }`.
- Paired node: `{ kind: "node", nodeId }` using the observed node ID.
- Cloud desktop: `{ kind: "environment", environmentId }`. The Gateway admits only
  an environment attached to or running that task.

Native desktop presentation requires a compatible app build with the desktop
handoff adapter; Gateway support alone does not add it to an older app.
Host and node handoffs require the existing desktop source to be enabled and
available; metadata grants no desktop or computer-control permission. The
question retains its existing request ID, session, and run identity. **Open
desktop** shows that exact source view-only; use **Take control** for the manual
step. A new required step starts view-only even when an earlier step used the
same desktop. A request simply to see a desktop uses
[`screen.desktop_show`](/tools/screen#native-desktop-presentation) without
inventing a manual prerequisite.

Opening the desktop, reconnecting it, or opening the link does not answer the question. **Ready to recheck** returns
`status: "ready_to_verify"`: the agent must re-observe the original target through
its owning tool. The OpenClaw agent runtime refreshes its tool catalog before
continuing so a completed sign-in can make its tools available. For a desktop
step, it uses `computer` with `action: "take_control"` on the same desktop:
use `target: "gateway"` for the Gateway host, `target: "node"` with the exact
`node` ID for a paired node, or `environmentId` for a conversation attachment.
Omit selectors only when the computer is already bound to the worker/remote-exec session. This returns the
human viewer to view-only and obtains a fresh observation before proceeding.
Never switch to another desktop when that bound target is unavailable.
The answer is not proof of authentication, permission, or
successful completion, and it grants no additional authority. The agent
continues from the conversation's recorded progress only when the prerequisite
is actually satisfied, without repeating completed or uncertain side effects.

For `status: "action_unresolved"`, follow `nextAction`: **Stop this task**
(`declined`) ends the task; **Skip** (`cancelled`) or expiry (`expired`) leaves
dependent work blocked but allows independent work on an active request. A new
composer message replaces the request without satisfying the step. Do not
repeat the handoff. Manual steps do not accept free-text answers.

Reuse existing approval and native permission cards when they already own the
interruption; this is not another approval prompt. An incorrect denial must be
fixed at its gate. An unavailable capability must be described honestly rather
than offering an unsupported action. The tool does not seize or arbitrate browser
or desktop control; their existing ownership rules still apply.

The wait is attributed to the original run and retains its cancellation and
current-authority checks. It uses the existing process-local question lifecycle,
not a durable recovery ledger. A Gateway restart or an aborted/replaced run does
not turn an unresolved step into success.

## Platform behavior

Answers work on the surfaces listed above. The web Control UI and TUI show one
question at a time; collapsing the prompt restores the composer
with a slim pending-question indicator. The TUI's `/question` command reopens
it, and a plain reply still answers an eligible pending question. iOS, macOS, and Android show
inline cards; multiple questions stay stacked as an intentional touch-friendly
idiom. The TUI keeps a compact resolution notice in the chat; other platforms
keep the question-to-answer summary without timed eviction. **Skip** is
available everywhere and declines the entire prompt.

Multi-question and multi-select prompts use readable text on Discord, Slack,
and Telegram; reply in text to answer them. The Control UI and TUI keep the
full structured stepper. The TUI shows the time remaining, dismisses expired
prompts, and restores pending questions
for the selected session after reconnecting or switching sessions. Local mode
keeps questions in the running process; they do not survive exiting the TUI.

A turn started through the `agent` Gateway method with a supported messaging
channel target also delivers its question to that conversation. The question is
an explicit tool message; automatic final-reply delivery is configured separately.

## Async questions

Codex async questions use the same panel above the Control UI composer. They open
without taking keyboard focus and leave the message box available while the agent
continues working. Collapse the panel to keep a compact unanswered-question count
and the current question visible. New messages, the question's own completed
turn, and collapsed work history do not dismiss the question or reopen a minimized
panel. When a later run completes successfully, older reminders leave the dock.
Overlapping runs, commentary, interruptions, and failed runs do not retire a
question. A later successful turn can move older reminders into history; restarting alone
does not.
The transcript keeps the question with **No longer pending** and an **Answer**
button to reopen it. Reopening preserves the draft until you submit, skip, or a
later run completes. Moving a reminder into history never answers it, grants
permission, or marks its underlying task complete.
The question dock also stays available when a plugin replaces the composer.

Use the panel's request arrows to switch between pending requests without losing
answer drafts. A new blocking question takes priority; async questions remain
available through the same navigation. Submitting an async answer sends an ordinary
chat message, using the existing outbox and retry controls. Skipping removes that
request from the dock without sending an answer. The transcript retains a summary.
Minimizing alone neither answers nor skips a question.

The question summary shows whether your answer is queued, sending, failed, or
confirmed in saved conversation history. If delivery fails or becomes uncertain
after reconnecting, **Retry answer** retries the existing outbox message instead
of submitting a second answer. **Discard** removes that queued answer and reopens
its preserved draft in the currently open panes for that conversation.
Saved replies remain confirmed after reload, including answers edited in the
outbox or containing quoted question headings. When those headings make individual
answers ambiguous, the summary shows the saved reply text without splitting it.

## Timeout and no answer

The default timeout is 900 seconds. `timeoutSeconds` is clamped to the range
30 through 3600 seconds. This is a maximum human wait, subject to earlier agent
run cancellation or the current model attempt's timeout. A pending question
does not pause or extend that attempt's execution budget.

For an ordinary decision question, if it expires or is cancelled before an answer arrives, the tool
returns `status: "no_answer"`. The agent then continues with its best judgment.
An aborted agent run cancels its pending Gateway question. A graceful Gateway
restart instead keeps an ordinary question pending until its original deadline.
Answering it after the restart continues the conversation in a new turn that
carries the answer; if it expires or is skipped, that turn says so. Answers sent
while the Gateway is shutting down are refused; answer again after it reconnects.
Secret, form, host-authorized, and sub-agent questions are not restored, and a
crash loses pending questions. A client that reconnects before restoration sees
the question as Unavailable until the Gateway announces it again.

In the Control UI, a reply from the main composer can answer one ordinary
question in the active turn, including an answer outside its options. It appears
as a user message without starting another turn. For a multi-question prompt,
the Gateway passes the text to that same turn as a new instruction instead of
guessing which question it answers. The question panel and its summary disappear.

The same replacement behavior applies to required manual steps and credential
requests, but does not complete the step or store a credential. The manual step
remains `action_unresolved` and dependent actions remain blocked; credentials
belong in the protected question input, never the chat composer. Child-session
questions, MCP forms, commands, and explicitly queued messages keep their existing
input handling. A rejected message does not dismiss the pending question.

Gateway question records include the optional originating `runId`. Clients can
use it to keep the prompt and its terminal answer summary with the correct agent
turn, including after reconnecting and recovering the question with
`question.list` or `question.get`.

Gateway clients that advertise `question-form-message` receive an MCP form's
explanation in the optional `message` field. Display it above the current
question. Other clients receive the explanation at the start of each question's
text, including when they reopen a pending form.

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

With `multiSelect: true`, the user can choose more than one option. Answer
values are returned as an array for every question.

Example answered result:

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

The outer `answers` is the protocol's `QuestionAnswers` envelope; its inner
`answers` map is keyed by `questionId`, with an array of selected values per
question.

## Model guidance

Use `ask_user` when progress requires an answer or an action only the user can
perform. Use your judgment and sensible defaults for decisions you can make
independently. The run waits for the user's response before continuing.

Ask one question at a time unless the answers are needed together. Put the
recommended option first and suffix its label with `(Recommended)`. Free-text
answers are available automatically. Set `multiSelect` when several selections
are valid. For an ordinary question that returns `no_answer`, continue with your
best judgment.

For a manual step such as signing in, use `requiredAction` only if the user can
complete it while the run waits. Verify the result before resuming dependent work.

## Related

- [Secrets](/tools/secrets) — the credential-safe path when the answer is a secret
- [Control UI](/web/control-ui) — where the docked answer panel appears
- [Tools overview](/tools) — the rest of the built-in tool surface
