# Product text

Reference for Control UI and native app strings, CLI/TUI output, slash command replies, and channel messages. For error, failure, tool, or server text that reaches a reader, also read [error messages](error-messages.md).

## The reader

A person in the Control UI has the controls around the sentence. A person in a channel may have only this message on a phone. A tool result reaches an agent first, but the agent needs the same clear cause and available actions to report it accurately. Keep diagnostic evidence separate from the reader-facing sentence.

## System messages and notifications

Before rewriting a notice, decide whether the reader needs it. Trace the event from the feature to each place it appears, including warnings forwarded from a provider.

- **Keep or rewrite** a notice when the outcome matters, the reader needs to act, or the result differs from what they asked for. Confirm a completed update, not every step of the download.
- **Suppress** routine successes, duplicate confirmations, and retries that recover without a noticeable delay or change in outcome. If recovery takes time, show temporary progress where available. Clear it when work resumes.
- **Consolidate** repeated reports of the same unresolved issue. Notify again only if the impact changes or the issue returns after recovery.
- **Relocate** background failures to the affected feature or its diagnostics. Keep a stopped session observer out of chat unless it affects the request or requires action.

Explain the effect on the reader's work in everyday words. Name a known limitation without blaming the reader. When action is needed, give a step the reader can take. Use [a reachable link or directions](#settings-and-recovery-links).

In Control UI chat, use a flat SYSTEM row for ordinary notices. Put links inline and leave out expandable details. When the reply fails, use a [failed-reply card with buttons, not inline links](error-messages.md#link-to-the-fix).

Base the decision on what the feature knows, not the wording of a warning. Reuse existing delivery paths. Separate changes to timing, visibility, or placement from copy-only changes. Verify both the event that should notify and the one that should stay quiet.

## Shapes

Always [format CLI commands as code](error-messages.md#choose-a-useful-next-step), including in product text.

[Examples](examples.md) distinguishes exact existing copy from proposed revisions.

| Kind                | Shape                                                                                                     |
| ------------------- | --------------------------------------------------------------------------------------------------------- |
| Error               | A plain sentence naming the known cause and its effect. Follow the error reference for recovery.          |
| Empty state         | State what is absent, then how it gets here. An empty result is different from work still loading.        |
| Confirmation title  | The action as a question, with the thing named: Delete “{session}”?                                       |
| Confirmation body   | What goes, what stays, and what happens first.                                                            |
| In progress         | Name the work: “Saving” or “Waiting for your app”. Loading indication belongs to the UI, not punctuation. |
| Done                | The thing, then what happened to it: “API key saved.”                                                     |
| Button              | A verb, or a verb and a noun, in sentence case. Use the dialog title's verb.                              |
| Setting description | What turning it on does, then relevant limits or defaults.                                                |
| Help text           | Answer the question the reader has at that spot.                                                          |

Removing ellipses is a copy-only change. Preserve the existing loading behavior. New spinners and animations are separate UI work, not part of the punctuation cleanup.

## Settings and recovery links

For errors, [choose the destination](error-messages.md#link-to-the-fix) first. Render the resolver’s result for the surface:

- **Control UI:** the action opens the exact setting. On [Chat error cards](error-messages.md#link-to-the-fix), use a button. Verify navigation, scrolling, and highlighting.
- **Formatted channel:** link the action phrase, such as “Update the OpenAI account”.
- **Plain-text channel:** write the phrase, then the address.
- **No reachable address:** name the place in words, such as “Update the OpenAI account in Settings → Models”.

A relative route or localhost address is not a reachable external link. Use the destination contract rather than constructing URLs from configuration keys. Test all three channel forms. Keep the sentence understandable without formatting.

## Placeholders

Use display names from the owning provider or model catalog. Test long names and missing values. When a name is unknown, use the neutral product term for that meaning. Preserve exact technical identifiers only in commands, code, and diagnostic detail where needed.

## Checks

- Catalog edits follow the [i18n rules](../../../../ui/AGENTS.md#i18n-rules), including baseline updates.
- Read the text with its surrounding controls and realistic placeholder values.
- Follow the [state capture gate](../../openclaw-pr-maintainer/references/media.md#error-empty-and-loading-states) for every added or changed error, empty, or loading state.
