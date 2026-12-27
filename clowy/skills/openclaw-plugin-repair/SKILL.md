---
name: openclaw-plugin-repair
description: When OpenClaw plugin records, migrations, or local plugin installs need repair or registration, inspect state, use supported CLI paths, and verify safely.
---

# OpenClaw plugin repair

1. Inspect before retrying any interrupted repair, because a completed systemd run or active Gateway changes what is safe to repeat.

   ```bash
   OC=/home/brain/.local/node-v24.22.1-linux-x64/bin/openclaw
   systemctl --user list-units --all 'openclaw*repair*' --no-pager
   "$OC" update status --json
   "$OC" gateway status --deep
   "$OC" plugins inspect <plugin-id>
   ```

   Retry only if no repair process is active and the status shows unfinished work.

2. Read the repair command help before invoking it, because repair flags and restart behavior are version-specific.

   ```bash
   "$OC" update repair --help
   ```

3. Back up the OpenClaw configuration and preserve the plugin directory before changing plugin state, because a local plugin may have no recoverable registry owner.
   Keep the original directory intact and use a timestamped copy for path or packaging fixes; never edit the OpenClaw registry SQLite database directly.

4. Run repair outside the Gateway process tree with the no-restart option, because a self-restarting Gateway can interrupt its own repair.
   Use a one-shot systemd user service with the absolute OpenClaw path and the command confirmed by help:

   ```bash
   systemd-run --user --unit=openclaw-plugin-repair --wait --collect \
     "$OC" update repair --no-restart --json
   ```

   Treat exit status 0 as completion of the repair attempt, not proof that every plugin migration succeeded.

5. For a local plugin whose dependency path is stale, correct only the path in the preserved working copy and keep the fallback copy, because changing unrelated plugin code or deleting the original destroys rollback.
   Verify the referenced binary exists before restarting anything:

   ```bash
   test -x /path/to/plugin/node_modules/.bin/bw
   readlink -f /path/to/plugin/node_modules/openclaw
   ```

6. Before enabling a disabled plugin, inspect its allowlist and config entry; use the supported CLI only after establishing its prerequisites, because a failed generic enable result does not justify manual config edits or an immediate retry. Verify configuration, Gateway health, plugin loading, and remaining migration state separately, because a healthy Gateway can coexist with an unregistered plugin warning. When diagnosing a missing manifest contract, distinguish valid manifest metadata from the plugin's actual runtime API and inspect the active registry record; do not infer that changing an owner-kind field creates a secret-input contract or capability lifecycle.

   ```bash
   "$OC" config validate
   "$OC" gateway status --deep
   "$OC" plugins inspect <plugin-id>
   "$OC" update status --json
   ```

   For a packaged local candidate, first confirm its Git tree matches the intended PR/ref, then run the project build and `plugins validate --root <plugin-root> --entry <entry-file> --json` plus `plugins lint --root <plugin-root> --json`, because local validation only applies to the exact reviewed source; distinguish dependency compatibility warnings from plugin-specific errors. For a runtime reload, confirm its success result and then verify the expected tool is actually exposed before invoking it, because a loaded artifact may not yet be reflected in the current turn's tool catalog; if it is absent, do not claim runtime availability or repeat the reload, and report the check as pending refresh. A running agent turn pins its admitted plugin generation: CLI enable/reload from that turn fails with "admitted work did not settle" or "waiting inside the same turn cannot make progress", and a Gateway restart alone may leave the turn on the old generation. Use the `plugins` tool with `action: reloadAndResume` instead; it ends the turn, drains, reloads, and resumes the conversation with the result. Verify the new generation actually runs the change (e.g., its log line appears), not just that tools are listed. In `defineToolPlugin`, a tool's `factory` runs at tool assembly, not at plugin registration: a background service registered there via `api.registerService` may never get `start()` called when registration happens after the service-start phase. Start the background work directly in the factory (idempotently) and keep `registerService` for lifecycle stop; confirm startup via the plugin's own log output before testing end to end. When exposed, call the plugin's health check plus one relevant read-only operation; require config validity, an active Gateway, and connectivity, and report `record-missing`, missing owner, or pending migrations as unresolved.

7. Record the outcome in the relevant Obsidian infrastructure and plugin notes without secrets, because reproducibility and rollback matter more than a clean-looking status.
   Summarize context, evidence, assumptions, decision, implementation, verification, and open tasks; include backup and fallback paths but never credentials, tokens, or SecretRef values.

8. For a validated local plugin that needs registration without activation, use the supported CLI link-install with its no-enable option, then inspect plugin status and source path; do not infer runtime readiness from installation or tool metadata, because allowlisting and secrets may still be missing. Avoid force flags unless the CLI's trust warning is understood and the local source has been reviewed.

9. Prefer the plugin author's supported installation or migration source for the final warning cleanup, because local hand-edited copies cannot establish trustworthy registry provenance.
