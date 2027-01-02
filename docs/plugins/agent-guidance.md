---
summary: "Shared operator-managed instructions without rewriting agent workspace files"
read_when:
  - Maintaining shared instructions for selected agents
  - Configuring the Agent Guidance plugin
title: "Agent Guidance"
---

Agent Guidance adds shared instruction files to the prompts of the agents you select. It does
not edit `AGENTS.md`, `SOUL.md`, or other workspace files.

## When to use it

| What you need                                                    | Use                                                                       |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Instructions for one agent                                       | That agent's workspace `AGENTS.md`                                        |
| Additional recognized context files inside a workspace           | The [bootstrap-extra-files hook](/automation/hooks#bootstrap-extra-files) |
| One separately maintained set of instructions for several agents | Agent Guidance                                                            |
| Instructions that depend on custom runtime logic                 | A plugin using [prompt hooks](/plugins/hooks/prompt-and-session)          |

## Example: two agents, one shared file

Suppose `main` answers everyday questions and `research` investigates topics in depth. Both
should cite sources. Put that instruction in one `instructions.md` and list both agents in
`agents`. Other agents do not receive it. If you copied the text into workspace files earlier,
remove those copies yourself.

## Configure

The plugin is disabled by default. Create a directory outside agent-writable workspaces, protect
it and its parent directories with filesystem permissions, then add this configuration:

```json
{
  "plugins": {
    "entries": {
      "agent-guidance": {
        "enabled": true,
        "hooks": {
          "allowConversationAccess": true,
          "allowPromptModification": true
        },
        "config": {
          "directory": "/srv/agent-guidance",
          "agents": ["main", "research"],
          "append": ["instructions.md"]
        }
      }
    }
  }
}
```

If you use `plugins.allow`, also include `agent-guidance` there. Both hook permissions are
required. On Windows, use an absolute Windows directory.

Example `instructions.md`:

```text
Cite sources when doing research.
Distinguish observations from assumptions.
```

Instructions are sent to the configured model, so never put secrets in them.

## Files And Placement

| Key         | Type               | Description                                           |
| ----------- | ------------------ | ----------------------------------------------------- |
| `directory` | string, required   | Absolute path. Environment variables are not expanded |
| `agents`    | string[], required | 1 to 64 distinct agent IDs, case-sensitive            |
| `prepend`   | string[]           | File names placed before the system prompt, in order  |
| `append`    | string[]           | File names placed after the system prompt, in order   |

Placement controls text order, not priority or tool permissions. Use `append` unless you need the
text first.

- Configure 1 to 8 files in total. Each must be nonempty UTF-8 of at most 16 KiB, and 64 KiB
  combined. Larger files are rejected, not shortened.
- File names use letters, digits, dots, underscores, hyphens, and forward slashes. `..`,
  duplicates, and symbolic or hard links are rejected.

## Update And Disable

Files are read once when the plugin loads. After editing one, reload the plugin:

```sh
openclaw plugins reload agent-guidance
```

If no loaded channel needs a restart, the reload does not wait for running turns. They finish with the
instructions they started with, and new turns get the new files.

Discord, Mattermost, Slack and Telegram need one while they are loaded and a plugin command such as
`/pair` is available there, even if their account is stopped. The reload then waits for running turns
first, and can time out on a busy Gateway.

Existing conversations can see the new instructions after a reload. To stop adding them, run
`openclaw plugins disable agent-guidance`.

## Failure Behavior

If any file cannot be loaded, the plugin adds nothing, and OpenClaw can continue without the
guidance. Do not use it as a security policy: it does not control tool access or guarantee that a
model obeys.

After a bad edit, the reload fails. If a file cannot be loaded, the error identifies its position.
If the files together exceed 64 KiB including separators, the error reports the combined limit. If
no loaded channel needs a restart, as described above, the loaded instructions stay active until the
Gateway restarts. Otherwise they may not stay active. Keep a known-good copy. Restore valid files,
reload, and check the plugin before you continue. When you upgrade from a release without this
protection, it starts after the Gateway restarts on the new release.

See [Managing plugins](/plugins/manage-plugins).
