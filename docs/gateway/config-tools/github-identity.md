---
summary: "tools.github: the shared managed GitHub CLI identity, its refresh, and its execution boundaries"
read_when:
  - Giving agents a shared managed `gh` identity instead of native credentials
  - Checking which execution paths receive the launch-bound credential
  - Setting the Git author for agent commits
title: "Configuration — GitHub identity for agent tools"
---

`tools.github` selects the GitHub account that agents use for `gh` commands, GitHub
reads, and **Publish PR**. This page covers how to connect that account, where its
credential goes, and how agents work with issues and pull requests through
`github_publish`.

## `tools.github`

Without `tools.github`, agents use the Gateway's native GitHub login: `GH_TOKEN` or
`GITHUB_TOKEN` from the Gateway process, then the runtime user's `gh` login. The Git
author comes from the agent's workspace.

### Connect an account

Open **Settings → Profile → GitHub accounts**. It shows **My GitHub**, the **Shared
agent account** (`tools.github`), and each agent's account. An administrator can
change the shared account, or give one agent its own account from that agent's row.
**Agents → Tools** shows the selected agent's account read-only.

1. Start the connection and select **Copy code**.
2. Open `https://github.com/login/device`, paste the code, and approve `repo`,
   `workflow`, `read:org`, and `gist`.

To use a fine-grained personal access token, choose **Use a PAT instead**. Neither
method changes the host's own `gh` login or keyring, and neither puts credentials in
config, logs, or transcripts. Managed accounts work with `github.com` only; GitHub
Enterprise needs a native credential for that host.

**My GitHub** is separate. It publishes as you when you choose it, and does not change
agent credentials. See [GitHub connections](/concepts/user-model#github-connections).

### Configuration

The setup flow writes this config. It contains no secrets.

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

| Key              | Description                                                                                          |
| ---------------- | ---------------------------------------------------------------------------------------------------- |
| `profileId`      | Generated ID of the managed account.                                                                 |
| `kind`           | `"oauth"` (optional), or `"app-installation"` for a [GitHub App reader](#session-github-app-reader). |
| `gitAuthor`      | Optional Git author and committer. Default after setup: the account's GitHub noreply identity.       |
| `allowInSandbox` | Agent entries only. Default: `false`. See [Sandbox opt-in](#sandbox-opt-in).                         |
| `app`            | GitHub App settings, with `kind: "app-installation"`.                                                |

`agents.entries.<id>.tools.github` replaces the whole shared setting for that agent.
Omit it to inherit the shared account.

### Check and repair

Settings and `github_identity_status` show the account, credential kind, expiry,
scopes, and Git author. A verified account does not prove access to a given
repository.

| Symptom                                                 | Action                                                                                             |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| **Reconnect required**                                  | The refresh token expired or GitHub rejected it. Reconnect in Settings.                            |
| `configured_unavailable`                                | The managed account is missing or damaged. Reconnect it. OpenClaw never falls back to another one. |
| A command is refused before it starts                   | The same cause. Reconnect or change the account, then retry.                                       |
| Host `gh auth login`, `logout`, or `switch` not visible | Wait up to 60 seconds.                                                                             |
| “GitHub request is no longer active”                    | Open the preview again. You do not need to reconnect GitHub.                                       |

OAuth access tokens last about eight hours, and the Gateway refreshes them. A changed
account applies to new runs; admitted runs and started commands keep the old one,
so a change is not immediate revocation.
Removing an account deletes the local record, not the authorization at GitHub. To
revoke access, also revoke it in the OAuth application's GitHub settings.

### Which executions get the credential

| Execution                                                                    | Credential                                                          |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `exec` with `host=gateway`, including Codex `gateway_exec`                   | Yes, per process.                                                   |
| Codex with a managed account                                                 | Commands run through OpenClaw's `exec`, not the native Codex shell. |
| Docker or Podman sandbox                                                     | Only with the [sandbox opt-in](#sandbox-opt-in).                    |
| Node-host exec and `remote-exec` sessions on paired devices or cloud workers | No. Use `github_publish`.                                           |

For `exec`, OpenClaw sets `GH_CONFIG_DIR`, `GH_HOST`, and one token: `GH_TOKEN` for
`github.com` and `*.ghe.com`, or `GH_ENTERPRISE_TOKEN` for GitHub Enterprise Server.
It clears the other token, `GITHUB_TOKEN`, and `GITHUB_ENTERPRISE_TOKEN`. It does not
change SSH remotes, credential helpers, or other Git network credentials.

On Linux and macOS, `gh` and `git` called through `PATH` in a running command pick up
refreshed tokens. These keep the launch token:

- `$GH_TOKEN` and `$GH_ENTERPRISE_TOKEN` in the shell. For each direct request, get a
  current token with `gh auth token`.
- An absolute path to `gh`, or a nested interactive, `zsh`, or `sh` shell that puts
  another `gh` first. Use `bash -c` or `bash -lc`, or start the command again.
- Windows, sandbox, and cloud worker commands.

<Warning>
A managed account is not a security boundary. A process with unrestricted host
execution under the same OS account can read its files. For isolation, use a sandbox, a
dedicated host, or a dedicated OS user.
</Warning>

### GitHub reads

GitHub previews, the side reader, `github_read`, and `github_search` use the agent's
managed account. If it is unavailable, they return an error. Without a managed
account, they use the first of these:

1. `gateway.controlUi.github.token`, if set.
2. For `github.com`, the Gateway's native login.
3. Anonymous public access.

For Enterprise, set `gateway.controlUi.github.host` to match `gateway.github.host`; an
omitted host means `github.com`. Previews show public content only. Project discovery
always uses `gateway.controlUi.github.token`. OpenClaw hides that SecretRef's variable
from agents, so a ref named `GH_TOKEN` or `GITHUB_TOKEN` also hides that variable.

### Session GitHub App reader

`kind: "app-installation"` selects a GitHub App for session reads. It does not run
agent tools, publish, or give commands a token; use an OAuth or native account for
those. The `app` object takes:

| Key                                    | Description                                              |
| -------------------------------------- | -------------------------------------------------------- |
| `appId`, `installationId`, `accountId` | The App, its installation, and the account.              |
| `repositories`                         | 1–100 exact repositories, each with `id` and `fullName`. |
| `permissions`                          | Token permissions, each `read` or `write`.               |
| `privateKey`                           | Signing key, as a SecretRef or resolved key.             |
| `keyVersion`                           | Version of the signing key.                              |

Each read gets a short-lived token, and a read of one repository gets a token for that
repository only. Agents never receive the signing-key SecretRefs. In Factory GitHub
mode, the person also needs a verified account on the configured Enterprise host, and
there is no fallback to another token.

## Sandbox opt-in

Set `agents.entries.<id>.tools.github.allowInSandbox: true` when an agent needs GitHub
access inside its own Docker or Podman sandbox. The default is `false`:
`GH_CONFIG_DIR` is absent, and `GH_TOKEN` and `GITHUB_TOKEN` are blank.

<Warning>
Sandboxed code can read and use this credential. Enable it only for agents whose
sandboxed code you trust with that account. `openclaw security audit` warns about each
agent that uses it.
</Warning>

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

Use the agent's own `profileId`. The setting is not accepted under global
`tools.github`. Reconnecting the account keeps it; removing the agent override clears
it.

1. Use a sandbox image that includes `gh`, and allow network access to GitHub.
2. If the sandbox is running, run `openclaw sandbox recreate --agent <id>` after each
   change to this setting.
3. Connect and rotate the account through the Gateway. The profile is mounted
   read-only at `/openclaw/github`, so `gh auth login` inside the sandbox does not
   work.

Git itself uses the remotes and credential helpers configured in the sandbox. A
missing or invalid account refuses execution. Running processes keep their launch
token.

An effective `scope: "shared"` refuses the account and logs a warning, because other
agents can use that container. Sandboxes required by a role are per person and support
the opt-in. Other sandbox backends refuse to start with it.

## Work with GitHub through `github_publish`

The Gateway runs `github_publish` with the agent's selected account, so the agent and
its sandbox need no GitHub credentials. The tool is available in managed Gateway
conversations, including sandboxed and `remote-exec` ones, unless a tool policy denies
it. Standalone local runs and detached runs do not have it.

| Action                    | Use                                                                        | Main parameters                                             |
| ------------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `publish` (default)       | Commit accepted work, push the session branch, and create or update a PR.  | `title`, `body`, `draft`, `pullRequestUrl`, `workspacePath` |
| `readiness`               | Check a publication request. Changes nothing.                              | `requestId`                                                 |
| `create_issue`            | File an issue in the conversation's project.                               | `title`, `body`                                             |
| `create_comment`          | Comment on an issue or PR in that project.                                 | `issueNumber`, `body`                                       |
| `inspect_pr`              | Read any PR you may access, by URL.                                        | `pullRequestUrl`                                            |
| `prepare_pr`              | Import an existing PR into the conversation, or take in its newer commits. | `pullRequestUrl`, `conflictsResolved`, `expectedHeadCommit` |
| `refresh_base`            | Merge the PR's current base branch into the workspace.                     | `conflictsResolved`, `baseCommit`                           |
| `rebase`                  | Rebase an open PR on GitHub.                                               | `pullRequestUrl`, `expectedHeadCommit`                      |
| `edit`                    | Read or change a PR's title and description.                               | `title`, `body`, `expectedTitle`, `expectedBody`            |
| `inspect`                 | Read the conversation's published PR and its GitHub state.                 | `pullRequestUrl` or `publishingSessionKey`                  |
| `ready`, `close`, `merge` | Mark a draft ready, close without merging, or merge.                       | `expectedHeadCommit`; `mergeMethod` for `merge`             |
| `add_assignee`            | Add one assignee. Existing assignees stay.                                 | `assignee`, `pullRequestUrl`, `expectedHeadCommit`          |
| `request_review`          | Ask ClawSweeper for another review.                                        | `expectedHeadCommit`                                        |
| `upload_evidence`         | Attach an image or video to the PR.                                        | `evidence`, `expectedHeadCommit`                            |

Three rules apply to every write:

- **Read first.** Send the head you observed as `expectedHeadCommit`. A changed head is
  refused; read again.
- **Name the right target.** For a PR this conversation published, send the
  publication's `requestId`. For a PR selected by `pullRequestUrl`, or imported with
  `prepare_pr`, omit `requestId`. With a `requestId`, `edit` and `ready` take the PR's
  current reviewed head, which can be newer than the publication's `headCommit`; that
  receipt stays unchanged. Other actions need the publication's own `headCommit`.
- **Never repeat an uncertain write.** Read the PR, issue, or thread first. The write
  may have succeeded.

### Who can do what

OpenClaw checks the person who asked, on every action. An administrator who joins a
conversation does not raise a guest's access.

| Person                                 | Can act on                                                                                                                                                                                                                   |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session write access, including guests | PRs this conversation published, and their own PRs: authored by their linked GitHub account, on a branch that account can write, or by the shared account with their account as author, co-author, or committer of a commit. |
| Full operator write (`operator.write`) | Also other people's PRs, without a linked GitHub account. Only these people can merge.                                                                                                                                       |

- Private repositories also need repository access for the linked account.
- To update the shared account's PR from another workspace, your linked account must be
  a verified contributor, or your profile must have published it. Operator write alone
  is not enough.
- A PR that the shared account authored in another conversation is not yours without
  commit credit. Continue in the original conversation, or ask a maintainer. Do not
  use `inspect_pr` to test the shared account's credentials.
- `rebase` also needs the shared account to have write access to the PR's source branch.

<Warning>
Merging runs through the shared account. Give full operator write only to people who
may merge every repository that account can merge.
</Warning>

### File an issue from a project conversation

Ask the agent to file an issue. `create_issue` posts to the conversation's registered
GitHub project and returns the issue URL. Guests can use it from their own conversation
in a public project. The agent cannot choose another repository.

If the conversation is archived, unarchive it or use another active conversation in
the same project. If the repository is not registered, ask an administrator to
[register the repository](/web/control-ui/sessions-and-sidebar#register-an-existing-repository),
then open a conversation in that project.

`create_comment` posts a top-level comment (Markdown `body`) in the same repository
without a separate approval.

### Publish a pull request

Ask the agent to publish, or use **Publish PR** in the Control UI. OpenClaw commits the
remaining changes, pushes the session branch, and creates or reuses a PR. New PRs are
open; set `draft: true` for a draft. An update keeps the PR's current state.

- A missing `title` or `body` comes from the branch's first commit. A branch without
  commits is titled `Publish <branch>`. `title` and `body` apply only to a new PR; use
  `edit` later.
- To update a specific PR, send `pullRequestUrl`, and `workspacePath` for the workspace
  with your commits. The work must include the current PR head. OpenClaw never creates
  a replacement PR.
- Repository-backed cloud sessions target the default branch, or the parent
  repository's default branch for a fork. A continued PR keeps its base.
- An accepted request has status `requested` or `publishing`. Keep its `requestId`,
  finish the turn, and wait for the result in the conversation. Clients
  subscribed to session messages get a `session.message` event. The result does not
  start another agent turn, so arrange a follow-up for review, CI repair, or merging.
- OpenClaw never force-pushes. A branch that was rebased, is behind, or is unrelated is
  refused. Apply your edits on top of the published head. If you rewrote history on
  purpose, use a new session branch and PR.
- `no_changes` means the published tree already matches.

**Commit credit and signatures.** An SSH-signed HEAD in a clean worktree is pushed
unchanged when it has all required `Co-authored-by:` trailers. If credit is missing, amend and
sign the commit again. If the branch is already published, add a new signed commit with
the trailers instead; it can be empty.

### Continue an existing PR

`prepare_pr` imports a PR so that later publications append to its original branch. It
needs a writable managed, Docker, or Podman sandbox. It is not offered in sessions that
run directly on the host.

1. Call `prepare_pr` with `pullRequestUrl`. A conversation without a project moves to a
   new workspace for the PR; earlier files stay readable.
2. If the result has `conflictPaths`, resolve them. Repeat with
   `conflictsResolved: true` and `expectedHeadCommit` set to the returned `headCommit`.
3. If it has `headChanged: true`, repeat to take in the newer commits.
4. Edit, test, and publish.

Preparation keeps your work and refuses when:

| Refusal                                                         | Action                                    |
| --------------------------------------------------------------- | ----------------------------------------- |
| Uncommitted, untracked, or unpublished work                     | Keep or finish it separately first.       |
| Queued input, background commands, child sessions, or terminals | Finish them, then retry.                  |
| A file has both staged and unstaged changes                     | Commit the staged changes first.          |
| The project does not match the PR's repositories                | Start a session in the matching project.  |
| The commit fetch timed out                                      | Start a session in the PR's base project. |

If someone else pushed to the PR, publication refuses to overwrite their commits. Call
`prepare_pr` again to merge them.

To take in a newer base branch, call `refresh_base`. Resolve any conflicts, then repeat
with `conflictsResolved: true` and the returned `baseCommit`. Finish one conflicted
operation before you start the other.

To rebase on GitHub instead, call `rebase` once to read the PR, then again with the
returned `headCommit` as `expectedHeadCommit`. It uploads no local changes. Read the PR
back to confirm the new head.

Do not downgrade the Gateway while you work on an imported PR; older versions do not
recognize it.

### Edit a pull request

1. Call `edit` with only `pullRequestUrl`, or with no target for the conversation's PR.
2. Call it again with the returned `headCommit` as `expectedHeadCommit`, the new
   `title` or `body`, and the values you read as `expectedTitle` or `expectedBody`.

Keep the attribution, marker, and footer in the body. `edit` never pushes files or
changes PR state, and closed PRs are read-only. It is not atomic: another edit on GitHub
can still race it.

### Add a pull request assignee

Inspect the open PR, then call `add_assignee` with the same `pullRequestUrl`, its
`expectedHeadCommit`, and one GitHub login in `assignee`. If GitHub does not confirm the
assignment, check the PR and the shared account's permissions before you retry.

### Request a review and upload evidence

`request_review` posts exactly `@clawsweeper re-review` and returns the comment URL. It
does not confirm that a review was accepted. Use `github_read` to read feedback. Closed
and merged PRs are refused.

`upload_evidence` attaches proof from the sandbox workspace to a shared `github.com` PR.
It works only in sandboxed sessions. `evidence` takes a workspace-relative `path`, the
lowercase `sha256`, and `sizeBytes`. PNG, JPEG, GIF, WebP, MP4, MOV, and WebM files up to
10 MB are supported.

1. Inspect and redact the file, then upload it.
2. On `evidence.status: "uploaded"`, add the returned URL to the PR body with `edit`.
3. Check that reviewers can open it; the result has `publicAccess: "unverified"`.

After `unconfirmed`, look for the attachment before you upload again.

### Review and merge

1. Call `inspect` and check the review and required checks.
2. Call `ready` for a draft.
3. Call `merge` with `expectedHeadCommit` and `mergeMethod` (`merge`, `squash`, or
   `rebase`), or `close` to close without merging.

GitHub enforces its own permissions and merge requirements. These actions do not enable
auto-merge or delete the branch, workspace, or conversation. A squash merge uses the
current PR title as its subject and keeps contributor trailers.

For a PR from a child session, the parent conversation sends `publishingSessionKey`. For
a PR this conversation did not publish, send `pullRequestUrl` on each call, without
`requestId` or `publishingSessionKey`.

### Recover a publication

Do not submit a replacement for a failed or unconfirmed request: the push or PR may have
succeeded.

1. Call `readiness` with the `requestId`. It shows the last failure and any wait time.
2. Inspect the branch and PR on GitHub.
3. Fix the reported access, network, or repository problem. The Gateway log has the
   recovery warning, and accounts are in **Settings → Profile → GitHub accounts**.
4. Let recovery finish the original request. A publish call in the same worktree
   recovers an unfinished one before it accepts new work.

Automatic recovery waits one minute after the first failure and two minutes after the
second. It stops after three failures, or after one failure for a request at least one
hour old, and marks the request failed with an unconfirmed outcome. Saved work is kept.
If the PR closed after it received the update, recovery reports the update as published;
check the PR's state.

If the shared request was unavailable before anything was pushed, retry it with the same
content and idempotency key from the original account. For cloud sessions, the execution
account must be able to read the source and target repositories. For personal requests,
see [Publish with your account](/concepts/user-model#publish-with-your-account).

Saving a large workspace can take up to ten minutes, with a three-minute limit without
progress. The error names the stage and what to check.

### Workflow and CI changes

A person with session-only write access can publish ordinary changes from their own
sessions. Changes to `.github/workflows/*.yml` or `.github/workflows/*.yaml`, including
deletions and renames, need full operator write. Otherwise publication keeps the work and
asks for a maintainer, or for the files to be restored. Workflow updates inherited
unchanged from the target branch are allowed when their history is clear. Reconnecting
the GitHub account or adding token scopes does not change this check.

<Warning>
This check covers only workflow definition files. Workflows often run code from the PR
branch, such as package scripts, `.github/actions/`, and repository scripts. When
`origin` is the upstream repository, `pull_request` workflows run that code with
repository secrets.
</Warning>

If people with session-only access publish:

- Point the checkout's `origin` at a fork owned by the shared account. PRs then open
  against the parent repository, and the account needs no write access upstream. By
  default, GitHub withholds secrets from `pull_request` workflows triggered by forks.
- Review private repositories that send secrets to fork PRs, and `pull_request_target`
  workflows that run PR code. The fork does not protect those.
- Protect the base branch with required reviews and checks, and do not let the shared
  account bypass them. The account needs merge access only if agents merge.
