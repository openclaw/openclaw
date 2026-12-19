# Workflow audit policy bundle

Workflow Sanity, the default pre-commit stage and `pnpm check:workflows` still use
upstream actionlint. To try the derivative in a **trusted developer checkout**:

```sh
pre-commit run --hook-stage manual actionlint-workflow-audit --all-files
```

When editing `.github/actionlint.yaml` or `.github/actionlint.yml`, run from the
checkout containing the edit, but take the hook and its baseline config from a
separate, independently trusted clean checkout containing the matching policy:

```sh
export WORKFLOW_AUDIT_POLICY=/absolute/path/to/trusted-policy-checkout
pre-commit run --config "$WORKFLOW_AUDIT_POLICY/.pre-commit-config.yaml" \
  --hook-stage manual actionlint-workflow-audit --all-files
```

The hook authenticates the launcher before executing it. The launcher checks the
manifest, parser patch, baseline config, executable, ShellCheck archive and
Pyflakes wheel. The manual check requires both external linters: Python steps
are analyzed, not executed, using the hook's isolated Python and the verified
wheel. Stock Workflow Sanity does not provision Pyflakes.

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
