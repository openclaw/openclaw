---
summary: "Let an agent move its own conversation into a registered project"
title: "Session project"
read_when:
  - A conversation started without a project and now needs one
  - You are checking when an agent can move a conversation into a project
---

`session_project` lets an agent move its own conversation into a registered project. The
conversation then works in a checkout of that project's repository, on its own branch.

The tool is on by default in the agent's default workspace, subject to tool policy. When you
ask to work on a registered project, the agent moves the conversation before it starts. A
conversation can move only once.

In [Home](/concepts/main-session#home), the tool only lists projects. Work on a project starts in
a separate session.

## Actions

| Action | Input                            | Result                                                                            |
| ------ | -------------------------------- | --------------------------------------------------------------------------------- |
| `list` | none                             | The registered projects the requesting person may use: `id`, `name`, `originUrl`. |
| `move` | `projectId`, optional `checkout` | Opens the project and continues the original request in its checkout.             |

## What a move does

- The conversation keeps its key, transcript, model and permissions.
- It gets a [managed worktree](/concepts/managed-worktrees). Repository setup on the Gateway
  host does not run.
- Files from before the move stay in the original workspace, and earlier links still open them
  there. Managed attachments staged for the message that triggered the move are re-staged into
  the new workspace, and the move result returns their continuation paths. If an attachment
  expired or cannot be transferred, the move still completes with `attachmentError` asking to
  attach it again.
- Without `checkout`, the new branch starts from the project's default branch.
- With `checkout`, a folder in the workspace that holds a clone of the project, the new branch
  starts at that folder's commit. Unsaved changes come along, but ignored files stay behind.

The move is refused, and nothing changes, when:

- the conversation already has a project, worktree, device folder or remote workspace. Start a new
  session in the project with `sessions_spawn` (`visible: true`, `projectId`) instead.
- a background command, child session, open terminal or another run is still active.
- the `checkout` folder is outside the workspace or shares no history with the project.
- the conversation is sandboxed with a backend other than Docker or Podman.

In the Control UI, open the conversation menu and choose **Move to project…**, select a project,
then choose **Move**.

## Who can move a conversation

Anyone who can drive the conversation's turn can move it: the person who started it, a teammate who
can write to it, or an [invited participant](/start/multiplayer) with `send` access. The agent in
another session cannot.

Each person can move it only into projects their role can use:

- With `operator.write`, every registered project. See [project access](/gateway/operator-scopes).
- With a restricted role, public GitHub projects and the private projects in the role's
  [`projects` grant](/gateway/operator-scopes#project-grants).
- From a channel, the access of the Gateway profile linked to the sender's account. Without a
  linked profile, only the owner can move it.

## Related

- [Managed worktrees](/concepts/managed-worktrees)
- [Sandboxing](/gateway/sandboxing)
- [Sub-agents](/tools/subagents)
