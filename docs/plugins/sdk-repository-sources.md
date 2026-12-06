---
summary: "Plugin repository discovery and managed local checkout"
title: "Repository sources"
read_when:
  - Adding a repository host integration through a plugin
  - Preparing plugin repository sources for local sessions
---

# Repository sources

A repository plugin contributes discovery metadata and registers a source through
`api.registerRepositorySource(source)`. Import `RepositorySourceV1` and
`RepositorySourceGitRunner` from `openclaw/plugin-sdk/repository-sources`.

The manifest declares the local contribution ID and an advertised Gateway search
method:

```json
{
  "repositorySources": [
    {
      "id": "repositories",
      "label": "Example Forge",
      "searchMethod": "example.repositories.search"
    }
  ]
}
```

Register that method on the same plugin using `api.registerGatewayMethod` with
`scope: "operator.read"`. New Session only advertises a contribution that has both
an active transport registration and its own registered search method. Its result follows the
existing remote-project search shape: `projects` contains repository names,
clone/web URLs, visibility, and optional description/default branch; `credential`
describes availability without returning a credential. Discovery is backend
metadata and does not require a plugin browser module or custom UI enablement.
Give search handlers a deadline: a superseded browser query can ignore the result,
but does not cancel an RPC that has already been sent.

## Local checkout contract

The picker lists plugin sources alongside native GitHub search. Selecting a plugin
result sends its qualified `pluginId/contributionId` as `sessions.create.repositorySource`
with `projectGitUrl` only. OpenClaw rejects an explicit source that is disabled, withdrawn,
or does not accept the URL. It never falls back to another plugin or GitHub. Plugin
sources run on the Gateway; cloud placement is not supported.

Register one `RepositorySourceV1` object. The source supplies:

- `id`: the local contribution ID declared in the manifest.
- `resolve(url)`: admit and normalize a supported URL. Return the canonical URL, name,
  and optional display identity and host, or `undefined` to reject it.
- `clone({ url, target }, git)`: clone the admitted remote into the supplied staging target.
- `resolveBase({ url, ref }, git)`: hydrate a missing branch, tag, or full commit and return
  `{ commit, ref }`. With no ref, observe the remote default, including renamed default
  branches, and return `origin/<branch>` as the ref.

Use the supplied `git(args, { errorMessage, input? })` for each Git command. It runs in the
host-selected directory with checkout leases, cancellation, process cleanup, and a bounded
execution environment applied. Do not retain the runner after the callback returns. Keep
credentials and remote policy with the source. OpenClaw owns clone registration, worktree
allocation, and commit pinning; it verifies the returned commit locally and reuses the pin
on retry. A settled clone failure cleans its staging directory; uncertain process cleanup
leaves the attempt isolated and never promotes its checkout.

Native GitHub sessions and existing plugin configurations do not change. See the bundled
[GitLab plugin](/plugins/gitlab) for an example.
