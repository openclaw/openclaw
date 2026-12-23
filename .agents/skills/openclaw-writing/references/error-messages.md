# Error messages

Use for failures anywhere a reader sees them, including a tool result an agent reports, a server error, a slash command reply, or a CLI message.

## Start with the cause

1. Read what the producer knows and how the message reaches the reader. Give each detectable cause its own short plain sentence. Use the generic sentence only when the cause is unknown: “OpenClaw couldn’t finish this reply.”
2. For assistant request failures, use the classified facts in `src/agents/failover/assistant-request-failure-copy.ts`. Keep cause-specific copy with its owner rather than rebuilding a cause list in the caller.
3. Resolve provider and model display names through their owners. The templates are “{provider} is rate limiting {model} until {time}.” and “{provider} reported a billing problem with the account OpenClaw uses.” Include a time only when it is known.
4. Tell the reader what happened to their work when the code knows: saved, unchanged, not sent, or still running. An uncertain result stays uncertain. Distinguish uncertainty about completion from a known cause. Neither proves that nothing happened.

**Done:** every sentence is supported by classified facts, and each genuinely distinct known cause is represented.

## Choose a useful next step

- Offer “Try again” only when retrying can work. Respect a known wait time. A retry never implies an automatic resend.
- Prefer the step most likely to work. Offer at most one action in the chat and one settings link, joined with “or” when they are alternatives.
- A reader's deliberate cancellation, declined permission, or choice of another path is a state, not a failure. Say what stopped and what remains.
- Use the actual access level the operation requires. Read access is not admin access. The non-admin role formerly labeled Operator is Teammate, not admin. A session owner assignment grants no new access.

Recovery belongs to the surface. A supported slash command such as /model or /new is something the person can send in that chat. A shell command is not an inline recovery step in a channel notice.

When you need to show a CLI command, always format the command itself as code. Use inline code in a sentence, such as `claude auth login`, and a code block for a standalone command or a sequence. Keep prompts and punctuation outside the code. Verify the rendered result: use the surface’s code style, not literal backticks in a plain-text label.

## Link to the fix

When the cause is unknown, offer **View logs** after the generic sentence if the reader can reach and read the logs. Link to the relevant failure when the destination supports filtering. Otherwise, link to Logs. If access or a reachable address is missing, omit the action. Leave warning emoji, terminal commands, and raw errors out of the notice.

When the cause is known, prefer the fix:

| Where the fix is                                                            | What to add                                           |
| --------------------------------------------------------------------------- | ----------------------------------------------------- |
| In an OpenClaw setting                                                      | Link the action phrase to the exact setting.          |
| In OpenClaw, but outside the Control UI, such as paired-device or CLI setup | Link to an existing docs section explaining that fix. |
| On the provider's side, or neither of those                                 | The sentence alone.                                   |

A provider-side cause may also have a usable OpenClaw alternative, such as switching models or configuring a fallback. Add that only when available to this reader. Billing does not warrant a guessed provider billing URL.

On a **Chat error card**, put every action in the button row. Never put a hyperlink or a bare URL in the title, description, or details. This includes settings, documentation, and logs. Use a specific button label such as **Sign in to Claude Code**, **View setup instructions**, or **View logs**. Keep the explanation in plain text and commands in code style. If the action is unavailable, explain the next step instead of offering a button that cannot work.

For other surfaces, follow [settings and recovery links](product-text.md#settings-and-recovery-links). Verify the actual destination. A link to the wrong page is not a recovery step.

## Model sign-in and API keys

Name the sign-in or key the failed request actually used. A provider can have several accounts, and even a CLI can use an API key. A working Anthropic key doesn't mean Claude Code is signed in. If the account is unknown, don't guess or send the reader to an unrelated key editor.

- Say **Sign in** only if the action starts sign-in. When a host app can start browser approval, run it on the computer that owns the login and open the approval page in the reader’s browser. Don’t send the reader to a terminal. Keep approval URLs and codes in the private sign-in flow, never in chat history. If that handoff isn’t available, name the app and computer where the reader needs to sign in.
- For a rejected key, take the reader to that key. Verify the right account comes into view and receives focus, including after reload.
- Don't describe a temporary refresh problem, missing permission, or unavailable account as an expired login. Say what the service confirmed.

Show the failure once in the transcript, not again above the composer. Keep the next step visible even if the saved message never arrives. Leave copying to the original message.

## Two tiers of detail

The page or message shows the plain sentence. For [ordinary chat notices](product-text.md#system-messages-and-notifications), keep diagnostics out of the row. On surfaces that support disclosure, put diagnostic evidence in nested **Show details** content only when there is more useful information to show. A technical code belongs there only when it changes what the reader does. Keep raw provider bodies, exceptions, tool names, and exit codes out of the headline sentence.

A plain-text channel gets the useful sentence and available action. It need not reproduce an expandable UI. Diagnostic details must follow the repository's redaction and disclosure rules.

## Calm, direct words

Name what failed or say what OpenClaw couldn’t do. Never use “I” or its contractions in errors OpenClaw writes. Write “This chat changed before your request could start.” instead of “I couldn’t start your request because the conversation changed.” Keep quoted text intact.

State known facts directly. Keep apologies, “oops”, jokes, blame, alarm words, and hedging out of the sentence. Replace labels such as “invalid”, “illegal”, “forbidden”, “fatal”, “aborted”, and “you forgot” with the concrete problem or required access. Keep punctuation level and follow [sentence rules](sentences.md).

## Verify

- Exercise the known cause and the unknown-cause path at the producing boundary. Confirm names, timing, access, and recovery availability.
- Check the status of the reader's work. Do not invent a blanket “check everything before retrying” caution. The policy for additional uncertain-work cautions is still being decided separately.
- Capture the added or changed state through the real product under the [state capture gate](../../openclaw-pr-maintainer/references/media.md#error-empty-and-loading-states). Real channel notices need each link form captured.
