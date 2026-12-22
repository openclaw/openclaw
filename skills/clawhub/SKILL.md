---
name: clawhub
description: "Find an integration when asked to install, connect, or set up an app. Search ClawHub for plugins by default, or skills and agent Templates when requested; add Templates; install, verify, update, uninstall, publish, or sync skills."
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

For a named app in Control UI chat, ask ClawHub for its app recommendation.
For example, for “install Gmail” use
`message(action: "send", clawhub: {query: "Gmail", kind: "app"})`. Pass the app
name, not the whole request; omit channel and target. Use
`kind: "plugin"` for broad capabilities like “email automation”, even if the
user says “install”. The card and verified outcome go to the chat. Omit `message` unless
you have other information to share; don't guess or repeat the lookup result.

An official plugin is offered only when its **title** names the requested
app: “Gmail for OpenClaw” qualifies, but a different plugin that mentions
Gmail only in its description doesn't. Don't substitute a broad search hit
or guess a package name.

If an installed plugin needs its own sign-in, use the existing plugin card in this chat.
If there is no card, show that plugin's exact package card once. Do not ask for app
consent before provider sign-in succeeds.

A discovery request does not authorize installation. Install only when the user
asks.

## Discover skills (explicit requests)

When the user explicitly asks for a skill, search skills instead of plugins:

```bash
openclaw skills search "postgres backups"
```

Install only when the user asks. Copy the exact reference from the search
result into both commands. Verify first and report the result. For an external
`skills-sh:owner/repo/slug` reference, keep the repository in the reference
and omit `--version` and `--tag`. Report an unscanned result as unscanned.

For a new native ClawHub skill with no version requested, use the owner and slug.

```bash
openclaw skills verify @owner/my-skill
openclaw skills install @owner/my-skill
```

For a specific native ClawHub release, use the same version in both commands.

```bash
openclaw skills verify @owner/my-skill --version 1.2.3
openclaw skills install @owner/my-skill --version 1.2.3
```

For native skills, `verify` defaults to the installed version if present. For a
new skill it checks the latest release, which can change before installation.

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

When asked to install a Template, select its published release in **Customize →
Templates → Add**. Templates are available by default, without a Labs switch.
An explicit `gateway.controlUi.experimental.templates: false` remains an advanced
opt-out; ask the administrator to enable it if disabled. Public registry reads
are independent of that setting. Review workspace
files, skills/plugins, MCP servers, and automations, and complete required
trust/capability consent. Verify the new agent and report any remaining setup.

For a reviewed local package, use `openclaw templates inspect <path>`, then
`openclaw templates add <path> --dry-run --json` to preview and
`openclaw templates add <path>` to apply. The CLI accepts a local package directory
or `CLAW.md` path, or a ClawHub Template reference (`@publisher/slug`). See
[Template review and Add details](https://docs.openclaw.ai/cli/templates).

## Manage installed skills

```bash
openclaw skills list
openclaw skills check
openclaw skills update my-skill
openclaw skills update --all
```

For skills shared by all local agents, use `--global` with `verify`, `install`
and `update`.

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
- `openclaw skills install` installs into the active workspace by default.
- Shared installs use `--global` and are visible to all local agents unless
  agent allowlists narrow them.
