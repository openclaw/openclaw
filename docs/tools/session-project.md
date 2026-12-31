---
summary: "Let an agent move its own conversation into a registered project, or switch between projects"
title: "Session project"
read_when:
  - A conversation started without a project and now needs one
  - A conversation in one project needs to work in another
  - You are checking when an agent can move a conversation into a project
---

`session_project` lets an agent move its own conversation into a registered project. The
conversation then works in a checkout of that project's repository, on its own branch.

The tool is on by default in the agent's default workspace and in project checkouts, subject to
tool policy. When you ask to work on a registered project, the agent moves the conversation before
it starts. A conversation can [switch projects](#switch-projects) as often as you like.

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
  there.
- Without `checkout`, the new branch starts from the project's default branch.
- With `checkout`, a folder in the workspace that holds a clone of the project, the new branch
  starts at that folder's commit. Unsaved changes come along, but ignored files stay behind.

The move is refused, and nothing changes, when:

- the conversation has a device folder, remote workspace or repository workspace, or is a child
  session. Start a new session in the project with `sessions_spawn` (`visible: true`, `projectId`)
  instead.
- a background command, child session, open terminal or another run is still active.
- the `checkout` folder is outside the workspace or shares no history with the project.
- the conversation is sandboxed with a backend other than Docker or Podman.

In the Control UI, open the conversation menu and choose **Move to project…**, select a project,
then choose **Move**.

## Switch projects

A conversation that is already in a project moves to another one the same way. OpenClaw keeps one
checkout per conversation at a time:

- The checkout you leave is saved as a [snapshot](/concepts/managed-worktrees) and removed.
- Moving back restores it, with the same branch and unsaved changes. Staged changes come back
  unstaged.
- Ignored files are not in the snapshot unless
  [`.worktreeinclude` lists them](/concepts/managed-worktrees#provision-ignored-files).
- Saved checkouts are kept for 30 days. After that, moving back starts a new checkout and the chat
  says so.
- `checkout` does not apply, so nothing is copied from one project to another.
- To open files linked from a message written in another project, move back to that project first.

A switch is also refused when the checkout cannot be saved, when the conversation is sandboxed, or
when it has run on a cloud worker that was reclaimed.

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
