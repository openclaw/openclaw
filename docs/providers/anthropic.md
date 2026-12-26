---
summary: "Use Anthropic Claude via API keys or Claude CLI in OpenClaw"
read_when:
  - You want to use Anthropic models in OpenClaw
  - You want to browse Claude CLI or Claude Desktop sessions across paired computers
title: "Anthropic"
---

Anthropic builds the **Claude** model family. OpenClaw supports two auth routes:

- **API key**: Anthropic API access with usage-based billing.
- **Claude CLI**: reuse an existing Claude Code login on the same host.

## Choose a model route

`anthropic/*` is the standard model identity and can run through either route;
`claude-cli/*` selects the native Claude runtime explicitly. The model picker shows
each model once per route:

| Picker label                         | Meaning                                                                      |
| ------------------------------------ | ---------------------------------------------------------------------------- |
| **API / API · OpenClaw**             | Uses the configured Anthropic API connection.                                |
| **Claude CLI / Claude CLI · native** | Runs through Claude Code, with its native login or a selected saved account. |
| **Configured route**                 | No resolved runtime to show, or a Default row that clears a pinned runtime.  |

The Claude CLI group shows how the login is billed: the plan name or
**Subscription**, **API**, or **Native login** if unknown. An API key selected for
Claude CLI still uses API billing. A Claude CLI selection never silently switches to
the direct API.

## Getting started

<Tabs>
  <Tab title="API key">
    **Best for:** standard API access and usage-based billing.

    <Steps>
      <Step title="Get your API key">
        Create an API key in the [Anthropic Console](https://console.anthropic.com/).
      </Step>
      <Step title="Run onboarding">
        ```bash
        openclaw onboard
        # choose: Anthropic API key
        # or pass the key directly:
        openclaw onboard --anthropic-api-key "$ANTHROPIC_API_KEY"
        ```

        Setup asks for an optional **Anthropic workspace ID**. Enter the
        `wrkspc_...` ID if your key is not scoped to a workspace; otherwise leave it
        blank. For non-interactive setup, set
        `models.providers.anthropic.headers["anthropic-workspace-id"]`. See
        [Anthropic authentication](https://platform.claude.com/docs/en/manage-claude/authentication#select-a-workspace).
      </Step>
      <Step title="Verify the model is available">
        ```bash
        openclaw models list --provider anthropic
        ```
      </Step>
    </Steps>

    ### Config example

    ```json5
    {
      env: { vars: { ANTHROPIC_API_KEY: "example-anthropic-key-not-real" } },
      agents: { defaults: { model: { primary: "anthropic/claude-opus-5-6" } } },
    }
    ```

  </Tab>

  <Tab title="Claude CLI">
    **Best for:** reusing an existing Claude CLI login without a separate API key.

    <Steps>
      <Step title="Install Claude CLI and log in">
        <a id="ensure-claude-cli-is-installed-and-logged-in" />
        As the Gateway user:

        ```bash
        claude --version
        claude auth status --text
        claude auth login   # if not logged in
        claude update       # if the installed build is incompatible; then restart OpenClaw
        ```
      </Step>
      <Step title="Run onboarding">
        ```bash
        openclaw onboard
        # choose: Claude CLI
        ```
      </Step>
      <Step title="Verify the model is available">
        ```bash
        openclaw models list --refresh --provider anthropic
        ```
      </Step>
    </Steps>

    - Claude owns the login. OpenClaw never reads, stores, refreshes, or forwards its tokens.
    - The model list comes from Claude Code, so it reflects your account's restrictions and shows new models without an OpenClaw upgrade.
    - New sessions can also use saved subscription credentials, including tokens saved with `openclaw models auth paste-token --provider anthropic`, without `claude auth login`. A saved `anthropic` API key needs explicit account selection. Existing sessions keep their account.
    - Native tool calls pass through OpenClaw's `before_tool_call` policy, but OpenClaw exec approvals do not gate Claude's own tools.

    See [CLI Backends](/gateway/cli-backends) for setup and runtime details.

    <Warning>
    OpenClaw must run on the same host as the Claude CLI login. For Docker, log in
    inside a persisted container home; see
    [Claude CLI backend in Docker](/install/docker#claude-cli-backend-in-docker).
    Other containers such as [Podman](/install/podman) do not mount host
    `~/.claude`; use an API key there.
    </Warning>

    ### Get a setup token

    Run `claude setup-token` on any machine with Claude Code. It prints a long-lived
    token starting with `sk-ant-oat01-`. Paste it in the macOS app under **Connect
    with an API key or token** > **Anthropic setup-token**, or run:

    ```bash
    openclaw models auth login --provider anthropic --method setup-token
    ```

    ### Config example

    Keep the standard model ref and set its runtime:

    ```json5
    {
      agents: {
        defaults: {
          model: { primary: "anthropic/claude-opus-5-6" },
          models: {
            "anthropic/claude-opus-5-6": {
              agentRuntime: { id: "claude-cli" },
            },
          },
        },
      },
    }
    ```

    Legacy `claude-cli/claude-opus-4-7` refs still work.

    ### Billing and `claude -p`

    Anthropic [counts `claude -p` and Agent SDK usage toward your plan limits](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)
    when you sign in with your Claude plan. If Anthropic treats a Claude CLI request as
    [third-party use](https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account),
    it may charge you for extra usage instead (checked December 23, 2026).

    You may see this HTTP 400 error in Claude CLI.

    > Third-party apps now draw from your extra usage, not your plan limits. Add more at claude.ai/settings/usage and keep going.

    To continue at extra cost, open [Settings → Usage](https://claude.ai/settings/usage)
    in Claude, turn on **Usage credits**, and [add funds](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans).

    Check `claude auth status` and `/status` to see which account you're using.
    Console and API key logins use [API billing](https://code.claude.com/docs/en/costs).

    For shared production automation, use an Anthropic API key.

  </Tab>
</Tabs>

## Usage and cost tracking

- **Subscription and setup tokens** show quota windows and any extra-usage budget.
- **File-backed Claude CLI logins** show the same windows in `/status`, `openclaw status --usage`, and Control UI **Usage**, when `claude-cli` is in use and no other Anthropic credential reports them.
- **Admin API keys** (`ANTHROPIC_ADMIN_KEY`, `ANTHROPIC_ADMIN_API_KEY`, or an `sk-ant-admin...` provider credential) show 30 days of actual organization cost in Control UI **Usage**, from Anthropic's [Usage and Cost API](https://platform.claude.com/docs/en/manage-claude/usage-cost-api).

## Models

New Anthropic API and Claude CLI setups default to Opus 5.6. The built-in `opus` and
`sonnet` aliases select 5.6. Both models always use thinking at `medium` effort by default.
Your explicit versions and custom aliases stay in place.

[Opus 5.6 requires 30-day data retention unless your organization qualifies for zero data retention](https://platform.claude.com/docs/en/models/opus-5-6/migration-guide#data-retention).
To stay on 5.5 or switch back, run `openclaw models set anthropic/claude-opus-5-5`
or `openclaw models set anthropic/claude-sonnet-5-5`.

| Model ref                     | Aliases                              | Input / output per 1M tokens                 | Cache read / 5-min write |
| ----------------------------- | ------------------------------------ | -------------------------------------------- | ------------------------ |
| `anthropic/claude-opus-5-6`   | `opus`, `opus-5.6`, `opus-5-6`       | $4 / $20                                     | $0.20 / $5               |
| `anthropic/claude-opus-5-5`   | `opus-5.5`, `opus-5-5`               | $4 / $20                                     | $0.20 / $5               |
| `anthropic/claude-opus-5`     | `opus-5`                             | $5 / $25                                     |                          |
| `anthropic/claude-sonnet-5-6` | `sonnet`, `sonnet-5.6`, `sonnet-5-6` | $2 / $10                                     | $0.10 / $2.50            |
| `anthropic/claude-sonnet-5-5` | `sonnet-5.5`, `sonnet-5-5`           | $2 / $10                                     | $0.10 / $2.50            |
| `anthropic/claude-sonnet-5`   | `sonnet-5`                           | $2 / $10                                     |                          |
| `anthropic/claude-fable-5-1`  | `fable`                              | $10 / $50                                    | $0.25 read               |
| `anthropic/claude-fable-5`    | `fable-5`                            | $10 / $50                                    |                          |
| `anthropic/claude-mythos-5`   | (limited access)                     | $10 / $50                                    |                          |
| `anthropic/claude-haiku-5-5`  | `haiku`                              | $0.10 / $0.50 (≤100K), $0.50 / $2.50 (>100K) | same tier as input       |

All support 1M context, 128K output and images. Haiku 5.5 is the default utility model.
Pin a version to avoid future alias changes.

See [Opus 5.6 migration](https://platform.claude.com/docs/en/models/opus-5-6/migration-guide),
[Sonnet 5.6 migration](https://platform.claude.com/docs/en/models/sonnet-5-6/migration-guide),
[Haiku 5.5 migration](https://platform.claude.com/docs/en/models/haiku-5-5/migration-guide),
[Fable 5.1 migration](https://platform.claude.com/docs/en/models/fable-5-1/migration-guide), and
[current pricing](https://platform.claude.com/docs/en/about-claude/pricing#model-pricing).

<a id="use-claude-opus-5-5" />
<a id="use-claude-sonnet-5-5" />
<a id="use-claude-fable-5-1" />
<a id="claude-haiku-5-5" />
<a id="thinking-defaults-(claude-opus-5%2C-sonnet-5%2C-mythos-5%2C-fable-5%2C-4.8%2C-and-4.6)" />
<a id="thinking-defaults-claude-opus-5-sonnet-5-mythos-5-fable-5-4-8-and-4-6" />

<a id="thinking-defaults-claude-5-5-5-4-8-and-4-6" />

## Thinking defaults

| Model                    | Default            | Levels                                                 | Stored `off` / `minimal` | Stored `adaptive` |
| ------------------------ | ------------------ | ------------------------------------------------------ | ------------------------ | ----------------- |
| Opus 5.5/5.6, Sonnet 5.6 | adaptive, `medium` | `low`, `medium`, `high`, `xhigh`, `max`                | `low`                    | `medium`          |
| Opus 5, Sonnet 5         | adaptive, `high`   | `/think off` disables; `xhigh` and `max` available     |                          |                   |
| Sonnet 5.5               | adaptive, `high`   | `off`, `low`, `medium`, `high`, `xhigh`, `max`         | `minimal` maps to `low`  | `high`            |
| Fable 5.1, Fable 5       | adaptive, `medium` | `low`, `medium`, `high`, `xhigh`, `max`                | `low`                    | `medium`          |
| Mythos 5                 | adaptive, `high`   | `low`, `medium`, `high`, `xhigh`, `max`                | `low`                    |                   |
| Haiku 5.5                | adaptive, `medium` | `off`, `low`, `medium`, `high`, `xhigh`, `max`         | `minimal` maps to `low`  |                   |
| Opus 4.8                 | off                | `/think high\|xhigh\|max` sends Opus 4.8 effort values |                          |                   |
| Opus 4.6, Sonnet 4.6     | `adaptive`         |                                                        |                          |                   |

Override per message with `/think:<level>`, or set `params: { thinking: "high" }` on
the model entry in `agents.defaults.models`.

- For Opus and Sonnet 5.5/5.6, Fable, and Mythos, new `/think minimal` and `/think adaptive` directives are rejected. Use `/think low`, or `/think default` for the model default.
- On Claude 5 and later, OpenClaw omits custom sampling parameters. It also omits manual thinking budgets and assistant prefills for Opus and Sonnet 5.x.
- Opus and Sonnet 5.x and Haiku 5.5 skip Priority Tier. Haiku 5.5 lacks fast mode and server-side fallback.
- Custom `anthropic-messages` providers use the same Fable settings, including for IDs such as `Claude Gateway/claude-fable-5-1`.

See Anthropic's [adaptive thinking](https://platform.claude.com/docs/en/build-with-claude/adaptive-thinking),
[extended thinking](https://platform.claude.com/docs/en/build-with-claude/extended-thinking), and
[effort levels](https://platform.claude.com/docs/en/build-with-claude/effort).

### Tool calls and retained thinking

- **Forced tools:** Opus and Sonnet 5.5/5.6 and Fable 5.1 reject forced calls; OpenClaw sends `auto` instead. Say in the prompt when a particular tool must run.
- **Progress updates:** Opus and Sonnet 5.5/5.6, Fable, and Mythos send [short notes between tool calls](https://platform.claude.com/docs/en/build-with-claude/thinking#progress-updates), shown as normal replies.
- **Continuity:** Fable and Opus or Sonnet 5.5/5.6 bind thinking to the exact conversation. Changing model, `/think` level, provider, transport, or account, or compacting, drops earlier thinking. Switching back cannot restore it. See [Session prefix stability](/reference/prompt-caching#session-prefix-stability).
- **Pruning:** with `contextPruning.mode: "cache-ttl"`, direct API-key requests keep tool results until compaction. [Server-side tool-result clearing](/concepts/session-pruning#direct-anthropic-api-key-requests) is optional.

## Live model discovery

With an Anthropic API key, OpenClaw gets new models from Anthropic. Without a key, or if
Anthropic is unreachable, it uses its built-in list.

<a id="safety-refusal-fallback-claude-fable-5" />
<a id="safety-refusal-fallback-(claude-opus-5-and-fable-5)" />
<a id="safety-refusal-fallback-claude-opus-5-and-fable-5" />

<a id="safety-refusal-fallback-claude-opus-sonnet-5-5-and-fable" />

## Streaming output for Claude 5 models

For Anthropic Messages requests to Claude 5 models (every 5.x Opus, Sonnet,
Haiku, Fable, and Mythos model), OpenClaw holds streamed text and thinking until
Anthropic returns the final stop reason, then delivers them together. A
mid-stream safety refusal therefore never exposes partial text.

- This applies to every auth method, including token and OAuth logins. It is
  separate from the [safety refusal fallback](#safety-refusal-fallback), which
  only API-key requests use.
- Chat clients see no progressive text for these models. The first text
  arrives when the answer is complete, so a higher thinking effort means a
  longer wait before anything appears.
- There is no setting to turn it off. Earlier Claude models stream as usual.

## Safety refusal fallback

<Warning>
Opus 5.x, Sonnet 5.5/5.6, Fable 5.1, and Fable 5 can route a
safety-classifier refusal to another Claude model. A fallback-served turn is
billed at the model that answered. If every turn must stay on the requested
model, do not use these models through this path.
</Warning>

On direct API-key requests to `api.anthropic.com`, when the
classifier refuses, Anthropic sends the request to its recommended model, which does
not need to be in your fallback chain. Sonnet 5.6 can fall back to 5.5 or 5.
Sonnet 5 cache reads cost twice as much.

- Rate limits, overloads, and server errors use normal [model failover](/concepts/model-failover) instead.
- If the refusal comes mid-reply, the partial text is kept and the fallback model continues from it. OpenClaw's cost estimate does not include that partial.
- If the fallback model also refuses, [safety refusal failover](/concepts/model-failover#safety-refusal-failover) tries your next configured fallback (every category except `reasoning_extraction`). With none left, the turn fails with the refusal.
- The message records a `provider_fallback` diagnostic with `fromModel` and `toModel`, and `responseModel` names the model that answered.
- OAuth (including Claude CLI), proxies, Bedrock, Vertex, and Foundry skip the server-side step and go straight to safety refusal failover.

See Anthropic's [refusals and fallback guide](https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback).

## Prompt caching

With API-key auth, set `cacheRetention` in model params:

| Value               | Cache duration |
| ------------------- | -------------- |
| `"short"` (default) | 5 minutes      |
| `"long"`            | 1 hour         |
| `"none"`            | No caching     |

```json5
{
  agents: {
    defaults: {
      models: {
        "anthropic/claude-opus-5-5": {
          params: { cacheRetention: "long" },
        },
      },
    },
  },
}
```

To override one agent, set `agents.entries.*.params`, for example
`alerts: { params: { cacheRetention: "none" } }`. Agent values win over
`agents.defaults.models["provider/model"].params`, key by key.

Claude models on Bedrock (`amazon-bedrock/*anthropic.claude*`) accept the same
setting. See [Bedrock prompt caching](/reference/prompt-caching#amazon-bedrock) for
those and Nova models.

## Claude sessions across computers

The sessions sidebar has a **Claude Code** group with non-archived Claude sessions
from the Gateway and connected nodes:

- Claude CLI sessions under `$CLAUDE_CONFIG_DIR/projects/` (default `~/.claude/projects/`), interactive and headless
- Claude Desktop sessions, with their titles and activity times

Approve the node pairing update when a node first offers these commands. On a
[multi-user](/concepts/multi-user) Gateway, non-admins see only sessions adopted by
their own profile. Discovery reads at most 64 MiB across 10,000 files, then reports
`DISCOVERY_TRUNCATED`; search by exact session ID to find older sessions. API clients
use `sessions.catalog.list` and `sessions.catalog.read` (`operator.read` for
Gateway-local sessions; paired-node Claude sessions invoke node commands and require
`operator.write`).

To continue a Gateway-local `claude-cli` session, type in its composer
(`sessions.catalog.continue`, `operator.write`). OpenClaw copies up to 200 items or
512 KiB into a new session; the original stays untouched.

To continue Claude CLI sessions on a headless node, set this on the node and restart
the node host:

```json5
{
  nodeHost: {
    agentRuns: {
      claude: { enabled: true },
    },
  },
}
```

The node then advertises `agent.cli.claude.run.v1` and runs `claude -p` with its own
files, login, and exec approvals. These turns have no Gateway MCP, skills,
attachments, or images. Claude Desktop sessions and native macOS app nodes are
view-only. See
[Nodes: Claude sessions and transcripts](/nodes/session-catalogs#claude-sessions-and-transcripts).

## Advanced configuration

<AccordionGroup>
  <Accordion title="Fast mode">
    `/fast on`, or `params: { fastMode: true }` on a model entry, uses Anthropic's
    native fast mode (research preview, up to 2.5x output throughput) for Fable 5.2,
    Opus 5.5, Opus 5, and Opus 4.8 on direct API-key requests to
    `api.anthropic.com`.

    - It costs twice the standard rates, for example `$16/$80` per million input/output tokens for Fable 5.2, `$8/$40` for Opus 5.5, and `$10/$50` for Opus 5 and Opus 4.8.
    - Your account needs fast-mode access and a non-zero fast-mode rate limit; otherwise Anthropic returns a `429`.
    - If Anthropic rejects fast mode for a model, OpenClaw resends at standard speed and stops offering it for that model.
    - On Claude CLI, `/fast on` starts Claude Code with `--fast-mode on` for models that support it.
    - When Claude Code reports a confirmed refusal (for example, usage credits turned off), OpenClaw logs a `fast-mode` warning and remembers it for that session, model, and Claude CLI runtime. Later turns there, including scheduled runs that reuse the session and isolated jobs, launch without `--fast-mode on`; the speed picker, `/fast status`, and `session_status` show Standard with the reason. The saved Fast preference stays unchanged, and other sessions, models, and runtimes keep requesting Fast. A temporary `pending` result is not remembered. One exception: an automation with `sessionTarget: "current"` that is bound to a conversation starts each run from that conversation, so a refusal that only the job itself received is not carried over and every run requests Fast again.
    - To try Fast again, choose a speed in the picker or with `/fast`, or choose a model again, even the current one; a session reset also forgets the refusal. Unlike the API-key `speed` rejection, a Claude CLI refusal never stops OpenClaw from offering fast mode for the model.
    - Vertex supports Opus 5.6 Fast at double rates on global, US, and EU endpoints. Proxies, Bedrock, Foundry, and direct OAuth skip Fast.
    - For other direct Anthropic models, `/fast on` sends `service_tier: "auto"` and off sends `service_tier: "standard_only"`. Explicit `serviceTier` or `service_tier` params win. Opus 5.6 and Sonnet 5.x support neither on the direct API.

  </Accordion>

  <Accordion title="Media understanding (image and PDF)">
    Image and PDF understanding use your Anthropic auth with no extra config. The
    default is `claude-opus-5-6`, independent of your chat model. To keep 5.5, set
    `agents.defaults.imageModel` and `agents.defaults.pdfModel` explicitly.
  </Accordion>

  <Accordion title="1M context window">
    The Claude 5.x models above, plus Opus 4.8, Opus 4.7, Opus 4.6, and Sonnet 4.6,
    get a 1M context window automatically, if your Anthropic credential has access.
    `params.context1m` has no effect on them.

    On Claude CLI, older models such as Sonnet 4.6 need an eligible `[1m]` model ref
    or `params.context1m: true`. See
    [Claude Code extended context](https://code.claude.com/docs/en/model-config#extended-context).

  </Accordion>

  <Accordion title="Claude Code native subagents and web search on managed turns">
    `plugins.entries.anthropic.config.managedNativeTools` chooses which Claude Code
    tools stay available on `claude-cli` turns: `Agent`, `Workflow`, `WebSearch`.

    | Key | Type | Default | Description |
    | --- | --- | --- | --- |
    | `default` | string[] | `["WebSearch"]` | List for every agent. `[]` turns native web search off. |
    | `agents.<id>` | string[] | | Replaces the list for one agent. |

    `WebSearch` is billed to the Claude login and replaces OpenClaw's `web_search`.
    It is available only while the agent's tool policy allows `web_search`, web
    search is enabled, and no `tools.web.search.provider` is set.

    ```json5
    {
      plugins: {
        entries: {
          anthropic: {
            config: {
              managedNativeTools: {
                default: ["Agent", "Workflow", "WebSearch"],
                agents: { ops: [] },
              },
            },
          },
        },
      },
    }
    ```

    See [CLI backends](/gateway/cli-backends#keeping-claude-code-orchestration-tools-on-managed-turns).

  </Accordion>
</AccordionGroup>

## Troubleshooting

<AccordionGroup>
  <Accordion title="Claude CLI login could not be verified">
    OpenClaw waits up to 10 seconds for `claude auth status --json`, so a timeout
    does not mean you are logged out. Run it as the Gateway user, then retry setup. If
    it reports `loggedIn: false`, run `claude auth login` first.
  </Accordion>

  <Accordion title="Claude CLI OAuth session expired or could not be refreshed">
    Run `claude auth login` as the Gateway user on the Gateway host, then retry the
    turn. Do not copy an OAuth token into OpenClaw.
  </Accordion>

  <Accordion title="401 errors / token suddenly invalid">
    Anthropic token auth expires and can be revoked. For new setups, use an Anthropic API key instead.
  </Accordion>

  <Accordion title='No API key found for provider "anthropic"'>
    Check the agent with `openclaw models status --agent <agentId>`, then configure an Anthropic API key on the Gateway host or set up auth for that agent. Copying auth between agents follows the [agent copy portability policy](/auth-credential-semantics#agent-copy-portability). Claude CLI logins are separate; see [Getting started](/providers/anthropic#getting-started).
  </Accordion>

  <Accordion title='No credentials found for profile "anthropic:default"'>
    Run `openclaw models status` to see which auth profile is active. Re-run onboarding, or configure an API key for that profile.
  </Accordion>

  <Accordion title="No available auth profile (all in cooldown)">
    Check `openclaw models status --json` for `auth.unusableProfiles`. Another Anthropic model may still work. Add another profile or wait for the cooldown.
  </Accordion>
</AccordionGroup>

More help: [Troubleshooting](/help/troubleshooting) and [FAQ](/help/faq).

## Related

- [Model selection](/concepts/model-providers)
- [CLI backends](/gateway/cli-backends)
- [Prompt caching](/reference/prompt-caching)
- [OAuth and auth](/gateway/authentication)
- [Claude Max API proxy](/providers/claude-max-api-proxy)
- [Anthropic plugin reference](/plugins/reference/anthropic)
