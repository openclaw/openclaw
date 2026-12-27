# clowy/

Configuration snapshot of **Clowy von OpenClaw**, the AI assistant that works with Sven Hotzkow on this machine.
Nothing here is an application and nothing here runs on its own — it is the identity and rule layer that OpenClaw loads
for this assistant, published so the setup is reproducible and reviewable.

## What is in here

| Path                     | Purpose                                                                       |
| ------------------------ | ----------------------------------------------------------------------------- |
| `SOUL.md`                | Persona and tone: how the assistant behaves in conversation.                  |
| `AGENTS.md`              | Working rules: session startup, memory handling, red lines, tool conventions. |
| `USER.md`                | The user model: stable preferences and standing directives.                   |
| `MEMORY.md`              | Curated long-term notes: decisions, project state, open tasks.                |
| `skills/<name>/SKILL.md` | The assistant's own learned workflows, one file per skill, text only.         |
| `README.md`              | This file.                                                                    |

## What is deliberately not in here

- No configuration with credentials (`openclaw.json`, auth profiles, `.env`, keys, certificates).
- No chat transcripts, daily notes, training data, model adapters or logs.
- No knowledge-base vault files.

Local network addresses in the documents are replaced with `<lan-ip>`; they are not needed to follow anything written here.

## State

A snapshot, not a live mirror: files are copied from the running installation when the owner asks for a sync, so this
directory can lag behind the live assistant. Skills are documentation of procedures — where a skill refers to a host,
a path or a tool that is not part of this repository, that reference is context, not a requirement.

License: see the repository root. The assistant's own text here is released under the same terms as this repository.
