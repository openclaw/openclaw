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

When disabled, the plugin contributes no reader, hovercard or agent tools, and
GitHub links open externally. Capability updates remove the reader without a
browser reconnect.

## Upgrading with an existing plugin allowlist

A nonempty `plugins.allow` list is authoritative: if it omits `github`,
hovercards and the reader stay unavailable. OpenClaw does **not** add a plugin
to an existing allowlist during an upgrade or Doctor repair. Append `github` to
your existing `plugins.allow` list, then enable GitHub in **Plugins**. Keep
`plugins.deny` and explicit disabled entries consistent with your choice. To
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
checks. Partial responses never imply that all checks passed. These results describe CI, not approval or merge readiness. **Refresh**
fetches the current PR and its checks again. Sections label previous results
during refresh. When the PR head changes, the reader discards the old checks and diffs. Retryable errors
appear in the affected section. Loss of access or identity clears the document.

Descriptions and replies render named emoji shortcodes such as
`:white_check_mark:`. Code, URLs, unknown shortcodes, and emoticons stay
literal. HTML comments stay hidden outside code examples. Markdown
images and HTML image attachments display inline: the Gateway fetches public
PNG, JPEG, GIF, and WebP attachments up to 2 MiB anonymously, without GitHub
credentials, cookies, or referrer. Images that cannot load keep an external
link. Remote content cannot run scripts or app widgets.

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
access in the sandbox. The Gateway uses the invoking agent's identity (see
[Limits](#limits-and-unavailable-content)); the tool cannot select another
agent or expose the credential.

`github_read` and `github_search` are in the coding profile and the default
sandbox tool allowlist. If you maintain a custom sandbox allowlist, add them to
it. Explicit deny rules and plugin disablement still apply. Neither tool posts,
edits, or merges GitHub content.

A GitHub read or search does not prevent [model fallback](/concepts/model-failover).

Inspect `partial`, `bodyTruncated`, `commentsTruncated`, `filesTruncated`, and
individual comment, patch, and check markers: a bounded result does not mean the
full discussion or diff was read.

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
  public repositories. Delivery of fresh and cached results requires current
  access and identity. Agent tools also require current invocation authority.
  When `gateway.github.host` selects an Enterprise host, public github.com reads
  and searches use the anonymous quota. Attachment images remain anonymous.
- Each comment collection is limited to 20 entries; PR discussion and inline
  review comments have separate limits. Up to 30 changed files are shown.
- PR checks show up to 100 results. Incomplete or unavailable checks keep a link
  to GitHub.
- Long text and patches are bounded, and incomplete content is labeled.
- Uncached hover previews have a two-second budget. Slow avatars or co-author
  lookups are omitted; slow required metadata returns a retryable unavailable
  error.
- Hover previews are cached for one minute per GitHub identity, and author
  avatars for five minutes. Expired previews can appear with a stale marker
  while they refresh. Reopen a stale hovercard after 30 seconds to see the update.
  An open card does not poll. **Refresh** waits for current metadata.
- Preview reads that take 500 ms or longer log phase durations, without URLs,
  item contents, or credentials.
- Rate limits, deleted items, and unavailable services show their explanation in
  the reader and hovercards, with GitHub's retry delay when available. Use
  **Retry**, **Refresh**, or **Open on GitHub**; the server's API quota is
  separate from your signed-in browser session.

## Plugin author integration

GitHub uses the generic docked link-reader contribution in the
[Plugin SDK](/plugins/sdk-overview/host-hooks#docked-link-readers).

## Session-bound Enterprise previews

When `gateway.github.host` selects an Enterprise host, the plugin also offers a
session-scoped reader for that exact host. It uses the foreground session's
repository and the selected GitHub App identity. The repository must already be
admitted. In Factory GitHub auth mode, requests also require the signed-in
operator's `session-item-read` proof. A pasted URL cannot select another
repository or borrow another person's credentials.

Private previews finish under the authority of the request that opened them.
Access denial stays an error. If GitHub redirects the repository, reopen the
updated session target.
Public `github.preview`, `github_read`, and `github_search` remain public-only.
