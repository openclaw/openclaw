---
summary: "tools.github: the shared managed GitHub CLI identity, its refresh, and its execution boundaries"
read_when:
  - Giving agents a shared managed `gh` identity instead of native credentials
  - Checking which execution paths receive the launch-bound credential
  - Setting the Git author for agent commits
title: "Configuration — GitHub identity for agent tools"
---

`tools.github` selects the shared managed GitHub CLI identity used by agent execution, and defines which execution paths receive its credential.

## File an issue from a project conversation

Ask the agent to file an issue in the conversation’s registered GitHub project.
The `github_publish` action `create_issue` takes a title and optional body, not a
repository URL. The Gateway checks the requester’s session and project access
and posts with the agent’s selected GitHub account. A guest can use it from
their own conversation in a public project without a worktree, a PR, or GitHub
credentials in the sandbox. Success returns the issue URL. If the result is
unconfirmed, check the project’s issues before trying again.

To leave a top-level comment in that project's repository, call `github_publish`
with `action: "create_comment"`, `issueNumber`, and a Markdown `body`. Eligible sessions,
including guest sessions, post directly to any issue or PR in the registered
repository without a separate approval. The tool cannot select another repository.
Success returns the comment URL; check the thread before retrying an unconfirmed result.

## Add a pull request assignee

Inspect the open pull request first, then call
`github_publish` with `action: "add_assignee"`, the same `pullRequestUrl`,
its observed `expectedHeadCommit`, and one GitHub login in `assignee`. The
Gateway uses its configured GitHub identity. Existing assignees are preserved,
and an already assigned login does not trigger another write. A successful
result confirms the login on the pull request. If GitHub does not confirm the
assignment, check the PR and the managed identity’s repository permissions
before retrying. Session write access is enough for your own pull request, the
same rule as `edit`; full operator write access can assign on any pull request.

## Session GitHub App reader

A configured `tools.github` (or complete agent override) with
`kind: "app-installation"` selects a GitHub App installation for explicitly
admitted session reads. The `app` object specifies `appId`, `installationId`,
`accountId`, exact `repositories` (`id` and `fullName`), `permissions`,
`privateKey` (a SecretRef or resolved signing key), and `keyVersion`.
The existing managed `profileId` identifies the selection.

This reader verifies the configured issuer, App, installation, permissions, bot,
and exact repository set before returning a short-lived token. The request owns
revocation and must finish cleanup before returning private content. Existing
publication, background, and shell execution paths do not acquire App tokens.
Select a native or OAuth identity to run agent tools; App selections support
foreground session reads only. OAuth and native GitHub selections retain their
existing behavior.

An individual repository read can select one configured repository by its full
name. Admission and the installation token cover only that repository, even
when the App configuration lists several. Changes to the complete configured
App selection still invalidate the pending read. App signing-key SecretRefs
from the system and every agent are excluded from agent execution, including
when the executing agent selects OAuth or native credentials instead.

In Factory GitHub mode, session reads additionally require the current person's
verified account on the configured Enterprise host. A one-use, short-lived proof
binds that account, profile, session lifetime, and item digest to the existing
Factory repository-admission broker. Only an authenticated direct-local system
administrator connection can redeem it. A request field cannot supply the
person's identity, and admission never falls back to a human or native token.

## `tools.github`

GitHub CLI identity is native by default. When `tools.github` is omitted, local agent tools, the Codex harness, and Agent Settings follow normal `gh` resolution: `GH_TOKEN` or `GITHUB_TOKEN` from the Gateway process takes precedence, followed by the runtime user's `gh` keyring/config. The Git author comes from the selected agent's workspace.

Gateway GitHub reads and Publish PR account options reuse successful `gh auth token --hostname github.com` reads for up to 60 seconds, matching the credential-verification cache. Host `gh auth login`, `logout`, or `switch` changes can therefore take up to 60 seconds to appear on those read surfaces. Concurrent reads share one native lookup. OAuth shutdown, profile replacement or rotation, and disconnect clear the native-token cache. Environment tokens, managed profile credentials, caller permissions, and session access are still checked live; publication obtains its own live native credential. Failed token reads and anonymous-access absence proofs are not cached.

The Gateway also samples secret-free native configuration facts in its GitHub
lifecycle, without GitHub API verification or per-turn credential discovery. Only
authoritative absence narrows built-in OpenClaw `github_publish` listings to
credential-free readiness and original-request receipt observation;
`github_identity_status` and public readers remain available. Unknown discovery
results and configured but unhealthy identities retain their authenticated action declarations; execution still checks
current credentials and authority. Another agent’s possible delegated publisher
also keeps the declaration unknown rather than claiming all publishing routes
are absent. This does not cache absence for credential reads or discard accepted
publication work. Native configuration is sampled during maintenance, normally
every 60 seconds. Existing sessions keep their first tool listing across background
discovery and internal wakes; new sessions, changed tool configuration, or an
explicit tool refresh use the latest selection. Native and SDK harnesses without
this session-owned declaration pin retain their existing GitHub action listings;
this change does not narrow Codex creation-time tools or rotate its warm threads.
Their execution still checks current credentials and authority.

Publication credentials read from native `gh` storage retain their configured issuer
in the child environment, even when the Gateway's ambient `GH_HOST` is unset or
points elsewhere. Ambient Enterprise tokens still require a matching issuer.

Use **Settings → Profile → GitHub accounts** to see **My GitHub**, the **Shared agent account** (`tools.github`), and every agent's account together. Every agent without its own account uses the shared agent account; an agent's account, own or shared, serves its commands, its authenticated dashboard data, and **Publish PR** unless you choose My GitHub. Administrators change the shared account there, and give one agent its own account (`agents.entries.<id>.tools.github`) from that agent's row; the shared account and other agents stay unchanged. **Agents → Tools** shows the selected agent's account read-only. A personal connection is separate from `tools.github`: it supports explicitly selected Gateway-brokered publication and does not change agent shell credentials, shared defaults, or verified sign-in identity. See [GitHub connections](/concepts/user-model#github-connections).

OpenClaw displays a one-time user code with a **Copy code** button beside it; clicking the code selects it in full for manual copying. Open the fixed `https://github.com/login/device` link, paste the code, and approve `repo`, `workflow`, `read:org`, and `gist`. The latter two are part of GitHub CLI's minimum classic-token contract. The Gateway owns the device code, token exchange, account verification, private managed `gh` profile, and rotating refresh token. Setup and refresh do not return credentials in browser responses or place them in config, logs, command arguments, transcripts, or the model runtime environment. OpenClaw-owned local exec receives an access token only through its private process-launch environment, as described below.

OAuth access tokens expire after about eight hours. The Gateway refreshes them before expiry, verifies the durable GitHub account ID, and atomically replaces the credential inside the same private profile. Settings shows **Reconnect required** when the refresh token expires or GitHub rejects it. Refresh never blocks Gateway startup.

Managed profiles and personal publication use `github.com` and its public account-verification endpoint. Enterprise repository settings preserve that issuer binding. Enterprise repository reads and shared publication require a native credential bound to the selected Enterprise host; the separate discovery service credential also retains its declared host binding.

**Use a PAT instead** preserves fine-grained personal access token setup as an explicit alternative. The browser places the pasted token in the secret store as a one-use handoff. The Gateway hard-deletes that handoff before validating the supplied credential with GitHub's `/user` endpoint. Both setup paths write an account-owned private `gh` profile without changing the host's global GitHub CLI login or OS keyring, default Git authorship to the account's standard GitHub noreply identity, and store only secret-free OpenClaw config:

```json5
{
  tools: {
    github: {
      profileId: "ghp_0123456789abcdef0123456789abcdef",
      kind: "oauth",
      gitAuthor: { name: "Automation User", email: "automation@example.com" },
    },
  },
  agents: {
    entries: {
      reviewer: {
        tools: {
          github: {
            profileId: "ghp_fedcba9876543210fedcba9876543210",
            gitAuthor: { name: "Review Agent" },
          },
        },
      },
    },
  },
}
```

Omitting `agents.entries.<id>.tools.github` inherits the system identity. An agent object is a complete managed override. Settings shows the effective identity and the selected configuration scope separately, so editing **System** never masquerades as an agent override. If a configured managed profile is missing, tokenless, or corrupt, GitHub status reports `configured_unavailable` rather than reporting the native account. Gateway-brokered publication verifies the selected profile's own credential and pins it for each child operation; a missing profile cannot redirect publication to native authentication. Ordinary agent shell execution continues to use the shared or per-agent selection, with the execution boundaries described below.

Managed identity selects the `gh` CLI/API account and optional Git author/committer metadata. OpenClaw prepares a non-secret overlay containing the private `GH_CONFIG_DIR`, ambient token scrubs, and configured author fields. For local execution, it does not install a credential helper, rewrite SSH remotes, add HTTP authorization headers, or otherwise override an existing repository's Git network credentials. Commands still use the existing `gh` on `PATH`, including any operator-managed protection or caching wrapper.

For OpenClaw-owned `exec` with `host=gateway`, including Pi `exec` and Codex `gateway_exec`, the local launch owner reads and validates the selected profile immediately before each process launch. It pins `GH_HOST` to that profile's host and places the access token only in the matching private child credential family: `GH_TOKEN` for `github.com` and `*.ghe.com`, or `GH_ENTERPRISE_TOKEN` for GitHub Enterprise Server. The other family and both `GITHUB_TOKEN` and `GITHUB_ENTERPRISE_TOKEN` are cleared; `GH_HOST` is a default, not a restriction on explicit CLI host selection. Approval payloads and shared run environments remain non-secret. A missing, tokenless, wrong-host, or insecure profile refuses the local execution before the command starts instead of permitting native-keyring fallback. This also applies to commands that might invoke `gh` indirectly. Reconnect or change the GitHub Identity selection before retrying.

On Linux and macOS, `gh` and `git` invoked through `PATH` in a running Gateway-host command automatically pick up the refreshed credential. If the profile becomes unavailable, those invocations keep using the launch token and print recovery instructions. `$GH_TOKEN` and `$GH_ENTERPRISE_TOKEN` in the running shell keep their launch values. If your script sends the token directly, obtain it privately with `gh auth token` for each request.

Nested `bash -c` and `bash -lc` commands keep this behavior, even when the profile changes `PATH`. An absolute path to `gh`, or a nested interactive, `zsh` or `sh` shell whose startup files put another `gh` first, uses the launch token. Run those commands through `bash -c`, or start the command again after the token expires. Windows, sandbox, and cloud worker commands keep their launch token for the life of the process.

On headless Linux, managed local commands disable implicit D-Bus session startup when no session-bus address or discoverable bus file is available. Existing bus addresses, desktop sessions, and runtime-directory bus files are preserved. This changes only the launched command environment, not the Gateway environment or native-identity commands.

**Managed Codex execution uses the same host-owned boundary.** When a managed GitHub identity is selected for a run, OpenClaw disables Codex-native shell execution and routes commands through its host-owned execution tools. These tools retain the executing agent's selected profile, caller authority, approval checks, and cancellation lifecycle. A missing or unavailable managed profile refuses execution rather than falling back to a native account; reconnect or change the identity in Settings before retrying. Without a managed selection, native Codex defaults remain unchanged. This routing does not export Gateway credentials to ordinary paired-node execution.

On packaged Windows Gateways, the credential reader reuses the known native dependency redirect
from Gateway startup. Exec environment overrides do not change the reader's redirect roots.

Choosing a different identity or inheritance target selects another profile for new runs. An admitted run keeps its prior profile selection, and already-launched commands continue using that identity. Retired profile files are cleaned on the next Gateway restart, so changing this setting is not immediate credential revocation.

If cleanup cannot read a directory's identity, it leaves that directory untouched, logs a warning with the path and reason, and continues checking the remaining profiles. Missing directories are skipped without a warning.

Managed profiles provide execution and coordination identity; they are not an OS-user security sandbox. A process with unrestricted host execution under the same OS account can access account-owned files, including managed `gh` profiles. Use an OpenClaw sandbox, a dedicated host, or a dedicated OS user when adversarial isolation is required.

OpenClaw `worker-turn` cloud workers receive the last background-prepared shared identity through their private launch envelope. Binding the identity does not wait for GitHub discovery on the turn path. This binding does not depend on `allowInSandbox` or a role's `sandbox: "required"` policy, so keep people who must not use the shared account off worker profiles. The worker writes the access token to a private per-turn profile in its throwaway state directory. While the repository-bound turn remains authorized, worker heartbeats renew that profile from the same selected account; later exec launches use the renewed token, while running commands keep their launch token. Renewal stops when the caller, session writer, placement, or selected profile loses authority. The profile is removed after the turn’s admitted commands and in-flight credential writes settle; the same OS-user limit described above applies on the worker host. The sealed worker launcher gives each `exec` child the same launch-time credential binding as local exec. GitHub CLI must be installed on the worker host; the bundle includes the launcher, not `gh`. The checkout uses the session-owned branch and an HTTPS `origin` for GitHub repositories; HTTPS Git authentication uses `gh auth git-credential`, with inherited credential helpers cleared. Commits and pushes happen directly on the worker. Reconciliation returns file contents to the Gateway worktree, not commit history. At every turn start, the worker fast-forwards its checkout to the session branch on `origin` when the local branch is behind, bringing in history pushed by an earlier worker; a diverged local branch is left untouched. Paired devices' own GitHub CLI logins are not used for this binding.

Repository-checkpoint publication uses this same selected execution account for the worker’s private Git fetch and integration, independently of the account selected for the final GitHub API/ref/PR writes. The execution account must read the source/head and target/base repositories (one repository in the non-fork case). Each integration owns a fixed credential snapshot bounded by the native transfer deadline and known credential expiry; rotation, removal, selection changes or caller cancellation stop the attempt. It does not borrow an ended turn’s profile or launch a new model turn. Missing execution credentials or repository access fail closed without forwarding a personal publisher token, minting background App grants or falling back to anonymous access. See [Publish with your account](/concepts/user-model#publish-with-your-account) for the saved-request recovery actions.

OpenClaw sandboxes exclude the Gateway's managed GitHub credentials by default; the [per-agent sandbox opt-in](/gateway/config-tools/github-identity#sandbox-opt-in) enables them for an agent's own Docker or Podman sandbox. Ordinary node-host exec and Codex `remote-exec` placements still do not receive these credentials. The `github_publish` tool remains available for remote-exec sessions: it records a bounded publication request without credentials or repository authority. After the exact workspace result is reconciled and accepted, the Gateway commits remaining changes as the verified effective GitHub user, pushes the authoritative session branch through a one-shot HTTPS credential helper, and creates or reuses a pull request. New PRs are open by default; `draft: true` explicitly creates a draft. Updates preserve the existing PR state.

The default sandbox tool policy also allows `github_publish` in managed Gateway conversations, including their first turn. The tool uses the same Gateway publisher and does not require `allowInSandbox`, a managed GitHub profile mount, or GitHub credentials inside the sandbox. Explicit tool denies and restrictive custom allowlists still apply. Offering the tool permits a publication request, not publication from an unbound workspace or an unavailable GitHub account: the Gateway checks the current workspace, caller, and selected credential when the tool is invoked. Missing or invalid credentials return the existing retry or reconnect guidance without falling back to another account.

Publication may wait until the requesting turn finishes and its workspace is accepted. When the Gateway appends the result to the session transcript, clients subscribed to session messages receive a `session.message` event. This does not start another agent turn. When the authorized task also includes review, CI repair, or landing, the agent must arrange a separate continuation before ending the requesting turn. A draft PR or publication receipt does not complete a landing request.

A publication that creates a PR uses the request's `title` and `body`. The first commit the branch adds to its base supplies each omitted field. For example, **Publish** in the Control UI supplies neither field. The PR body omits the commit's trailers. A branch with no commit of its own, such as a repository checkpoint publication, is titled `Publish <branch>`. The publication commit keeps the requested title, or `Publish <branch>`, as its subject.

Use `github_publish` with `action: "inspect_pr"` and `pullRequestUrl` to inspect
an existing PR authored by a currently verified GitHub account linked to the
requesting person. A linked account can also continue a PR authored by the currently
selected shared publisher when GitHub identifies that account as an author,
coauthor or committer on a commit in the PR. Any other PR is available when a
linked account has write access to its source branch. These rules apply to
every PR action, including rebase. This works across conversations.
Contribution is checked against numeric GitHub account IDs on the current PR head,
not names, PR-body credit or unpublished local commit trailers.
The URL must name a PR on the configured GitHub host. Copied
Files, Commits and Checks links, query strings and comment or review anchors
resolve to the same canonical PR. The Gateway checks numeric account identity, current session access and the selected
shared publisher. A private repository also requires current repository access
for the linked account; shared credentials alone do not grant a guest that access.
A currently authorized maintainer with full operator write permission can inspect
another person's PR through the shared publisher without linking a personal GitHub
account. The current selected caller capability and session access are checked
throughout the action; a previous maintainer turn grants no authority to later turns.

Inspection returns the canonical PR URL, author, state, base and head repository
IDs, branches and observed commits. Closed and merged PRs retain their state;
a deleted head repository returns a null head. Later operations must check their
own write eligibility, current authority and head state before making changes.

This action makes no GitHub or workspace writes, creates no publication receipt,
and does not bind or prepare the PR in the conversation. Its result is data,
not authority for another action. The separate `inspect` action below follows
the same ownership rule as `edit`.

Do not use `inspect_pr` as a credential preflight for the managed publisher.
A PR authored by that publisher is not necessarily authored by an account linked
to the requesting person. For the current conversation's existing publication,
read metadata with `edit` without a title or body. For new work, use `publish`;
it checks the selected publisher at the publication boundary. A bot-authored PR
from another conversation is not eligible for import just because the publisher
created it; a guest needs the verified contribution described above. Without that
credit, continue in the original publication conversation or ask a full-write
maintainer to assist.

For an open PR prepared or originally published from this conversation, `refresh_base`
selects its current GitHub destination before integrating the base into the
managed workspace. This includes a base branch changed outside the conversation.
Ordinary publication then continues the same PR and head branch. The Gateway
checks the current workspace, requester and shared publisher; an original
publication receipt does not grant permission to import another person's PR.
Prior receipts retain the destination recorded for their own publication, and
recovery verifies accepted effects against the original PR before another write.

If someone else pushes to that PR's head branch, publication refuses to overwrite
their commits. Call `prepare_pr` with the PR URL in the same conversation. It
starts from the head this conversation last published, merges the newer head into
the saved work, and returns any conflicts. The next publication appends to the
same PR. This also works when the managed publisher authored the PR, as long as
the PR author is the publisher account recorded for this conversation's
publication. Assigning a new session owner does not change who can prepare it:
the creator or a currently authorized full-write maintainer can prepare it.

For this recorded publication in public base and head repositories, a personal
GitHub link is not required; the currently selected publisher must still match
the recorded publisher. Private repositories and imports of other PRs retain
their linked-account and repository-access requirements for guests.
An update receipt for an imported PR does not give a guest the author's identity,
even when its branch name matches the conversation's branch. Preparation records
whether this conversation had already published the PR before its first binding
and preserves that fact through refresh and recovery. Existing bindings retain
their continuation behavior.

To update a specific PR, pass `pullRequestUrl` to `github_publish` from its
publishing workspace (`workspacePath` when needed). OpenClaw checks the PR and
publisher's write access, then binds an unbound shared managed worktree.
The URL selects no arbitrary branch, grants no access, and never creates a
replacement for an unmatched or closed PR.

Automatic binding of the selected shared publisher's PR also requires its
publication marker to identify a retained published record for that exact PR and
publisher, requested by your verified profile or a merged alias. Full operator
write or linked branch-write access doesn't replace this check. Missing or
unverifiable records block binding. Explicit `prepare_pr` and already-bound
workspaces keep their existing rules. Before pushing, OpenClaw checks that the
accepted workspace includes the PR's current head.

To import your own existing PR into a local conversation, use `github_publish` with
`action: "prepare_pr"` and `pullRequestUrl`. This action is offered only in
sessions with a writable managed sandbox or an ordinary local Docker or Podman
sandbox; sessions that run directly on the host do not see it. A separate
inspection call is
optional: preparation verifies current linked authorship or publisher-PR contribution, repository access,
original head and publisher write eligibility again. A current full-write
maintainer can also prepare or continue the target PR in another person's
conversation without being its creator or the PR author. This uses the same
shared publisher and writable sandbox, preserves the guest's permissions and
identity, and keeps current authority through any preparation handoff. The request
can be made in one message or established earlier in the conversation before the
URL arrives.
An explicitly empty managed workspace can receive the PR without selecting a
project first. If it has no PR base history and an accessible registered project
already provides that history, preparation asks you to start a session in that
project before fetching. This preserves the empty workspace's files and avoids
repeating a full-history download. Existing managed projects must match the PR's head or base
repository.

An ordinary conversation without a project ends its active turn, prepares a new
session-owned workspace, and resumes in the same conversation. When its PR base
matches an accessible registered project, preparation uses that project's shared
Git history, including for a PR whose head belongs to a fork. Existing files
stay in their original source; earlier message links open them read-only,
including downloads and relative HTML assets. The Files panel shows the current
PR workspace. Sibling conversations keep their original source. Open editors
from before the transition cannot overwrite a same-named PR file; reopen the
current file before saving.

Queued input, background commands or unread results, pending children, terminals,
and remote workspace work prevent adoption. Preparation preserves that work and
asks you to finish or observe it before retrying; it does not cancel or drain it.
Input already being prepared retains its original source. New input after
adoption uses the PR workspace.

Initial preparation of an already managed workspace requires a clean workspace without dirty, untracked, or
unpublished work, except for a PR this conversation published, described above. Otherwise it preserves that work and asks you to keep or finish
it separately before continuing. A clean workspace receives exactly the verified
PR head's files, even when the selected project's published base is newer than
the base recorded by the PR or comes from a different project branch. Preparation
verifies that newer history against the project's recorded source branch in its
original repository; a clean checkout with unpublished commits remains
protected. Preparation keeps an already managed directory and sandbox scope, and records the original PR
association. The sandbox's current branch and HEAD remain intact; the source
files are staged for work on the PR.

The conversation's PR display follows the prepared original PR, even before a
new publication. It reads the PR's current status without implying that a newer
remote head has been imported. A changed or inaccessible association clears the
previous card. Guests can read only their own prepared PR in their own authorized
conversation, using their current verified GitHub identity and repository access.
This does not grant general GitHub browsing or additional write actions. Private
PR metadata and CI details use the same trusted identity as the own-PR check.
Ordinary temporary GitHub failures retain the same association's last verified
status with a warning; a failed own-PR authorization clears it.

Repeating a completed preparation of the same head preserves later edits without
resetting or synchronizing source files. An explicit refresh adopts the PR's
current destination and updates its review comparison, including after its base
branch changes. A destination-only change preserves staged and unstaged edits,
local commits, and the original PR head; it does not merge the destination into
that head or change GitHub's selected base. The agent uses the user's intent to
continue recoverable work and asks a focused question when the intended change
is materially ambiguous. `inspect_pr` supplies current branch and commit facts
when needed; restoring the old destination is not a prerequisite.
If the remote PR head has advanced,
an explicit refresh with `prepare_pr` integrates that head and preserves subsequent
guest work. Resolve returned `conflictPaths`, then repeat with
`conflictsResolved: true` and `expectedHeadCommit` set to the returned `headCommit`.
If a file has both staged and unstaged changes, commit its staged changes first;
refresh refuses that case so its index-only version is not lost. The same applies
when you complete a conflicted integration, except for files the integration
itself changed: completing restages those from their working files. The returned review base is the common ancestor of the accepted PR
head and its base, so an older PR head does not make newer base work appear to be
deleted.

The Gateway fetches PR and base commits with the publisher's credentials and
merges them in the host repository with object-level Git. It does not run
repository hooks, fsmonitor, or the workspace's Git configuration, and it reads
the sandbox's Git only to refuse unsafe work. The merged files are then applied to
the host workspace and the sandbox; credentials never enter the sandbox.
Empty directories are not tracked by Git and do not count as unpublished work.

Content acquisition errors identify the failed Git stage and retain a bounded,
redacted native reason. A fetch timeout, failed object inventory, and objects
still missing after a successful fetch are reported separately. A commit-fetch
timeout directs you to a new session in the PR's base project, where Git can reuse
its history, instead of repeating the same full-history download. Successful
commit acquisitions retain `refs/openclaw/fetched/<sha>` in the source repository
so later fetches can advertise the acquired history even before PR preparation
finishes. Content-only hydration does not create these refs.

An interrupted preparation retains the same accepted source for retry while
reconciling the current destination for its review comparison.
If recovery returns `headChanged: true`, it completed that original accepted
head while GitHub has since advanced; repeat preparation to integrate the newer
head. Preparation makes no GitHub writes
and is not a publication receipt.

After preparation, `refresh_base` integrates the PR's target branch into the saved
source. A fresh refresh reads the current target branch ref, even when GitHub's PR
details still name an older base commit. It preserves the accepted PR head,
original branch, and requester permissions.
Finish pending `prepare_pr` conflicts before refreshing the base; finish pending
`refresh_base` conflicts before preparing another head. A retry completes its
already accepted base first, even if the target advances or changes; refresh again
to integrate the newer target. Repeating preparation after base integration retains
the integrated history in the review comparison.

After preparation, ordinary shared publication appends changes to the original
PR's head repository and branch. It preserves the PR number, author, existing
commits, discussion and draft state, including an update that reverts the original
contribution completely. The Gateway rechecks current requester eligibility,
including linked authorship or publisher-PR contribution for guests, repository access, publisher permission
and remote head before pushing. A fork
can use GitHub's maintainer-edit permission without granting the publisher direct
write access to the fork. Publisher credentials remain outside the sandbox.

A remote change not already accepted through preparation or an earlier successful
publication refuses the update and preserves local work until preparation
integrates it. An interrupted push is
reconciled against its original commit and PR before another write; it never
creates a replacement PR. When confirmation is pending, the accepted request
retains its `requestId` and `requested` or `publishing` status. Finish the turn
and await that request's result in the conversation; do not submit another
publication to recover it. Inspecting the remote PR does not settle the
publication receipt. The Gateway's existing recovery continues the original
request and reports its result without starting another agent turn.

Local workspace snapshot staging allows up to ten minutes while Git reports
progress, with a three-minute idle limit. Capture failures identify the staging phase
and the reason, preserve the source index, and suggest what to inspect before
retrying. A large file, scan, or buffered Git output can reach the idle limit
even while Git is working.

After preparation, existing metadata, readiness, fixed re-review and evidence
actions select the original bound PR, including before any new push and when an
older publication exists in the conversation. Read it with `edit` first. Its
result includes `pullRequest` (URL, repository and branch), rather than claiming
that preparation produced a `publication` receipt. For these imported actions,
send the observed `expectedHeadCommit` without `requestId`; receipt-backed actions
still require their publication's `requestId`. Every guest action rechecks the
current linked authorship or publisher-PR contribution and private repository access. Writes also recheck current
head and publisher eligibility; a changed target or authority refuses the action.

Full-write operators can inspect, close or merge the bound original PR through
the same existing actions and head preconditions, without linking the guest's
GitHub identity to their own account. The guest can inspect and close it too,
under the same ownership checks as `edit`. Existing child-session selection and
guest restrictions remain in force. Preparation does not grant merge access,
and an administrator joining does not elevate later guest turns.
Keep the updated Gateway when continuing an imported workspace; older versions
do not understand this association.

Use `github_publish` with `action: "edit"` to change the current session's shared
PR title or description without publishing source. Read the current metadata with
`{ "action": "edit" }`, omitting `expectedHeadCommit`, `title`/`body` and
`expectedTitle`/`expectedBody`. Then send its top-level `headCommit` as
`expectedHeadCommit`, its publication `requestId`, and only the fields to change,
each paired with its observed `expectedTitle`/`expectedBody`. The observed head can
be newer than `publication.headCommit`; editing metadata does not rewrite that
historical receipt. Other receipt-backed actions still require the receipt head.
Keep the attribution, publication marker and footer unchanged in the full body.
Omitted fields stay unchanged. Edit accepts no child-session selector. It never synchronizes, stages, commits or
pushes workspace files, and never changes PR lifecycle state. Closed PRs are read-only.
An unsuccessful later source publication does not hide the existing PR from edit.

To edit an existing PR without importing its source, include `pullRequestUrl` with
`action: "edit"`. Read first, then repeat the same URL with the observed
`expectedHeadCommit` and field preconditions. Do not send `requestId` for an
explicit URL. This target takes precedence over any PR already associated with
the conversation and returns `pullRequest`, not a publication receipt.

The Gateway verifies the current requester's linked authorship, publisher-PR
contribution or authorized maintainer access, repository identity and private
repository access. An
inspection does not grant later authority. GitHub must permit the metadata write;
source branch push permission and branch protection do not govern this operation.
The conversation keeps its current workspace and PR association. After an
uncertain response, read again with `action: "edit"` and the same URL before
retrying, without the old write preconditions.

Stale observed values are rejected. This is not atomic GitHub compare-and-swap:
external edits or pushes can race the PATCH. A head change detected after dispatch
can mean the metadata was applied but confirmation failed. After a lost response,
the Gateway rereads the same PR; already-applied values need no second write.
Before retrying uncertainty, read again with `action: "edit"` and the same
`pullRequestUrl` when explicitly selected, without reusing the previous write
preconditions. Omitted action or `publish` still publishes workspace source; its
title/body are creation-only and do not edit an existing PR.

Guests can mark their own current session's shared draft ready for review with
`github_publish` and `action: "ready"`. First read its state with `action: "edit"`,
then supply that publication's `requestId` and `expectedHeadCommit`. Readiness
changes the draft state without publishing more source or merging the PR. It
accepts no child or arbitrary PR selector. After an uncertain response, read with
`edit` before retrying; an already-ready PR returns its observed state.

To request another ClawSweeper review, use `github_publish` with
`action: "request_review"`. Read the PR with `edit` first, then pass its observed
`headCommit` as `expectedHeadCommit` and any publication `requestId`. To select an
explicitly identified PR, supply the same `pullRequestUrl` on both calls and omit
`requestId`. The Gateway verifies the current requester's linked authorship,
publisher-PR contribution or maintainer authority and repository access. This works without importing source,
binding a workspace, or publishing from the conversation; an explicit URL takes
precedence over its existing PR.

The Gateway posts exactly `@clawsweeper re-review`; comment text, review focus,
other commands, child sessions, and source ref selectors are not accepted.

The result confirms only that the comment was posted and includes its URL.
ClawSweeper decides whether to accept the request and complete the review. Use
`github_read` to inspect feedback. A lost or invalid write response is uncertain:
read existing PR comments before making another request, since the comment may
already exist. The Gateway never retries the comment POST automatically. Closed
or merged PRs reject this operation; publisher credentials remain on the Gateway.

Use `github_publish` with `action: "upload_evidence"` to upload inspected image or
video proof from the current conversation's sandbox workspace to its existing
shared GitHub.com PR. This action is offered only in active sandboxed sessions
that can verify file provenance. Read the PR with `edit`, then supply its
`requestId` and
`expectedHeadCommit`, plus `evidence` containing a workspace-relative `path`, the
inspected lowercase `sha256`, and `sizeBytes`. Inspect and redact the media before
uploading. PNG, JPEG, GIF, WebP, MP4, MOV and WebM files up to 10 MB are supported;
the bytes must match their filename type, digest and size. Absolute paths, remote
URLs, other mounts and arbitrary repository or PR selectors are not accepted.
The Gateway retains the selected publisher credentials and checks the current
creator, role, session, publisher and PR before sending.

An `evidence.status: "uploaded"` result supplies the attachment URL and inspected
byte facts, with `publicAccess: "unverified"`. Use `edit` to include that URL in the
PR body and verify reviewer access afterward; upload acceptance alone does not
establish public accessibility. An `unconfirmed` result can follow an accepted
write whose response was lost or invalid. The Gateway never retries that upload;
reconcile the original attachment before requesting another transfer.
If upload authority changes after the request begins, the denial also warns that
an attachment may already exist.

In the same conversation, including a guest-created sandboxed session, the agent uses `github_publish` with `action: "inspect"` to read the session's completed shared publication and its current GitHub state. After review and required checks, `action: "ready"` marks its draft ready and `action: "merge"` merges it. To close the PR without merging, use `action: "close"` after inspection. Session write access is enough to inspect, mark ready and close your own PR. Merge requires full operator write access, because it lands code on the base branch through the shared publisher. All three writes require the inspected `expectedHeadCommit` and, for a publication receipt, its `requestId`; merge also requires an explicit `mergeMethod` (`merge`, `squash`, or `rebase`). GitHub still enforces repository permissions and merge requirements. These operations do not enable auto-merge or delete the branch, workspace, or conversation.

To act on a PR that this conversation did not publish, such as one from another session or opened outside OpenClaw, pass its `pullRequestUrl` on each `inspect`, `ready`, `merge`, or `close` call, without `requestId` or `publishingSessionKey`. With session write access, the PR must be your own: authored by a linked GitHub account, verified as your contribution, or on a branch a linked account can write. The conversation's workspace and any bound PR stay unchanged. Merge runs through the shared publisher, so full operator write on the Gateway is the trust boundary: grant it only to people who may merge the repositories that account can merge.

Squash landing uses the current PR title read by the merge action as the commit subject, including for a one-commit PR whose original subject differs. Contributor trailers remain in the commit body. Merge and rebase methods retain GitHub's existing commit-message behavior.

For delegated work, the agent must explicitly select the child's `publishingSessionKey`. An authorized person's managed parent conversation receives these PR actions even when its own workspace is ineligible for publication; publishing from that parent remains unavailable. The Gateway verifies that the publishing session belongs to this conversation and binds the operation to its recorded PR. A changed publication or GitHub head requires another inspection and review. If an action's response is interrupted, inspect the same publication before retrying; already-ready, already-merged, or already-closed requests return their observed state without another write. Closing preserves the branch, workspace, and conversation history; it does not reopen a closed PR. Failed checks or unavailable credentials leave the saved work intact.

The tool schema and instructions stay stable across turns, including merging and child selection. For agent tool calls, merge requires the initiating person's current full operator write authority at execution; internal System scopes alone do not grant it. Guest turns retain their own publication, current-PR metadata editing, readiness, inspection, assignment and closing, including after admin participation in the conversation. Each action rechecks the initiating person's current authority at the Gateway. Admin participation does not elevate the session or later guest requests, and publication never grants merge authority. The Gateway keeps the publisher credentials and executes only the requested operation; the agent remains responsible for review, testing, and sequencing the landing request.

The Gateway prepares the shared identity for worker launch in the background when a session requests it, and refreshes observed sessions after GitHub configuration, credential, or workspace changes. Idle session rows do not trigger credential discovery. Worker turns consume the last prepared result without waiting; removing a workspace binding retires its old fact. Worker launch still validates current identity authority before attaching any credential.

The built-in, Codex, and Copilot tool surfaces offer `github_publish` immediately in managed Gateway conversations, independently of that background credential discovery. `github_identity_status` reports the selected account and setup or reconnection needs; it does not grant publication. Standalone local runs, detached runs, and runs with tools disabled do not acquire these managed publication tools. Harness options cannot replace the host's decision, and tool profiles and Gateway authorization still apply.

Publication stages workspace changes with ordinary Git attribute conversion. It preserves unchanged committed file bytes, including existing CRLF line endings, rather than renormalizing unrelated tracked files.

<a id="workflow-and-ci-changes" />

Session-only write access can publish ordinary source changes from the requester's own sessions through the configured shared account. Membership in another session does not grant that publication authority. Changes to GitHub Actions definitions in `.github/workflows/*.yml` or `.github/workflows/*.yaml` require the original requester's full operator write authority. This includes committed edits, deletions, and renames. If an accepted snapshot changes those definitions, publication preserves the saved work and asks a maintainer to publish it, or asks the requester to restore the definitions before requesting publication again. The check compares exact paths, modes, and blobs (including deleted definitions) with the published branch or original pull request base. Unchanged published definitions remain allowed. An update inherited unchanged from the authenticated target branch is also allowed when the published definition still matches their unambiguous common ancestor. Newly authored changes and conflicting resolutions still require full write authority, even when the result matches the target branch. Repository-only checkpoints can inherit target-only workflow updates from a diverged source when the complete source-side commit graph proves a unique common ancestor. Ambiguous ancestry and previously copied workflow contents do not prove a safe merge and still require a maintainer. Each ancestry proof is bounded to 1,000 source-side commits and 32 additional ancestry boundaries; larger or unrelated-root histories also require a maintainer.

This is an OpenClaw requester-permission check, not a GitHub token-scope check. Reconnecting the publisher or granting its token additional scopes does not grant the requester full operator write authority.

This check covers only workflow definition files. Workflows commonly run code from the pull request branch, such as package scripts, local actions under `.github/actions/`, and repository scripts. When the checkout's `origin` is the upstream repository, publication pushes the session branch into that repository, and its `pull_request` workflows run with repository secrets. If people with session-only access publish, point the checkout's `origin` at a fork owned by the shared account. Publication then pushes to the fork and opens a pull request against the parent repository's default branch, and the shared account no longer needs write access upstream for publication. By default, GitHub withholds repository secrets from `pull_request` workflows triggered by forks. That isolation does not hold when a private repository sends secrets to fork pull requests, or for `pull_request_target` workflows that run pull request code; review those workflows separately. Publication creates open pull requests by default, or drafts when explicitly requested. It never merges, approves, or changes the state of an existing pull request. Same-conversation landing requires the shared account to have merge access to the PR's base repository. Protect that base branch with required reviews and checks, without granting the shared account bypass permission. A publication-only account can remain unable to merge.

Local session-owned worktrees can use the same **Publish PR** action in the Control UI. The Gateway derives the managed worktree, repository, branch, base, and head from current session ownership. It never accepts those authority facts from the browser or model. Publication retries use a durable request ID, the recorded commit SHA, remote branch observation, and pull-request lookup by head branch so a Gateway restart or lost response does not create duplicate commits, pushes, or pull requests.

Automatic shared-publication recovery waits one minute after the first failed attempt and two minutes after the second. After three failed attempts, or a failed attempt on a receipt at least one hour old, it stops GitHub effect recovery and marks the receipt failed with an unconfirmed outcome. If that settlement fails, later attempts retry settlement without repeating GitHub effects. Each request has its own cooldown; an unsettled request still prevents later requests from overtaking it in the same worktree. The attempt count, cooldown, and latest diagnostic reset when the Gateway restarts, but receipt age still bounds failed recovery. Recorded effects and saved work are retained.

For a local managed worktree, the next publish call recovers an unfinished publication with a recorded head before accepting a new request. It returns the original request's outcome; later edits require a subsequent publication. Recovery uses the original requester and target. If observation remains unavailable, the refusal preserves the original diagnostic and names the exact `github_publish` readiness call and request ID. Readiness only observes. An operator must inspect the Gateway's publication recovery warning and repair the reported workspace, repository, or publisher access problem before recovery can finish. Publisher accounts are in **Settings → Profile → GitHub accounts**.

During cooldown, publication status includes the remaining wait and the latest failure. Base-fetch failures identify the failed stage and native reason, including timeouts, with bounded, redacted Git diagnostics in status and the recovery warning. Inspect the original branch and PR, repair the reported access, connectivity, or Git-object problem, and let recovery reconcile the existing request. A failed observation does not establish that a push or PR creation failed; do not request a replacement publication to recover it.

Repository-backed cloud publications target the authenticated repository's default
branch (the parent repository for a fork). A continuation keeps its recorded PR
repository and base branch. Source branches, tags, and commits select input, not
the destination. After activation, a background fetch refreshes `origin/main`
without delaying turns or changing the editing index; failures are advisory.

Publication merges the accepted checkpoint with one observed target tip in private
worker Git state. It preserves the saved input and any later editing changes. When
retained history has exactly the checkpoint's tree, the merge uses its original
ancestry. Conflicts preserve the checkpoint and appear in the receipt. Recovery
uses the recorded worker destination or required profile without starting a model
turn; unknown custody is not replaced. Retained compute and runtime reconnects
require normal dispatch admission. If current startup authorization is needed,
retry the same request from the original signed-in account. New requests still
require the exact authoritative disk to be attached for capture; a stored mirror
cannot replace an unknown disk owner.

Retry an unavailable shared request with unchanged content and idempotency key before
any publication commit or external write. Reopening rechecks the original requester,
selected publisher, and current session authority. During recovery, a retry returns
the existing ID without publishing again. Follow it with `readiness`.
After branch rejection, recovery can extend a later managed commit for the same
input, requester, and account only if the recorded commit, remote head, and original
open PR match. It never force-pushes or edits PR metadata. Other branch changes stay
rejected. Recorded or uncertain effects keep their reconciliation rules. API errors
report bounded exit, signal, timeout, and HTTP status, not command output.

During publication, an accepted PR response still completes its owned receipt if the requesting connection closes or publication permission ends. A successful local branch update likewise finishes its matching index transaction while the execution retains workspace ownership. This settlement does not authorize another push or PR creation; unconfirmed outcomes retain their existing recovery or personal-confirmation requirements.

If an update reached an existing PR before that PR closed, recovery recognizes
the accepted commit and the original publication receipt, including after its
branch is deleted or the accepted tree is merged. It settles the same request
against that PR without reopening it or creating a replacement. A
recovered publication result records the accepted update; it does not mean the
PR is still open. Inspect its current state before making a new, explicit
publication request for further work.

Before creating a publication commit or changing the local branch and index, the Gateway verifies that the accepted commit shares Git history with the authenticated pull request base, and that the published branch is absent or an ancestor of the accepted local head. Recreating a local branch or expiring its reflog does not invalidate shared commit history. A failed lookup is not treated as an absent branch. A rebased, behind, or unrelated branch is rejected with recovery guidance before new local publication changes. Recovery of an already-started request-owned index transaction still runs first. The push is conditional on the exact observed remote head or branch absence, so a concurrent branch change is rejected. The broker never rewrites published history or rewrites local history automatically.

To rebase an open PR onto its current base on GitHub, use `github_publish` with
`action: "rebase"` and `pullRequestUrl` to inspect its source branch. Repeat
with the returned `headCommit` as `expectedHeadCommit` to request the update. The
same PR access rules as `inspect_pr` apply: a PR this conversation published, or
one authored by or credited to a linked account, needs only the publisher's write
access to the source branch. For another person's PR, a linked account needs write
access to the source branch. The branch may belong to a fork or a shared
repository. Existing session participation and
branch protections still apply. GitHub rejects a stale head or conflicts; this
action does not upload local changes or merge the PR. A requested rebase is not
proof of completion: read back the PR before reporting the new head.

To refresh an existing PR with local changes, preserve its published history and apply the intended edits on top of the published head. For an imported original PR, preserve local work until its updated source has been explicitly accepted; never create a replacement PR or redirect its publication to another branch. For ordinary session-created PRs, if rewritten history is intentional, use a new session branch and a replacement PR instead. Do not merge the old published history back merely to make a rebased branch pushable.

When a clean worktree's HEAD has an SSH signature and already includes all required contributor trailers, publication pushes that exact commit, even on the first request. It recognizes GitHub's `Co-authored-by:` footers regardless of the local `trailer.separators` setting. It does not add an empty marker commit. Preserving the signature does not verify the signer or grant permission to publish.

If required credit is missing, amend and re-sign an unpublished commit before retrying. If the branch already points at that commit, leave it intact. Add the required trailers in a new signed commit on top of it and retry on the same branch. The follow-up commit can be empty if only the credit changed.

Other commits still need a publication marker and all required contributor trailers for reuse. A `Signed-off-by` trailer alone is not a cryptographic signature. The publisher signs off its own marker only when it changes no files relative to its parent. It does not sign off workspace edits or copy a contributor’s sign-off.

Repository-only checkpoint publication already rejects unchanged published trees as `no_changes` and extends only its recorded published head. It cannot adopt external changes to that branch; publish the intended checkpoint from a new session branch if the recorded head no longer matches. These paths retain their existing retry and provenance contracts. For title/body-only edits, update the PR text directly rather than requesting workspace publication; reusing a PR does not update its text.

Verification proves which account answered the GitHub API request. Status reports the credential kind, access expiry, refresh availability, OAuth scopes, and Git author while distinguishing missing credentials, unverified transport failures, and GitHub rate limiting without returning `gh` diagnostics. Repository-specific grants remain unknown until an exact repository operation succeeds; `/user` does not prove write access.

Removing an agent override or choosing native credentials deletes the associated local refresh record after the config change. Already-running local processes may retain the old profile and its current access token until they exit, restart, or the token expires, while new runs use the updated identity immediately. This local change does not revoke the authorization at GitHub; revoke it separately from the OAuth application's GitHub settings when required.

Control UI GitHub previews, the side reader, and the `github_read` and `github_search` tools use the selected agent's effective managed GitHub identity, including an inherited system identity. An unavailable managed identity produces an actionable error rather than switching to another credential. Without a managed selection, they use an explicit `gateway.controlUi.github.token` service credential if configured. Otherwise, for `github.com`, they use the Gateway's native GitHub identity (shown in Settings as **Shared agent account**): `GH_TOKEN` or `GITHUB_TOKEN`, then the Gateway user's `gh` login (cached for 60 seconds). If no native credential is available or verified, they fall back to anonymous public access. Set `gateway.controlUi.github.host` to match `gateway.github.host` for Enterprise service access; an omitted credential host means `github.com`. Previews remain public-only, and their caches are scoped to the credential and host. Project discovery continues to use the separate service credential. When this SecretRef is explicit, OpenClaw excludes its exact environment or store name from agent execution. A custom name does not clear unrelated `GH_TOKEN` or `GITHUB_TOKEN` values used by native identity; a ref named `GH_TOKEN` or `GITHUB_TOKEN` excludes that exact variable.

If a preview or detail view reports “GitHub request is no longer active,” open it again to retry. This describes the interrupted request, not a change to your GitHub account; reconnecting GitHub is unnecessary.

## Sandbox opt-in

`agents.entries.<id>.tools.github.allowInSandbox` is an optional boolean that
defaults to `false`. Enable it on an agent's managed identity when that agent
needs GitHub access inside its own Docker or Podman sandbox, for example a
release agent on a Gateway where every human role requires sandboxing:

```json5
{
  agents: {
    entries: {
      release: {
        sandbox: { mode: "all", scope: "agent" },
        tools: {
          github: {
            profileId: "ghp_0123456789abcdef0123456789abcdef",
            allowInSandbox: true,
            gitAuthor: { name: "Release Agent", email: "release@example.com" },
          },
        },
      },
    },
  },
}
```

Use the agent's existing generated `profileId`; the example is a placeholder.
This setting is agent-only and is not accepted under global `tools.github`.
Replacing or reconnecting the agent's managed identity preserves this setting;
removing the agent override clears it.
Omitting it or setting it to `false` keeps the existing sandbox behavior:
`GH_CONFIG_DIR` is absent, and `GH_TOKEN` and `GITHUB_TOKEN` are blanked.

With the opt-in, OpenClaw mounts only that agent's selected managed profile
read-only at `/openclaw/github` through the existing sandbox bind plumbing and
sets `GH_CONFIG_DIR` to that container path. Sandboxed exec receives the same
configured Git author and committer metadata as host exec. The launch owner
validates the profile immediately before each exec launch and forwards its
access token privately in the matching `GH_TOKEN` or `GH_ENTERPRISE_TOKEN`
family described above, with the other family and both `GITHUB_TOKEN` and
`GITHUB_ENTERPRISE_TOKEN` cleared. The selected profile's
`GH_HOST` is preserved through the container launch. A missing,
tokenless, or insecure profile refuses execution; it does not fall back to
another identity. The Gateway continues to own credential refresh, and existing
processes retain their launch token.

Enabling or disabling this setting changes the container's mounts. If its sandbox
is already running, use `openclaw sandbox recreate --agent <id>` before retrying;
OpenClaw preserves the running container and refuses to reuse stale mounts.

The sandbox image must include `gh` for GitHub CLI commands, and GitHub requests
still require network access under the sandbox's existing network policy. OpenClaw does not
install a Git credential helper or change Git network authentication; Git uses
the remotes and credential helpers configured inside the sandbox, as it does
on the host. The profile is read-only, so run credential setup or rotation
through the Gateway instead of `gh auth login` inside the sandbox.

Effective `scope: "shared"` refuses identity injection and logs a warning naming
the agent, because that container can serve other agents. Role-required
sandboxes use their effective per-creator isolation and support the opt-in even
when the configured default scope is `"shared"`. Other sandbox backends reject
provisioning when the opt-in is enabled; they do not copy the managed profile to
a remote environment.

Read-only mounting protects the profile from modification, but sandboxed code
can read and use its credentials. Every opted-in agent produces a WARN finding
in `openclaw security audit`. Enable this only for agents whose sandboxed code
is trusted with that account's GitHub access.
