---
name: clawhub
description: "Find an integration when asked to install, connect, or set up an app. Search ClawHub for plugins by default, or skills and agent Templates when requested; link Template previews; offer plugin and skill installs; verify, update, uninstall, publish, or sync skills."
---

# ClawHub

Prefer searching ClawHub for plugins unless the user asks for a skill or agent
Template. Templates create new agents; skills extend the current agent.
Search before claiming that a requested capability is unavailable.

Use `openclaw skills` for explicitly requested skill discovery and for managing
skills for the current OpenClaw agent. Use the standalone `clawhub` CLI to uninstall
installed ClawHub skills and for publishing, syncing, and publisher account
workflows. Use the ClawHub registry for Template discovery and the Control UI
for adding published Templates.

## Discover plugins (default)

Use the `plugins` tool when available, with `action: "search"` and `query` set to
the requested capability, to return native plugin search results. If the tool is
unavailable, use the CLI:

```bash
openclaw plugins search "notion"
```

## Offer an install

Never install a plugin or skill yourself, with a tool or a shell command. When
the user requests a specific release, an external install-only reference, or a
skill shared by all agents (even the latest version), follow the exact handoff
below instead of offering a card for the current agent.
Otherwise, offer it with the `message` tool and let them install it. Omit
channel and target:

- A named app: `message(action: "send", clawhub: {query: "Gmail", kind: "app"})`.
  Pass the app name, not the whole request.
- A broad capability, even if the user says “install”:
  `clawhub: {query: "email automation", kind: "plugin"}`.
- An exact plugin package: `clawhub: {plugin: "@scope/name"}`.
- A skill: `clawhub: {query: "postgres backups", kind: "skill"}`, or
  `clawhub: {skill: "@owner/slug"}` for an exact reference.

Control UI chat shows cards. Other channels get links to the Control UI, where
an administrator installs. The outcome goes to the chat. Omit `message` unless
you have other information to share; don't guess or repeat the lookup result.

Official packages come first. Community packages appear only when nothing
official matches or the user names one, with a note to review before
installing. For an app, a plugin is offered only when its **title** names the
app: “Gmail for OpenClaw” qualifies, but a different plugin that mentions Gmail
only in its description doesn't. Don't substitute a broad search hit or guess a
package name.

If an installed plugin needs its own sign-in, use the existing plugin card in this chat.
If there is no card, show that plugin's exact package card once. Do not ask for app
consent before provider sign-in succeeds.

## Discover skills (explicit requests)

When the user explicitly asks for a skill, search skills instead of plugins:

```bash
openclaw skills search "postgres backups"
```

To check a release before the user installs it, verify the exact reference
from the search result and report the outcome. For an external
`skills-sh:owner/repo/slug` reference, keep the repository in the reference
and omit `--version` and `--tag`. Report an unscanned result as unscanned.

```bash
openclaw skills verify @owner/my-skill
openclaw skills verify @owner/my-skill --version 1.2.3
```

### Exact handoff

A card doesn't pin a release. Keep the same registry, publisher, package,
version and scope from verification through install. Before suggesting a CLI
command, tell the operator to run it on the Gateway host using the Gateway's
profile. Skill commands write to the local workspace or shared skills directory.
Have the operator confirm their CLI uses the Gateway's ClawHub registry.
Don't print private registry settings. If they can't confirm a match, stop.
Give the user the matching command to review and run themselves; never run it
for them. For example:

- After `openclaw skills verify @owner/my-skill --version 1.2.3 --agent research`,
  give the user `openclaw skills install @owner/my-skill --version 1.2.3 --agent research`.
- For all agents, use `--global` for both verification and the user-run install,
  even without a version: `openclaw skills install @owner/my-skill --global`.
  Never substitute an agent workspace for a shared request.
- For an install-only source, keep the entire reference, e.g.
  `openclaw skills install skills-sh:owner/repo/slug --agent research`. Don't
  substitute a native skill. Use the requesting agent ID for both commands,
  or `--global` instead of `--agent` only for an explicitly shared install.
- For a pinned plugin, give the user `openclaw plugins install clawhub:@scope/name@1.2.3`
  with the requested package and release. Don't substitute the latest version.

Without a version, native skill verification defaults to the installed release
if present, otherwise the latest release, which can change before installation.

## Discover and add Templates

Use **Customize → Templates** (find **Customize** in **Pages** if unpinned),
or fetch the public ClawHub registry:

```text
GET https://clawhub.ai/api/v1/packages?family=template&limit=100
GET https://clawhub.ai/api/v1/packages/search?family=template&q=<URL-encoded-query>&limit=20
```

List responses have `items` and `nextCursor`; follow `cursor=<URL-encoded-cursor>`
before claiming a complete inventory. Search responses have `results`.
Use `category=<slug>` to filter. For broad availability questions, include current
categories and representative entries with package names and short descriptions;
distinguish category filters from categories with published entries. Discovery
is read-only; the `plugins` tool searches plugins, not Templates.

Never add a Template yourself. For a named Template, link the exact published
package. For a search, show only official matches if any exist. Otherwise say
there was no official match and label community results. Ask the user to review
any community package before adding it.

In Control UI chat, encode the full package name as one path segment. For an
unpinned request link the preview, e.g. `[Peterbot](/templates/packages/%40steipete%2Fpeterbot)`.
For a specific release, link **details** with the URL-encoded version, e.g.
`[Workflow Operator 1.2.0](/templates/packages/%40openclaw%2Fworkflow-operator?version=1.2.0)`.
Never replace a requested version with the latest release. Include the configured
Control UI base path. On other channels use the known user-facing Control UI
origin. Never include credentials or guess a host. If the address is unknown,
direct the user to **Customize → Templates** with the exact package and version.
Ask them to confirm the release, review files, integrations, automations and
permissions, and click **Add** themselves.

If the Control UI is disabled, `openclaw templates add` cannot pin a registry
release. For a pinned request, explain that an administrator must first make the
Control UI available on that Gateway. The user can then review the exact release
on its versioned details page. Don't offer an unversioned command.
For an unpinned request only, the operator can review and run
`openclaw templates add @publisher/slug` after confirming the same registry and
that no local path shadows the package. If Templates are disabled, ask the
administrator to enable them.

For a local package directory or `CLAW.md`, use `openclaw templates inspect <path>`
for review and give the user the [Template review and Add instructions](https://docs.openclaw.ai/cli/templates).

## Manage installed skills

```bash
openclaw skills list
openclaw skills check
openclaw skills update my-skill
openclaw skills update --all
```

For skills shared by all local agents, use `--global` with `verify` and `update`.

## Remove an installed skill

Uninstall when the user asks. If the standalone ClawHub CLI is not
installed, install it explicitly:

```bash
npm i -g clawhub
clawhub uninstall @owner/my-skill
```

The CLI asks for confirmation before removing the skill and its lockfile entry.
Use the original agent workspace for agent-specific skills or the OpenClaw
state directory for skills installed with `--global`:

```bash
clawhub --workdir /path/to/agent-workspace uninstall @owner/my-skill
clawhub --workdir ~/.openclaw uninstall @owner/my-skill
```

If `OPENCLAW_STATE_DIR` is set, use its value instead of `~/.openclaw`:

```bash
clawhub --workdir "$OPENCLAW_STATE_DIR" uninstall @owner/my-skill
```

The default skills watcher refreshes the available skills on the next agent
turn. If watching is disabled, start a new session.

## Publish skills

Install the standalone ClawHub CLI for publisher workflows:

```bash
npm i -g clawhub
clawhub login
clawhub whoami
```

Publish or sync skills:

```bash
clawhub skill publish ./my-skill
clawhub skill publish ./my-skill --version 1.2.3
clawhub sync --all
```

## Notes

- Public registry: https://clawhub.ai
- A skill installs into the active agent's workspace by default.
- Shared installs are visible to all local agents unless agent allowlists
  narrow them.
