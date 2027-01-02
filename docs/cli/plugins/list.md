---
summary: "`plugins list` output and options, `plugins.allow` warnings, and the plugin index"
title: "List installed plugins"
read_when:
  - You want to check whether a plugin is installed, enabled, and discoverable
  - You are debugging a `plugins.allow` warning or the persisted plugin index
---

See which plugins are installed and enabled.

## List

```bash
openclaw plugins list
openclaw plugins list --enabled
openclaw plugins list --verbose
openclaw plugins list --json
```

<ParamField path="--enabled" type="boolean">
  Show only enabled plugins.
</ParamField>
<ParamField path="--verbose" type="boolean">
  Show details for each plugin: format, source, origin, version, and activation.
</ParamField>
<ParamField path="--json" type="boolean">
  Machine-readable inventory with registry diagnostics. `runtimeChecked: false` means registration has not been checked, even when a plugin's inventory `status` is `loaded`. `dependencyStatus` shows whether the plugin's npm dependencies are present.
</ParamField>

This shows installed state, not what the running Gateway has loaded. For that, use
[`plugins inspect <id> --runtime`](/cli/plugins/inspect-and-diagnose#inspect). After you edit plugin
code, run [`plugins reload <id>`](/cli/plugins/uninstall-and-update#reload).

The trust column shows where a plugin came from. It does not mean that the code is safe.

### `plugins.allow` is empty

If startup logs `plugins.allow is empty; discovered non-bundled plugins may auto-load: ...`, check the
listed plugins with `openclaw plugins inspect <id>`. Then copy the ids you trust into `plugins.allow` in
`openclaw.json`. The warning often includes a snippet to paste.

If a plugin has no record of where it was installed from, add its id to `plugins.allow` or reinstall it
from a trusted source.

### A hook does not run

1. Run `openclaw plugins inspect <id> --runtime --json` to see the registered hooks.
2. Run `openclaw gateway status --deep --require-rpc` to confirm that you reach the right Gateway and config.
3. For a plugin with only hooks, check its [hook startup intent](/tools/plugin#plugin-hooks).
4. For a non-bundled plugin that reads conversations, set `plugins.entries.<id>.hooks.allowConversationAccess=true`. These hooks need it: `before_model_resolve`, `agent_turn_prepare`, `before_prompt_build`, `before_agent_reply`, `llm_input`, `llm_output`, `before_agent_run`, `before_agent_finalize`, and `agent_end`. The transcript reader in `session_end` needs it too, and reports `conversation-access-required` without it.

If a plugin from your config is missing, run `openclaw doctor --fix` to restore it.

### Bundled plugin source in Docker

To work on a bundled plugin in a packaged Docker image, bind-mount its source over the packaged source
path, for example `/app/extensions/synology-chat`. A copied directory is not used.

### Plugin index

OpenClaw stores install records in its state database, not in your config. To rebuild damaged metadata,
run `openclaw doctor --fix` or `openclaw plugins registry --refresh`.

<Warning>
If the index cannot be read, fix database access first, then run `openclaw plugins registry`. Do not
delete the `plugins.installedIndex` row because of a read error: it holds your install records.
</Warning>

If your config still has `plugins.installs`, run `openclaw doctor --fix` to import it.

## Related

- [Plugins CLI](/cli/plugins)
- [Inspect and diagnose plugins](/cli/plugins/inspect-and-diagnose)
- [Install plugins](/cli/plugins/install)
