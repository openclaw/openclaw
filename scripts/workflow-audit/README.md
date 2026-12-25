# Workflow audit policy bundle

Workflow Sanity, the default pre-commit stage and `pnpm check:workflows` still use
upstream actionlint. To try the derivative in a **trusted developer checkout**:

```sh
pre-commit run --hook-stage manual actionlint-workflow-audit --all-files
```

By default the hook reads `.github/actionlint.yaml` from the local
`origin/main` ref, not from the working tree. Fetch trusted `origin/main` before
running if you need its latest policy. To check a proposed config change with
a specific trusted revision, run from the checkout containing the edit and
select a separate, independently trusted clean checkout at that revision:

```sh
export WORKFLOW_AUDIT_POLICY=/absolute/path/to/trusted-policy-checkout
pre-commit run --config "$WORKFLOW_AUDIT_POLICY/.pre-commit-config.yaml" \
  --hook-stage manual actionlint-workflow-audit --all-files
```

With `WORKFLOW_AUDIT_POLICY` set, the hook uses the selected checkout's
committed `HEAD` config. Proposed config files are checked for validity but do
not set the scan policy. The hook authenticates the launcher, which verifies
the manifest, parser patch, executable, ShellCheck archive and Pyflakes wheel.
The manual scan reports ShellCheck diagnostics even when the stock path policy
ignores them. Python steps are analyzed, not executed. Stock Workflow Sanity
does not provision Pyflakes.

The first run needs network access to build or download the pinned tools unless
they have already been provisioned. For a disconnected run, provide the verified
`openclaw-actionlint` (on Windows, `openclaw-actionlint.exe`), the platform's
ShellCheck archive and the Pyflakes wheel in the absolute directory named by
`OPENCLAW_WORKFLOW_TOOLS`, or use a previously primed private developer cache.
See `manifest.json` for names and digests. Explicit tool inputs that fail
verification do not fall back to the cache.

This manual hook does not authorize a CI receiver or a fork checkout to supply
policy or executable code. Receiver adoption must select the manual hook
explicitly using policy from an independently trusted exact base.
