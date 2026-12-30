---
summary: "tools.github: the shared managed GitHub CLI identity, its refresh, and its execution boundaries"
read_when:
  - Giving agents a shared managed `gh` identity instead of native credentials
  - Checking which execution paths receive the launch-bound credential
  - Setting the Git author for agent commits
title: "Configuration — GitHub identity for agent tools"
---

`tools.github` sets the GitHub account that agents use for `gh` commands, GitHub
reads, and **Publish PR**.

## `tools.github`

Without `tools.github`, agents use the Gateway's native GitHub login: `GH_TOKEN` or
`GITHUB_TOKEN` from the Gateway process, then the runtime user's `gh` login. The Git
author comes from the agent's workspace.

### Connect an account

Open **Settings → Profile → GitHub accounts**. An administrator can change the
**Shared agent account** (`tools.github`), or give one agent its own account from that
agent's row.

1. Start the connection and select **Copy code**.
2. Open `https://github.com/login/device`, paste the code, and approve `repo`,
   `workflow`, `read:org`, and `gist`.

To use a fine-grained personal access token, choose **Use a PAT instead**. Neither
method changes the host's own `gh` login. Managed accounts work with `github.com`
only. GitHub Enterprise needs a native login for that host.

**My GitHub** is separate. It lets you publish as yourself. See
[GitHub connections](/concepts/user-model#github-connections).

### Configuration

Setup writes this config. It contains no secrets.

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

Settings and `github_identity_status` show the account, expiry, scopes, and Git
author. They do not show whether the account can access a given repository.

| Symptom                                                 | Action                                                                                             |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| **Reconnect required**                                  | The refresh token expired or GitHub rejected it. Reconnect in Settings.                            |
| `configured_unavailable`                                | The managed account is missing or damaged. Reconnect it. OpenClaw never falls back to another one. |
| A command is refused before it starts                   | The same cause. Reconnect or change the account, then retry.                                       |
| Host `gh auth login`, `logout`, or `switch` not visible | Wait up to 60 seconds.                                                                             |
| “GitHub request is no longer active”                    | Open the preview again. You do not need to reconnect GitHub.                                       |

OAuth access tokens refresh automatically. A changed account applies to new runs.
Work that is already running keeps the old one.

Removing an account in OpenClaw does not revoke it at GitHub. To revoke access, also
revoke the OAuth application in GitHub's settings.

### Which executions get the credential

| Execution                                                                    | Credential                                                          |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `exec` with `host=gateway`, including Codex `gateway_exec`                   | Yes, per process.                                                   |
| Codex with a managed account                                                 | Commands run through OpenClaw's `exec`, not the native Codex shell. |
| Docker or Podman sandbox                                                     | Only with the [sandbox opt-in](#sandbox-opt-in).                    |
| Node-host exec and `remote-exec` sessions on paired devices or cloud workers | No. Use `github_publish`.                                           |

For `exec`, OpenClaw sets `GH_CONFIG_DIR`, `GH_HOST`, and one token: `GH_TOKEN` for
`github.com` and `*.ghe.com`, or `GH_ENTERPRISE_TOKEN` for GitHub Enterprise Server.
It clears the other one, `GITHUB_TOKEN`, and `GITHUB_ENTERPRISE_TOKEN`. It does not change SSH remotes or Git
credential helpers.

On Linux and macOS, `gh` and `git` pick up refreshed tokens in a long-running command.
If a direct request with `$GH_TOKEN` starts to fail, get a current token with
`gh auth token`. In a nested `zsh` or `sh` shell, on Windows, and in a sandbox or cloud
worker, start the command again.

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

For Enterprise, set `gateway.controlUi.github.host` to match `gateway.github.host`.
Previews show public content only. Project discovery always uses
`gateway.controlUi.github.token`. If that SecretRef is named `GH_TOKEN` or
`GITHUB_TOKEN`, agents cannot see that variable.

### Session GitHub App reader

`kind: "app-installation"` selects a GitHub App for session reads only. It cannot run
agent tools or publish. Use an OAuth or native account for those. The `app` object
takes:

| Key                                    | Description                                              |
| -------------------------------------- | -------------------------------------------------------- |
| `appId`, `installationId`, `accountId` | The App, its installation, and the account.              |
| `repositories`                         | 1–100 exact repositories, each with `id` and `fullName`. |
| `permissions`                          | Token permissions, each `read` or `write`.               |
| `privateKey`                           | Signing key, as a SecretRef or resolved key.             |
| `keyVersion`                           | Version of the signing key.                              |

Agents never receive the signing key. In Factory GitHub mode, the person also needs a
verified account on the configured Enterprise host.

## Sandbox opt-in

Set `agents.entries.<id>.tools.github.allowInSandbox: true` when an agent needs GitHub
access inside its own Docker or Podman sandbox. The default is `false`.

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
`tools.github`.

1. Use a sandbox image that includes `gh`, and allow network access to GitHub.
2. If the sandbox is running, run `openclaw sandbox recreate --agent <id>` after each
   change to this setting.
3. Connect and change the account in the Gateway. `gh auth login` inside the sandbox
   does not work.

Git uses the remotes and credential helpers configured in the sandbox.

`scope: "shared"` does not get the account, because other agents can use that
container. Other sandbox backends refuse to start with this setting.

## Work with GitHub through `github_publish`

The Gateway runs `github_publish` with the agent's account, so the agent and its
sandbox need no GitHub credentials. It works in managed Gateway conversations,
including sandboxed and remote ones. Standalone local runs and detached runs do not
have it.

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
  `prepare_pr`, omit `requestId`. With a `requestId`, actions other than `edit` need the
  publication's own `headCommit`.
- **Never repeat an uncertain write.** Read the PR, issue, or thread first. The write
  may have succeeded.

### Call actions from a Gateway client

- `sessions.github.publish` needs `operator.sessions.write`, `sessionKey` and `idempotencyKey`.
  You can supply `title`, `body`, `draft` and a publisher `selection`. To update a named PR from
  the session checkout, use shared publication and pass `pullRequestUrl`. Omit `workspacePath`.
- `sessions.github.readiness` checks the latest shared publication for `sessionKey`. Pass
  `requestId` to check a specific request. Use `operator.read` or, where authorized,
  `operator.sessions.read`.
- `sessions.github.action` runs the other actions. It takes `sessionKey`, `action`, and the
  parameters above. `merge` needs `operator.write`. The rest need `operator.sessions.write`.

All three accept an optional `agentId` matching the session. To change a title or description,
follow [Edit a pull request](#edit-a-pull-request).

Clients cannot use `create_comment`, `rebase`, `prepare_pr`, `refresh_base`, or `upload_evidence`.
Only the conversation's agent can, with `github_publish`.

### Who can do what

OpenClaw checks the person who asked, on every action. If an administrator joins a
conversation, a guest's access does not change.

| Person                                 | Can act on                                                                                                                                                                                                                   |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session write access, including guests | PRs this conversation published, and their own PRs: authored by their linked GitHub account, on a branch that account can write, or by the shared account with their account as author, co-author, or committer of a commit. |
| Full operator write (`operator.write`) | Also other people's PRs, without a linked GitHub account. Only these people can merge.                                                                                                                                       |

- Private repositories also need repository access for the linked account.
- To update the shared account's PR from another workspace, your linked account must be
  a verified contributor, or you must have published it.
- A PR that the shared account opened in another conversation is not yours without
  commit credit. Continue in that conversation, or ask a maintainer.
- `rebase` also needs the shared account to have write access to the PR's branch.

<Warning>
Merging runs through the shared account. Give full operator write only to people who
may merge every repository that account can merge.
</Warning>

### File an issue from a project conversation

Ask the agent to file an issue. `create_issue` posts to the conversation's GitHub
project and returns the URL. Guests can use it from their own conversation in a public
project. The agent cannot choose another repository.

If the conversation is archived, unarchive it. If the repository is not registered, ask
an administrator to
[register it](/web/control-ui/sessions-and-sidebar#register-an-existing-repository),
then open a conversation in that project.

`create_comment` posts a comment in the same repository without asking for approval.

### Publish a pull request

Ask the agent to publish, or use **Publish PR** in the Control UI. OpenClaw commits the
remaining changes, pushes the session branch, and creates or updates a PR. New PRs are
ready for review unless you set `draft: true`.

- Without a `title` or `body`, a new PR uses the branch's first commit. To change them
  later, use `edit`.
- To update a specific PR, pass `pullRequestUrl`. Only an agent can also pass `workspacePath`
  to publish local commits. The work must include the PR's current head.
- Cloud sessions target the default branch, or the parent repository's default branch
  for a fork.
- A status of `requested` or `publishing` means the request was accepted. Keep its
  `requestId` and wait for the result in the conversation. Clients get a
  `session.message` event. The result does not start another agent turn, so ask for any
  follow-up yourself.
- OpenClaw never force-pushes. It refuses a branch that was rebased or is behind. Apply
  your edits on top of the published head, or use a new session branch and PR.
- `no_changes` means the published files already match.

**Commit credit and signatures.** A signed commit is pushed unchanged when it has all
required `Co-authored-by:` trailers. If credit is missing, amend and sign it again. If
the branch is already published, add a new signed commit with the trailers.

### Continue an existing PR

`prepare_pr` imports a PR so that you can add commits to its branch. It needs a writable
managed, Docker, or Podman sandbox.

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

If someone else pushed to the PR, call `prepare_pr` again to merge their commits.

To merge a newer base branch, call `refresh_base`. Resolve any conflicts, then repeat
with `conflictsResolved: true` and the returned `baseCommit`.

To rebase on GitHub instead, call `rebase` to read the PR, then again with the returned
`headCommit` as `expectedHeadCommit`. It uploads no local changes.

Do not downgrade the Gateway while you work on an imported PR.

### Edit a pull request

1. Call `edit` with only `pullRequestUrl`, or with no target for the conversation's PR.
2. Call it again with the returned `headCommit` as `expectedHeadCommit`, the new
   `title` or `body`, and the values you read as `expectedTitle` or `expectedBody`.
   For a shared publication, pass the returned `publication.requestId` as `requestId`.
   Omit `requestId` when targeting a PR by URL or worktree association. If you used
   `pullRequestUrl`, send it again.

Keep the attribution, marker, and footer in the body. Closed PRs are read-only. If
someone edits the PR on GitHub at the same time, one edit can overwrite the other.

### Add a pull request assignee

Inspect the open PR, then call `add_assignee` with its `pullRequestUrl`,
`expectedHeadCommit`, and one GitHub login in `assignee`. If the assignment does not
appear, check the shared account's permissions.

### Request a review and upload evidence

`request_review` posts `@clawsweeper re-review` on an open PR and returns the comment
URL. Read the feedback with `github_read`.

`upload_evidence` attaches a file from the sandbox workspace to a shared `github.com`
PR. It works only in sandboxed sessions. `evidence` takes a workspace-relative `path`,
the lowercase `sha256`, and `sizeBytes`. PNG, JPEG, GIF, WebP, MP4, MOV, and WebM files
up to 10 MB are supported.

1. Inspect and redact the file, then upload it.
2. On `evidence.status: "uploaded"`, add the returned URL to the PR body with `edit`.
3. Check that reviewers can open it; the result has `publicAccess: "unverified"`.

After `unconfirmed`, look for the attachment before you upload again.

### Review and merge

1. Call `inspect` and check the review and required checks.
2. Call `ready` for a draft.
3. Call `merge` with `expectedHeadCommit` and `mergeMethod` (`merge`, `squash`, or
   `rebase`), or `close` to close without merging.

GitHub's own permissions and merge rules apply. Merging does not delete the branch or
the conversation.

For a PR from a child session, the parent conversation sends `publishingSessionKey`. For
a PR this conversation did not publish, send `pullRequestUrl` on each call, without
`requestId` or `publishingSessionKey`.

### Recover a publication

Do not submit a replacement for a failed or unconfirmed request: the push or PR may have
succeeded.

1. Call `github_publish` with `action: "readiness"` and the original `requestId`. Without the ID,
   you may see a newer request. From a Gateway client, pass `sessionKey` and the original `requestId`
   to `sessions.github.readiness` for a shared publication or `sessions.github.status` for a personal one.
2. Inspect the branch and PR on GitHub.
3. Fix the reported access, network, or repository problem. The Gateway log has the
   recovery warning, and accounts are in **Settings → Profile → GitHub accounts**.
4. Let OpenClaw finish the original request. It retries up to three times, then marks
   the request failed. Your work is kept, but the push or PR may still have succeeded, so
   check GitHub.

If the request failed before anything was pushed, retry it with the same content and
idempotency key from the original account. For personal requests, see
[Publish with your account](/concepts/user-model#publish-with-your-account).

### Workflow and CI changes

People with session-only write access can publish ordinary changes. Changes to
`.github/workflows/*.yml` or `.github/workflows/*.yaml`, including deletions and
renames, need full operator write. Otherwise OpenClaw keeps the work and asks for a
maintainer. Reconnecting the GitHub account does not change this.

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
