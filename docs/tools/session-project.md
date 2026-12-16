---
summary: "Let an agent move its own conversation into a registered project"
title: "Session project"
read_when:
  - A conversation started without a project and now needs one
  - You are checking when an agent can move a conversation into a project
---

`session_project` lets an agent move the conversation it is running in into a
registered project. After the move, the conversation works in a managed checkout
of that project's repository on its own branch, the same as a session created in
the project.

The tool is available by default in the agent's default workspace, subject to
tool policy. The agent sees the registered projects the requester can use. When
the user asks to work on a matching project, the agent moves the conversation
before starting work. Once the conversation is bound to a project or another
workspace, the tool is removed from its tool list.

In [Home](/concepts/main-session#home), the tool only lists projects. Asking Home
to work on a project starts the work in a separate project session when one can
be created; it does not move Home. This does not change the explicit **Move to
project…** operator action or undo a move that already happened.

## Actions

| Action | Input                            | Result                                                                            |
| ------ | -------------------------------- | --------------------------------------------------------------------------------- |
| `list` | none                             | The registered projects the requesting person may use: `id`, `name`, `originUrl`. |
| `move` | `projectId`, optional `checkout` | Opens the project and continues the original request in its checkout.             |

## What a move does

- The conversation keeps its key, transcript, model and permissions.
- If OpenClaw can't continue the turn automatically, the chat reports that
  separately from whether the move completed.
- For sandboxed conversations, project moves require Docker or Podman.
- The move prepares the same [managed worktree](/concepts/managed-worktrees)
  as a new project session. When the move succeeds, Files can open the checkout
  immediately, including after a Gateway restart. Carried edits arrive before
  repository setup. Host setup requires the moving operator's administrator
  scope and follows the same worker and sandbox rules as session creation.
- Files from before the move stay in the original workspace. Links in earlier
  messages still open them there. Managed attachments staged for the message
  that triggered the move are re-staged into the new workspace, and the move
  result returns their continuation paths. If an attachment expired or cannot
  be transferred, the move still completes with `attachmentError` asking to
  attach it again.
- Without `checkout`, the new branch starts from the project's default branch.
- With `checkout`, a folder in the conversation's workspace that holds a clone
  of the project, the new branch starts at that folder's current commit, and its
  unsaved changes (edited, new and deleted files) arrive as unsaved changes.
  Files the folder ignores stay behind. Git reads the folder inside the
  conversation's sandbox, or, for a conversation without one, on the Gateway
  host with the folder's own Git configuration, hooks and filters ignored. The
  move refuses, with nothing moved, when the folder shares no history with the
  project or resolves outside the workspace.
- A conversation moves only once. When it already has a project, worktree,
  device folder or remote workspace, `move` refuses and names the alternative:
  start a new session in the project with `sessions_spawn` (`visible: true`,
  `projectId`).
- Running background exec, unfinished children, an open terminal or another run
  of the conversation refuse the move. Nothing is stopped or moved.

In the Control UI, open the conversation menu and choose **Move to project…**.
Select an existing project from the dropdown, then choose **Move**. The menu
offers this action only when you have a project to move into.

## Who can move a conversation

- Only the agent running in the conversation can move it, never another session.
- Anyone driving the conversation's turn can move it: the person who started
  it, a teammate who can write to it, or an
  [invited participant](/start/multiplayer) with `send` access.
  `session_project` is one of the default participant tools.
- The project decides: each person can move the conversation only into projects
  their role can use. Under [project access](/gateway/operator-scopes),
  people with `operator.write` can use every registered project. Restricted
  roles can use public GitHub projects plus the private projects listed in
  their role's [`projects` grant](/gateway/operator-scopes#project-grants).
- After a participant moves a conversation, their turns work in the new project
  checkout. This is the one way a participant can change the conversation's
  root.
- In a channel conversation, a sender whose channel account is linked to a
  Gateway profile moves with that profile's access. With no linked profile, only
  the owner can move it; anyone else gets the owner-only refusal for the call.

## Related

- [Managed worktrees](/concepts/managed-worktrees)
- [Sandboxing](/gateway/sandboxing)
- [Sub-agents](/tools/subagents)
