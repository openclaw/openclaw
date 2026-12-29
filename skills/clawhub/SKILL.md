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

## Installs and updates

Use the target Gateway host and profile for previews, updates and handoffs.
Preserve settings and get approval for new capabilities.

For a requested plugin update, inspect the installed ID and source with
`openclaw plugins inspect <id> --json`. Preview `openclaw plugins update <id> --dry-run`
on that profile, including for a copied directory or template archive. For a
newer release from the saved source, use `openclaw plugins update <id>` while
that Gateway is stopped. Coordinate the stop and restart with the operator.
Verify the version and enablement on the same profile. Keep [skill updates](#manage-installed-skills)
in their original scope.

Get owner approval before changing the source, changing or removing a pin,
or accepting new trust or wider capabilities. Show the change and use the
interactive review prompt. Report a skipped update with its reason. For a
Template plugin, review the changed archive digest with the owner in the update
flow. Keep the existing agent and data. Leave retained import receipts intact.
Use the [exact handoff](#exact-handoff) for reinstalls, specific install releases,
external install-only references and shared skill installs. For other new installs,
offer a card with `message` for the user to review and install. Omit `channel` and `target`:

- A named app: `message(action: "send", clawhub: {query: "Gmail", kind: "app"})`.
  Pass the app name, not the whole request.
- A broad capability, even if the user says “install”:
  `clawhub: {query: "email automation", kind: "plugin"}`.
- An exact plugin package: `clawhub: {plugin: "@scope/name"}`.
- A skill: `clawhub: {query: "postgres backups", kind: "skill"}`, or
  `clawhub: {skill: "@owner/slug"}` for an exact reference.

Control UI chat shows cards and results. Other channels get Control UI links
for an administrator. Add `message` text only for context.

Prefer official packages. Offer community packages only when the user names one
or no official package matches. Ask the user to review them before installing.
Use verified package names. For an app, match its name in the plugin **title**
(“Gmail for OpenClaw”), not just the description.

For plugin sign-in, reuse its card in this chat or show the exact package card
once. Ask for app consent only after provider sign-in succeeds.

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

For ClawHub, first have the operator privately confirm the CLI and Gateway
both use the registry verified for this package. Give them the command to
review and run with the verified source, publisher, package, version and scope.

Warn that `--force` can discard local edits. For approved replacements, include
`--force` and, for plugins, `--no-enable` to preserve enablement.

- After `openclaw skills verify @owner/my-skill --version 1.2.3 --agent research`,
  give the user `openclaw skills install @owner/my-skill --version 1.2.3 --agent research`.
- For shared skills, use `--global` for both commands. Pin the verified release
  on reinstall: `openclaw skills install @owner/my-skill --version 1.2.3 --global --force`.
- Keep the full external reference and target scope, e.g.
  `openclaw skills install skills-sh:owner/repo/slug --agent research`.
- For a pinned plugin, use the requested package and release:
  `openclaw plugins install clawhub:@scope/name@1.2.3`.

Unversioned verification checks the installed release if present. An unpinned
install resolves the latest release.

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

Link the exact named Template for the user to review and add. For searches,
show only official matches when available. Otherwise, say no official package
matched and label community results for review.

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

`list` and `check` target an agent. For `verify` and `update`, choose the
skill's scope: `--agent <id>` for a workspace or `--global` for shared skills.

```bash
openclaw skills list --agent research
openclaw skills check --agent research
openclaw skills update @owner/my-skill --agent research
openclaw skills update @owner/my-skill --global
```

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
