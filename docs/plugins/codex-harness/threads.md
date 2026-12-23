---
summary: "How OpenClaw binds native Codex threads, changes models, and continues supervised sessions"
read_when:
  - You are switching models on an attached Codex thread
  - You are branching or archiving a supervised Codex session
title: "Codex thread bindings and supervision"
sidebarTitle: "Threads and supervision"
---

What happens to an attached Codex thread when you change models, branch, or archive. Part of the [Codex harness](/plugins/codex-harness) guide.

## Thread bindings and model changes

When you change the model, approvals, sandbox, or service tier of a chat attached to a Codex thread, the next turn sends the new settings to the same thread. For example, you can switch from `openai/gpt-5.5` to `openai/gpt-5.2` and keep the history.

Supervised chats are different: the model picker is locked, and Codex uses the thread's saved model and provider. You can change them only with native Codex controls. The OpenClaw model and fallback list never apply.

## Supervision and safe continuation

Listing native sessions is passive. It doesn't resume a thread or answer its approvals.

| Session                          | Continue                                                                             | Archive                                          |
| -------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------ |
| Gateway computer, stored or idle | **Continue as branch**                                                               | Yes, after you confirm that nothing else uses it |
| Gateway computer, active         | Only an existing supervised chat                                                     | No                                               |
| Paired node, stored or idle      | Resumes the same thread on the node, with `operator.admin` and a node that allows it | No                                               |

- **Continue as branch** starts a new model-locked chat with recent user and assistant messages from the source's last finished turn. Reasoning, tool calls, and tool results aren't copied. The source thread isn't changed.
- The branch uses your native Codex login and configuration, and Codex picks the model. If it differs from the source's last model, Codex shows a warning.
- The original stays visible in native clients. The branch may not appear in Codex Desktop.
- A paired-node chat returns only the final text of each turn. See [paired-node limits](/plugins/codex-supervision#understand-paired-node-limits).

<Warning>
Before you archive, check that no Codex client is using the thread. `notLoaded` means that activity is unknown, not that the thread is idle. OpenClaw can't see other Codex processes, and one can start a turn while you archive.
</Warning>

OpenClaw refuses to archive a thread that another chat uses, one whose non-archived child thread is in use, or one whose children it can't list. You can't delete a supervised chat while it protects its native thread.

See [Codex supervision](/plugins/codex-supervision) for setup and the Control UI.
