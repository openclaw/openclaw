---
summary: "Find public GitHub issues and pull requests, and read items beside chat"
title: "GitHub"
doc-schema-version: 1
read_when:
  - You want GitHub links to open beside your conversation
  - You need to enable or disable GitHub link previews and the reader
  - You want an agent to search a chosen public GitHub repository
---

# GitHub

The bundled GitHub plugin adds public-repository link previews and a read-only
reader to the [Control UI](/web/control-ui), plus the `github_read` and
`github_search` agent tools. It is enabled by default and is separate from the
[GitHub Copilot model provider](/providers/github-copilot).

In **Settings → Appearance → Chat → Open GitHub links in**, choose **GitHub**
to follow links directly or **OpenClaw reader** to read supported items beside chat.
Until you choose, GitHub follows **Open links outside OpenClaw**. Your choice
applies only to this browser and Gateway. Hover previews and agent tools stay on.

## Enable or disable the plugin

Open **Plugins** in the Control UI to manage the GitHub plugin. The corresponding
configuration is:

```json5
{
  plugins: {
    entries: {
      github: { enabled: false },
    },
  },
}
```

When disabled, there is no reader, hovercard, or agent tool, and GitHub links open
externally.

## Upgrading with an existing plugin allowlist

If you have a `plugins.allow` list without `github`, hovercards and the reader stay
unavailable. Upgrades and Doctor do not add plugins to an existing list. Add
`github` to `plugins.allow`, then enable GitHub in **Plugins**. To
keep it off and silence the Doctor notice, set
`plugins.entries.github.enabled: false`.

## Read an item beside chat

Click a public GitHub issue, pull request, or commit link in chat. The reader
opens beside the conversation with an **Open on GitHub** link. Hover or focus a
link to see its preview. Issue and pull request chips show the full
`owner/repo#number` reference, including shorthand resolved from the session
repository. Login, OAuth, profile, repository, and other general GitHub pages
remain ordinary links and are not previewed.

Links to other supported items open in their own tab. **+** (or **Link reader**
in the Chat side panel's **+** menu) starts an empty tab where you can enter a
URL. Up to ten tabs stay in memory; closing the page discards them.

The reader shows the title and description first; checks, discussion and file
diffs load separately. It includes discussion comments, published inline PR
review comments with diff context, commit comments, and expandable file diffs.
**Overview**, **Checks**, **Files**, and **Discussion** shortcuts jump to each
section.

Pull requests show check runs and commit statuses for the exact head commit.
The collapsed summary counts failed, in-progress, passed, and skipped or neutral
runs and names up to two failed checks. Expand the summary to see the available
checks. These results describe CI, not approval or merge readiness. **Refresh**
fetches the current PR and its checks again.

Public PNG, JPEG, GIF, and WebP images up to 2 MiB display inline. The Gateway fetches
them without GitHub credentials or cookies. Other images keep an external link.
Remote content cannot run scripts or app widgets.

## Ask the agent to read an item

Give the agent a public GitHub issue, pull request, commit, or Actions
workflow-job URL. `github_read` returns the title, description, discussion and
review comments, file changes, and pull request checks. It accepts `url` and
optional `refresh: true` to fetch current content.

For an Actions URL such as
`https://github.com/OWNER/REPO/actions/runs/RUN_ID/job/JOB_ID`, the tool returns
the completed job's name, run/job IDs, conclusion, commit SHA, and complete lines
from the last 64 KiB of its log, with earlier output marked omitted through
`partial` and `bodyTruncated`. Logs are redacted and treated as untrusted
content. Running, expired, deleted, or inaccessible logs return an error. GitHub
may require Actions read access even for a public job. The tool does not rerun
jobs or download log archives. In the Control UI, job links open on GitHub.

Sandboxed agents can use the tool without GitHub credentials or outbound network
access in the sandbox. The Gateway makes the request with the agent's identity; see
[Limits](#limits-and-unavailable-content).

`github_read` and `github_search` are in the coding profile and the default
sandbox tool allowlist. If you maintain a custom sandbox allowlist, add them to
it. Neither tool posts, edits, or merges GitHub content.

Check `partial`, `bodyTruncated`, `commentsTruncated`, and `filesTruncated` to see
whether the agent read the full discussion and diff.

## Ask the agent to find issues or pull requests

Use `github_search` with a public `repository` such as `openclaw/openclaw` and
`kind: "issue"` or `kind: "pull"`. Search each kind separately when you need
both; GitHub App user tokens require a single kind per query. Optional `query`
keywords match text, and `state` selects `all`, `open`, or `closed`. Query text
is literal: GitHub qualifiers, quotes, backslashes and parentheses are not
accepted. The quoted keywords must fit GitHub's 256-character search limit.

Each call returns up to 20 items, most recently updated first, with URLs that
`github_read` can open. Start at `page: 1`, then repeat the same filters with
the returned `nextPage` until it is null. `incomplete: true` means GitHub did not
finish the search; `limited: true` means more than 1,000 matches exist. Refine
the query instead of assuming either result is exhaustive. Items can move
between pages as issues and pull requests change.

The repository must be public. Rate-limit errors include GitHub's retry delay
when available. Search does not discover repositories or search private content.

## Limits and unavailable content

- The reader is public-only and read-only. Use **Open on GitHub** for private
  repositories, posting comments, or merging pull requests.
- On github.com, public previews, reader documents, and agent tools use the selected
  agent's OpenClaw-managed GitHub account (its own or the shared agent account). If the
  agent has no managed account, they use `gateway.controlUi.github.token` when
  set, then the Gateway's native GitHub identity (`GH_TOKEN`/`GITHUB_TOKEN`,
  then its GitHub CLI login). Without a credential, they use GitHub's anonymous
  quota of 60 requests per hour per IP. Authenticated reads still return only
  public repositories. When `gateway.github.host` selects an Enterprise host, public
  github.com reads and searches use the anonymous quota.
- Each comment collection is limited to 20 entries; PR discussion and inline
  review comments have separate limits. Up to 30 changed files are shown.
- PR checks show up to 100 results. Incomplete or unavailable checks keep a link
  to GitHub.
- Long text and patches are cut, and incomplete content is labeled.
- Hover previews can be up to one minute old, or older when marked stale. Reopen a
  stale hovercard after 30 seconds, or use **Refresh** for current data.
- Hover or focus shows **Preview not available** and **Open on GitHub** for
  unavailable items. If you need to fix the GitHub connection or wait for the
  Gateway to resume or restart, the preview keeps the instructions instead.
  The reader shows details and GitHub's retry delay when available. Use
  **Retry**, **Refresh**, or **Open on GitHub**; the server's API quota is
  separate from your signed-in browser session.

## Plugin author integration

GitHub uses the generic docked link-reader contribution in the
[Plugin SDK](/plugins/sdk-overview/host-hooks#docked-link-readers).

## Session-bound Enterprise previews

When `gateway.github.host` selects an Enterprise host, the plugin also offers a
session-scoped reader for that exact host. It uses the foreground session's
repository and the selected GitHub App identity. A pasted URL cannot select another
repository. If GitHub redirects the repository, reopen the updated session target.

`github_read`, `github_search`, and public previews stay public-only.
