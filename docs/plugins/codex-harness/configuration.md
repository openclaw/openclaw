---
summary: "Codex harness config map, restricted turns, project instructions, compaction, and long context"
read_when:
  - You need the Codex harness config map
  - You are tuning compaction or project instructions
  - You are configuring the direct OpenAI API long-context route
title: "Codex harness configuration"
sidebarTitle: "Configuration"
---

Which setting to use for each Codex harness need, plus long context through the OpenAI API. Part of the [Codex harness](/plugins/codex-harness) guide.

## Configuration

Plugin keys below are under `plugins.entries.codex.config`. For every field and default, see [Config fields](/plugins/codex-harness/config-fields).

| Need                                            | Set                                                                                 |
| ----------------------------------------------- | ----------------------------------------------------------------------------------- |
| Enable the harness                              | `plugins.entries.codex.enabled: true`. If you use `plugins.allow`, include `codex`. |
| Sign in with ChatGPT/Codex OAuth                | `openclaw models auth login --provider openai`                                      |
| Add an API key as backup                        | An `openai:*` API-key profile after the subscription profile in `auth.order.openai` |
| Let eligible OpenAI turns use Codex             | Leave the runtime unset or `auto`. See [Routing](/plugins/codex-harness/routing).   |
| Stop execution when Codex is unavailable        | Provider or model `agentRuntime.id: "codex"`                                        |
| Use the OpenAI API without Codex                | Provider or model `agentRuntime.id: "openclaw"` with normal OpenAI auth             |
| Tune the app-server                             | `appServer.*`                                                                       |
| Enable native Codex plugin apps                 | `codexPlugins.*`                                                                    |
| Enable Computer Use                             | `computerUse.*`                                                                     |
| Hide native Codex sessions, or add other stores | `sessionCatalog.enabled: false`, or `sessionCatalog.homes` (stdio only)             |

Profile order chooses credentials, not the runtime:

```json5
{
  auth: {
    order: {
      openai: ["openai:user@example.com", "openai:api-key-backup"],
    },
  },
}
```

### Restricted turns and ring zero

A tool policy that Codex can't apply to its native tools makes the turn restricted: Codex loses its native shell, file, and MCP tools, and OpenClaw supplies the allowed ones. See [Codex restricted turns](/plugins/codex-harness/restricted-turns).

### Project instructions

Codex loads `AGENTS.md` files itself. OpenClaw raises the total size limit from Codex's 32 KiB to 128 KiB; set `project_doc_max_bytes` in your Codex config to override it. This is separate from the workspace bootstrap limits `agents.defaults.bootstrapMaxChars` and `agents.defaults.bootstrapTotalMaxChars`.

Edits to the agent workspace's `AGENTS.md` apply on the next turn. If the file is empty, missing, or unreadable, the thread keeps the last version it received. `/context list` and `/context detail` say when Codex used `AGENTS.override.md` instead.

See [Workspace bootstrap files](/plugins/codex-harness/workspace-bootstrap-files) for the other files and for restricted turns.

### Compaction

Codex compacts its own threads; see [Codex compaction](/plugins/codex-harness/compaction). OpenClaw settings that affect the context:

- **`models.providers.*.models[].contextTokens`** caps the context window. OpenClaw sends it to Codex as `model_context_window`; Codex limits it to the model's maximum and compacts from there. Without it, Codex uses its own window. Attached native threads keep their own settings.
- **Context engines** build and maintain history around Codex turns but don't replace Codex compaction. For Lossless, set `plugins.slots.contextEngine: "lossless-claw"` and `plugins.entries.lossless-claw.config.summaryModel`. `openclaw doctor --fix` moves an older Lossless compaction setting there. Generic CLI backends, including `codex-cli`, don't support context engines that build the prompt.

If a context engine must control history and compaction completely, use `agentRuntime.id: "openclaw"`.

After compaction, context usage shows Codex's new estimate, or unknown until Codex reports one. Total token usage doesn't reset.

If the selected chat history, including restored attachments, exceeds the budget or transport limit, OpenClaw stops before sending partial history. Even a short follow-up can hit the same limit.

Start a new session with `/new` by default, or use your [configured reset trigger](/gateway/config-agents/sessions). The original session keeps its chat history. If your request did not start, resend it with a short summary of any context you still need. If work may have already run, check the result first and ask for only the remaining work.

### Direct API long context

<Warning>
Long context costs more. Once input exceeds `272000` tokens, OpenAI bills the entire request at 2× input and cache rates and 1.5× output rates. GPT-5.6 Sol API Fast mode doubles that again, so this recipe costs 4× the short-context Standard price for input and 3× for output. ChatGPT Fast mode is billed separately, at 2.5× credits. Check [API pricing](https://developers.openai.com/api/docs/pricing), [model limits](https://developers.openai.com/api/docs/models/compare), [Fast mode](https://openai.com/api-priority-processing/), and [Codex speed](https://learn.chatgpt.com/docs/agent-configuration/speed) for current values.
</Warning>

The ChatGPT/Codex catalog usually offers a `272000` token window. The OpenAI Platform API documents `1050000` tokens for GPT-5.5 and GPT-5.6, with up to `128000` of output. That leaves `922000` for input. This recipe compacts at `700000` to leave room for one large turn, tools, and the compaction itself.

1. Start from a complete Codex model catalog that matches your Codex version. In the `gpt-5.6-sol` entry, set these values and keep the rest:

   ```json
   {
     "context_window": 922000,
     "max_context_window": 922000,
     "auto_compact_token_limit": 700000
   }
   ```

2. Create an OpenAI API-key profile, put its real ID first in `auth.order.openai`, and pass the catalog and limits to the app-server. Keep the default `homeScope: "agent"`, so your `~/.codex` login stays untouched:

   ```json5
   {
     auth: { order: { openai: ["openai:api-key"] } },
     plugins: {
       entries: {
         codex: {
           enabled: true,
           config: {
             appServer: {
               args: [
                 "app-server",
                 "--listen",
                 "stdio://",
                 "-c",
                 'model_catalog_json="/absolute/path/to/models-api-1m.json"',
                 "-c",
                 "model_context_window=922000",
                 "-c",
                 "model_auto_compact_token_limit=700000",
                 "-c",
                 "model_auto_compact_token_limit_scope=total",
               ],
             },
           },
         },
       },
     },
     agents: {
       defaults: {
         model: { primary: "openai/gpt-5.6-sol" },
         models: {
           "openai/gpt-5.6-sol": {
             agentRuntime: { id: "codex" },
             params: { fastMode: true },
           },
         },
       },
     },
   }
   ```

3. Restart the Gateway and the Codex app-server, then start a new chat. Existing threads keep their old settings. If the session has a model or runtime override, run `/model default -s`.
4. Check `/status` and `/codex status`, and send a small test turn before a long session. Codex reports `875900` usable tokens, because it reserves 5% of the window.

Apply all of these settings together. To keep long context in both the embedded and Codex runtimes, use different model refs or agents.

For standalone Codex CLI or Desktop, use a custom provider that reads the key from a keychain or secret manager. Your ChatGPT login stays available for connectors:

```toml
model = "gpt-5.6-sol"
model_provider = "openai_api_direct"
model_context_window = 922000
model_auto_compact_token_limit = 700000
model_auto_compact_token_limit_scope = "total"
model_catalog_json = "/absolute/path/to/models-api-1m.json"

[model_providers.openai_api_direct]
name = "OpenAI API direct"
base_url = "https://api.openai.com/v1"
wire_api = "responses"
requires_openai_auth = false

[model_providers.openai_api_direct.auth]
command = "/absolute/path/to/read-openai-inference-key"
timeout_ms = 5000
refresh_interval_ms = 300000
```

The helper must print only the key to stdout. Don't put the key in the TOML.
