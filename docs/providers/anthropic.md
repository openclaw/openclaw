---
summary: "Use Anthropic Claude via API keys or Claude CLI in OpenClaw"
read_when:
  - You want to use Anthropic models in OpenClaw
  - You want to browse Claude CLI or Claude Desktop sessions across paired computers
title: "Anthropic"
---

Anthropic builds the **Claude** model family. OpenClaw supports two auth routes:

- **API key**: Anthropic API access with usage-based billing.
- **Claude CLI**: reuse an existing Claude Code login through the installed executable on the same host.

## Choose a model route

The model picker shows each Claude model once per route. `anthropic/*` is the
standard model identity and can run through either runtime; `claude-cli/*`
selects the native Claude runtime explicitly. When a configured `anthropic/*`
model already runs through Claude CLI, the picker omits the matching
`claude-cli/*` entry, unless the agent's model policy or a Gateway role allows
only the `claude-cli/*` entry.

| Picker label                         | Meaning                                                                                                  |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| **API / API · OpenClaw**             | Uses the configured Anthropic API connection.                                                            |
| **Claude CLI / Claude CLI · native** | Runs through Claude Code, with its native login or a selected saved account.                             |
| **Configured route**                 | No resolved runtime to show. Also used by an Anthropic Default row that clears a pinned session runtime. |

For native login, the Claude CLI group reads its billing label from
`claude auth status --json`: a Claude account shows its plan or
**Subscription**, API authentication shows **API**, and an unrecognized login
type shows **Native login**. An explicitly selected saved account takes
precedence. Telegram `/models` shows route guidance before selection.

Check the selected account as well as the runtime. An API key selected for
Claude CLI still uses API billing. A Claude CLI selection never silently
switches to the direct API if the executable cannot run.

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
        ```

        Or pass the key directly:

        ```bash
        openclaw onboard --anthropic-api-key "$ANTHROPIC_API_KEY"
        ```

        Setup asks for an optional **Anthropic workspace ID**. If your key is not
        scoped to a workspace, enter its `wrkspc_...` ID from the Claude Console;
        leave it blank for a workspace-scoped key. This is an Anthropic account
        setting (not the agent workspace directory) and applies to all requests
        through the provider. For non-interactive setup, set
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
      agents: { defaults: { model: { primary: "anthropic/claude-opus-5" } } },
    }
    ```

  </Tab>

  <Tab title="Claude CLI">
    **Best for:** reusing an existing Claude CLI login without a separate API key.

    <Steps>
      <Step title="Install Claude CLI and log in">
        <a id="ensure-claude-cli-is-installed-and-logged-in" />
        Verify that Claude Code is installed and up to date, as the Gateway user:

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

        Agent turns run the installed Claude Code executable. Claude owns the
        login and token refresh; OpenClaw never reads, stores, refreshes, or
        forwards native login tokens. A logged-out `claude auth status --json`
        or a `claude` missing from `PATH` blocks the native route. Signing in
        after Gateway start does not require a restart.

        The model picker reads Claude Code's own model menu in the background
        (no prompt is sent). It lists native model IDs as `anthropic/<id>` on
        the Claude CLI runtime, with the effort levels, `/think off` support, and
        fast-mode support that Claude Code reports. Account restrictions affect
        the menu, and new native models need no OpenClaw upgrade. Before the
        first discovery completes, only configured or selected models are
        available. Refresh with `openclaw models list --refresh --provider anthropic`.

        New sessions can also use saved subscription credentials in account
        order, including tokens saved with
        `openclaw models auth paste-token --provider anthropic`. Saved
        subscription accounts make Claude CLI models available without a native
        `claude auth login`. API keys saved for `anthropic` require an explicit
        account selection for CLI use. Existing sessions keep their account until
        you select another or remove its saved profile.

        Native tool calls pass through OpenClaw's `before_tool_call` policy;
        OpenClaw exec approvals do not gate Claude's own tools. Consecutive
        turns reuse a warm Claude Code process, and after a restart the next turn
        resumes the persisted Claude Code session.
      </Step>
      <Step title="Verify the model is available">
        ```bash
        openclaw models list --provider anthropic
        ```
      </Step>
    </Steps>

    <Note>
    Setup and runtime details for the Claude CLI backend are in [CLI Backends](/gateway/cli-backends).
    </Note>

    <Warning>
    Claude CLI reuse expects OpenClaw to run on the same host as the Claude CLI
    login. Docker installs can persist a container home and log in there; see
    [Claude CLI backend in Docker](/install/docker#claude-cli-backend-in-docker).
    Other container installs such as [Podman](/install/podman) do not mount host
    `~/.claude`; use an Anthropic API key there, or a provider with
    OpenClaw-managed OAuth such as [OpenAI Codex](/providers/openai).
    </Warning>

    ### Get a setup token

    Run `claude setup-token` on any machine with Claude Code installed. It prints
    a long-lived token starting with `sk-ant-oat01-`. Paste it in the macOS app
    under **Connect with an API key or token** > **Anthropic setup-token**, or run:

    ```bash
    openclaw models auth login --provider anthropic --method setup-token
    ```

    Setup-token requests advertise a Claude Code client version. If Anthropic
    rejects the version as too old, OpenClaw adopts the version named in the
    rejection and resends once, so new models need no OpenClaw update.

    ### Config example

    Prefer the standard Anthropic model ref plus a CLI runtime override:

    ```json5
    {
      agents: {
        defaults: {
          model: { primary: "anthropic/claude-opus-5" },
          models: {
            "anthropic/claude-opus-5": {
              agentRuntime: { id: "claude-cli" },
            },
          },
        },
      },
    }
    ```

    Legacy `claude-cli/claude-opus-4-7` refs still work, but new config should
    use `anthropic/*` refs and set the runtime in model runtime policy.

    ### Billing and `claude -p`

    Anthropic treats Agent SDK and non-interactive CLI invocations as
    programmatic usage. Subscription-plan Agent SDK, `claude -p`, and
    third-party app usage draw from the signed-in subscription's usage limits;
    the separate monthly Agent SDK credit is paused. Console/API-key logins use
    pay-as-you-go API billing. Anthropic can change this without an OpenClaw
    release; check `claude auth status` and `/status` when billing matters. See
    Anthropic's [CLI reference](https://code.claude.com/docs/en/cli-usage),
    [Agent SDK with your Claude plan](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan),
    [Pro or Max plan](https://support.claude.com/en/articles/11145838-use-claude-code-with-your-pro-or-max-plan),
    [Team or Enterprise plan](https://support.claude.com/en/articles/11845131-using-claude-code-with-your-team-or-enterprise-plan),
    and [Manage Claude Code costs](https://code.claude.com/docs/en/costs).

    <Tip>
    For shared production automation, use an Anthropic API key instead of
    Claude CLI. OpenClaw also supports subscription-style options from
    [OpenAI Codex](/providers/openai), [Qwen Cloud](/providers/qwen),
    [MiniMax](/providers/minimax), and [Z.AI / GLM](/providers/zai).
    </Tip>

  </Tab>
</Tabs>

## Usage and cost tracking

OpenClaw picks the usage surface from the available Anthropic credential:

- OpenClaw-managed subscription/setup credentials show quota windows and optional extra-usage budget.
- File-backed native Claude CLI logins show the same quota windows on demand (`/status`, `openclaw status --usage`, Control UI **Usage**) when config routes Claude through `claude-cli` and no other Anthropic credential reports them. `openclaw models status` prints usage only next to stored OAuth/token profiles.
- `ANTHROPIC_ADMIN_KEY` or `ANTHROPIC_ADMIN_API_KEY` shows 30 days of organization cost and Messages API usage in Control UI **Usage**. An `sk-ant-admin...` credential in the Anthropic provider profile is detected as an Admin API key automatically. This comes from Anthropic's [Usage and Cost API](https://platform.claude.com/docs/en/manage-claude/usage-cost-api) and is actual billing, separate from OpenClaw's estimated cost.

## Models

Select any model with `openclaw models set <ref>`, for example
`openclaw models set anthropic/claude-opus-5-5`. Fresh API and Claude CLI setup
defaults to Opus 5.5. To run a model through Claude CLI, keep the `anthropic/*`
ref and set its runtime:

```json5
{
  agents: {
    defaults: {
      model: { primary: "anthropic/claude-opus-5-5" },
      models: {
        "anthropic/claude-opus-5-5": {
          agentRuntime: { id: "claude-cli" },
        },
      },
    },
  },
}
```

| Model ref                     | Aliases                              | Input / output per 1M tokens                 | Cache read / 5-min write |
| ----------------------------- | ------------------------------------ | -------------------------------------------- | ------------------------ |
| `anthropic/claude-opus-5-5`   | `opus`, `opus-5.5`, `opus-5-5`       | $4 / $20                                     | $0.20 / $5               |
| `anthropic/claude-opus-5`     | `opus-5`                             | $5 / $25                                     |                          |
| `anthropic/claude-sonnet-5-5` | `sonnet`, `sonnet-5.5`, `sonnet-5-5` | $2 / $10                                     | $0.20 / $2.50            |
| `anthropic/claude-sonnet-5`   | `sonnet-5`                           | $2 / $10                                     |                          |
| `anthropic/claude-fable-5-1`  | `fable`                              | $10 / $50                                    | $0.25 read               |
| `anthropic/claude-fable-5`    | `fable-5`                            | $10 / $50                                    |                          |
| `anthropic/claude-mythos-5`   | (limited access)                     | $10 / $50                                    |                          |
| `anthropic/claude-haiku-5-5`  | `haiku`                              | $0.10 / $0.50 (≤100K), $0.50 / $2.50 (>100K) | same tier as input       |

All of these have a 1,000,000-token context window and up to 128,000 output
tokens. Haiku 5.5 is also Anthropic's default utility model; explicit Haiku 4.5
refs remain available. Sonnet 5.5 accepts image and PDF input; Haiku 5.5,
Opus 5, and Mythos 5 accept image input. Claude CLI keeps subscription
accounting. Bare aliases are rolling and can move to newer models on upgrade;
pin a versioned alias or ref (`opus-5`, `sonnet-5`, `fable-5`,
`claude-opus-5`, …) to keep a model. OpenClaw does not rewrite explicit Fable 5
selections to Fable 5.1.

Anthropic's model specs and migration guides:
[Opus 5.5](https://platform.claude.com/docs/en/models/opus-5-5/overview) ([migration](https://platform.claude.com/docs/en/models/opus-5-5/migration-guide)),
[Sonnet 5.5](https://platform.claude.com/docs/en/models/sonnet-5-5/overview) ([migration](https://platform.claude.com/docs/en/models/sonnet-5-5/migration-guide)),
[Fable 5.1](https://platform.claude.com/docs/en/models/fable-5-1/overview) ([migration](https://platform.claude.com/docs/en/models/fable-5-1/migration-guide)),
[Haiku 5.5 migration](https://platform.claude.com/docs/en/models/haiku-5-5/migration-guide),
and [current pricing](https://platform.claude.com/docs/en/about-claude/pricing#model-pricing).

<a id="use-claude-opus-5-5" />
<a id="use-claude-sonnet-5-5" />
<a id="use-claude-fable-5-1" />
<a id="claude-haiku-5-5" />
<a id="thinking-defaults-(claude-opus-5%2C-sonnet-5%2C-mythos-5%2C-fable-5%2C-4.8%2C-and-4.6)" />
<a id="thinking-defaults-claude-opus-5-sonnet-5-mythos-5-fable-5-4-8-and-4-6" />

## Thinking defaults (Claude 5.5, 5, 4.8, and 4.6)

| Model                | Default            | Levels                                                 | Stored `off` / `minimal` | Stored `adaptive` |
| -------------------- | ------------------ | ------------------------------------------------------ | ------------------------ | ----------------- |
| Opus 5.5             | adaptive, `medium` | `low`, `medium`, `high`, `xhigh`, `max`                | `low`                    | `medium`          |
| Opus 5, Sonnet 5     | adaptive, `high`   | `/think off` disables; `xhigh` and `max` available     |                          |                   |
| Sonnet 5.5           | adaptive, `high`   | `off`, `low`, `medium`, `high`, `xhigh`, `max`         | `minimal` maps to `low`  | `high`            |
| Fable 5.1, Fable 5   | adaptive, `medium` | `low`, `medium`, `high`, `xhigh`, `max`                | `low`                    | `medium`          |
| Mythos 5             | adaptive, `high`   | `low`, `medium`, `high`, `xhigh`, `max`                | `low`                    |                   |
| Haiku 5.5            | adaptive, `medium` | `off`, `low`, `medium`, `high`, `xhigh`, `max`         | `minimal` maps to `low`  |                   |
| Opus 4.8             | off                | `/think high\|xhigh\|max` sends Opus 4.8 effort values |                          |                   |
| Opus 4.6, Sonnet 4.6 | `adaptive`         |                                                        |                          |                   |

- For Opus 5.5, Sonnet 5.5, Fable, and Mythos, new `/think minimal` and `/think adaptive` directives are rejected with the supported choices. Use `/think low` instead of `minimal` and `/think default` for the model default.
- Sonnet 5.5 `/think off` sends Anthropic's `between_tools` setting: no up-front thinking, while notes between tool calls still return as text.
- For Opus 5.5, Opus 5, Sonnet 5.5, and Sonnet 5, OpenClaw omits manual thinking budgets, custom sampling parameters, and assistant prefills. For Fable, Mythos, and Haiku 5.5 it omits caller-selected or unsupported sampling parameters.
- Opus 5.5, Opus 5, Sonnet 5.5, Sonnet 5, and Haiku 5.5 do not use Priority Tier. Haiku 5.5 also gets no native fast mode or server-side fallback.
- Custom `anthropic-messages` providers use the same Fable profile, including namespaced IDs such as `Claude Gateway/claude-fable-5-1`.

Override per message with `/think:<level>` or in model params:

```json5
{
  agents: {
    defaults: {
      models: {
        "anthropic/claude-opus-5": {
          params: { thinking: "high" },
        },
      },
    },
  },
}
```

See Anthropic's [adaptive thinking](https://platform.claude.com/docs/en/build-with-claude/adaptive-thinking),
[extended thinking](https://platform.claude.com/docs/en/build-with-claude/extended-thinking), and
[effort levels](https://platform.claude.com/docs/en/build-with-claude/effort).

### Tool calls and retained thinking

Opus 5.5, Sonnet 5.5, and Fable 5.1 accept automatic or disabled tool use, not
forced tool calls. OpenClaw converts a forced tool choice to `auto` (including
Sonnet 5.5 with `/think off`). State in the prompt when a particular tool must run.

Opus 5.5, Sonnet 5.5, Fable, and Mythos return
[progress updates](https://platform.claude.com/docs/en/build-with-claude/thinking#progress-updates)
(short notes between tool calls) as signed `thinking` blocks. OpenClaw shows
them as normal replies and sends the signed block back unchanged.

These models bind retained thinking to the preceding system prompt, tools, and
history. OpenClaw keeps that prefix stable: it pins the system prompt, and
tool loops, retries, and later turns append to history. Workspace instructions,
skills, and permission changes arrive as appended prompt updates framed as
runtime context: direct API-key routes that support mid-conversation system
messages use that channel; other routes, including proxies, send separate user
messages. Changing provider, model, transport, or selected personal profile, or
compacting, starts a new prefix; after a Gateway restart the saved series
continues. The deprecated `appendOnlyRuntimeContext` and `inHistorySystemUpdates`
replay-policy fields are ignored. See
[Session prefix stability](/reference/prompt-caching#session-prefix-stability).

Direct API-key and Amazon Bedrock Claude requests with adaptive thinking send
the `thinking-binding-controls-2026-08-01` beta and
`thinking.block_binding.prefix_mismatch_behavior: "drop_block"`, so Anthropic
drops invalidated thinking server-side (direct API-key routes log a warning).
These controls are not sent for OAuth, proxies, Bedrock GovCloud, Vertex,
Foundry, or budget-based, disabled, or `between_tools` thinking; there, a
rejected request retries once without prior thinking. With
`contextPruning.mode: "cache-ttl"`, direct API-key requests use
[server-side tool-result clearing](/concepts/session-pruning#direct-anthropic-api-key-requests),
which does not invalidate thinking.

A session that moves to another Claude model, or changes `/think` level, drops
earlier prefix-bound thinking (Fable, Opus 5.5, Sonnet 5.5) and keeps thinking
from older, unbound generations; Anthropic drops any the new model cannot read. Switching back does not restore it. Pick the model and
thinking level at session start when reasoning continuity matters.

## Live model discovery

With an Anthropic API key, OpenClaw refreshes the catalog from Anthropic's
models endpoint so new models appear without a release. Shipped models keep
their published metadata and pricing. Each listed row carries Anthropic's
advertised thinking and effort capabilities as `params.claudeCapabilities`,
which drive request shaping and offered thinking levels. An unknown model with
no capability data stays hidden. Without an API key, or if the endpoint is
unreachable, the shipped catalog is used.

<a id="safety-refusal-fallback-claude-fable-5" />
<a id="safety-refusal-fallback-(claude-opus-5-and-fable-5)" />
<a id="safety-refusal-fallback-claude-opus-5-and-fable-5" />

## Safety refusal fallback (Claude Opus, Sonnet 5.5, and Fable)

<Warning>
Opus 5.5, Opus 5, Sonnet 5.5, Fable 5.1, and Fable 5 can route a
safety-classifier refusal to another Claude model. A fallback-served turn is
billed at the model that answered. If every turn must stay on the requested
model, do not use these models through this path.
</Warning>

For direct API-key requests to `api.anthropic.com` with these models,
OpenClaw sends the `server-side-fallback-2026-07-01` beta header and
`fallbacks: "default"`. When the classifier returns `stop_reason: "refusal"`,
Anthropic routes the request to its recommended model for that category
(Sonnet 5.5 falls back to Sonnet 5 for `cyber` and `frontier_llm`, at the same
price). The serving model does not need to be in your OpenClaw fallback chain.

- Only safety-classifier declines trigger it. Rate limits, overloads, and server errors use normal [model failover](/concepts/model-failover).
- A mid-stream decline keeps the partial text as the prefix the fallback model continues from; the declined model's reasoning and tool calls are discarded.
- If the fallback model also declines, OpenClaw continues with the next configured fallback through [safety refusal failover](/concepts/model-failover#safety-refusal-failover) (every category except `reasoning_extraction`), with a bounded history handoff. Without one, or when all decline, the turn fails with the refusal.
- The assistant message records a `provider_fallback` diagnostic with `fromModel` and `toModel`, and `responseModel` names the model that answered. OpenClaw prices Opus 4.8 fallback turns at Opus 4.8 rates. The billed partial from a mid-stream decline is not included in OpenClaw's estimate.
- OAuth (including Claude CLI), proxy base URLs, Bedrock, Vertex, and Foundry requests skip the in-request fallback and go straight to [safety refusal failover](/concepts/model-failover#safety-refusal-failover).

See Anthropic's [refusals and fallback guide](https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback).

## Streaming output for Claude 5 models

For direct Anthropic Messages requests to Claude 5 models (Opus 5 and 5.5,
Sonnet 5 and 5.5, Haiku 5.5, Fable 5 and 5.1, and Mythos 5), OpenClaw holds
streamed text and thinking until Anthropic returns the final stop reason, then
delivers them together. A mid-stream safety refusal therefore never exposes
partial text.

- This applies to every auth method, including token and OAuth logins. It is
  separate from the [safety refusal fallback](/providers/anthropic#safety-refusal-fallback-claude-opus-5-and-fable-5),
  which only API-key requests use.
- Chat clients see no progressive text for these models. The first text
  arrives when the answer is complete, so a higher thinking effort means a
  longer wait before anything appears.
- There is no setting to turn it off. Earlier Claude models stream as usual.

## Prompt caching

OpenClaw supports Anthropic prompt caching for API-key auth.

| Value               | Cache duration | Description                            |
| ------------------- | -------------- | -------------------------------------- |
| `"short"` (default) | 5 minutes      | Applied automatically for API-key auth |
| `"long"`            | 1 hour         | Extended cache                         |
| `"none"`            | No caching     | Disable prompt caching                 |

```json5
{
  agents: {
    defaults: {
      models: {
        "anthropic/claude-opus-4-6": {
          params: { cacheRetention: "long" },
        },
      },
    },
  },
}
```

<AccordionGroup>
  <Accordion title="Per-agent cache overrides">
    Use model-level params as your baseline, then override specific agents via `agents.entries.*.params`:

    ```json5
    {
      agents: {
        ownership: "explicit",
        defaults: {
          systemAgent: { agentId: "research" },
          authInheritance: { agentId: "research" },
          model: { primary: "anthropic/claude-opus-4-6" },
          models: {
            "anthropic/claude-opus-4-6": {
              params: { cacheRetention: "long" },
            },
          },
        },
        entries: {
          research: { workspace: "~/.openclaw/workspace" },
          alerts: { params: { cacheRetention: "none" } },
        },
      },
      talk: { agentId: "research" },
    }
    ```

    Merge order: `agents.defaults.models["provider/model"].params`, then
    `agents.entries.*.params` (matching `id`, overrides by key).

  </Accordion>

  <Accordion title="Bedrock Claude notes">
    - Anthropic Claude models on Bedrock (`amazon-bedrock/*anthropic.claude*`) accept `cacheRetention` pass-through, and API-key smart defaults seed `cacheRetention: "short"` when no value is set.
    - Supported Nova models offer opt-in explicit caching with `cacheRetention` set to `short` or `long`; other non-Claude models stay at `"none"`. See [Bedrock prompt caching](/reference/prompt-caching#amazon-bedrock).

  </Accordion>
</AccordionGroup>

## Claude sessions across computers

The bundled Anthropic plugin adds a **Claude Code** group to the sessions
sidebar. No extra config is required. It discovers non-archived Claude Code
sessions on the Gateway and on connected node hosts:

- Claude CLI sessions under `$CLAUDE_CONFIG_DIR/projects/` (default `~/.claude/projects/`), including interactive (`cli`) and headless Agent SDK (`sdk-cli`) sessions. Gateway discovery also finds stream-json (`sdk-ts`) sessions.
- Claude Desktop sessions, with their Desktop title, activity time, and archive state.

Claude Code `/rename` titles and `/color` colors are imported. Discovery reads
at most 64 MiB of transcript metadata across 10,000 files; past that, the last
page reports `DISCOVERY_TRUNCATED`. Search by exact session ID to find
sessions beyond that limit. Rows are grouped by host and refresh every two
minutes while visible; use **Load more sessions** and **Load older transcript
items** for more history. Catalog clients use `sessions.catalog.list` and
`sessions.catalog.read` (`operator.read`).

A native macOS node advertises the read-only Claude session commands when its
Claude projects directory exists; approve the node pairing upgrade when they
first appear. On a multi-user Gateway, non-admins see only rows adopted by their
own profile; see [Multi-user mode](/concepts/multi-user).

Typing in the composer on a Gateway-local `claude-cli` row calls
`sessions.catalog.continue` (`operator.write`). OpenClaw imports up to 200
visible items or 512 KiB into a new session and resumes with
`--fork-session`, so the source session stays untouched.

To make a headless node's Claude CLI rows continuable, enable this node-local
setting and restart the node host:

```json5
{
  nodeHost: {
    agentRuns: {
      claude: { enabled: true },
    },
  },
}
```

The node then advertises `agent.cli.claude.run.v1` (when its `claude`
executable resolves) and runs `claude -p` with its own files and login, under
its exec approval policy. Node continuation is one-shot, omits Gateway MCP and
skills, and rejects attachments and images. Claude Desktop rows and native
macOS app nodes are view-only. OpenClaw never modifies Desktop metadata or
archives Claude sessions. See
[Nodes: Claude sessions and transcripts](/nodes/session-catalogs#claude-sessions-and-transcripts).

## Advanced configuration

<AccordionGroup>
  <Accordion title="Fast mode">
    For Fable 5.2, Opus 5.5, Opus 5, Opus 4.8, and newer Claude models, `/fast`
    uses Anthropic's native fast mode on direct API-key requests to
    `api.anthropic.com`. If Anthropic rejects the `speed` parameter for a model,
    OpenClaw resends at standard speed and stops offering fast mode for it, including
    after a restart. That one resent request is estimated at fast-mode prices.

    | Command | Maps to |
    | --- | --- |
    | `/fast on` | `speed: "fast"` plus `fast-mode-2026-02-01` |
    | `/fast off` | Standard speed; no `speed` field |

    ```json5
    {
      agents: {
        defaults: {
          models: {
            "anthropic/claude-opus-5": {
              params: { fastMode: true },
            },
          },
        },
      },
    }
    ```

    - Native fast mode (research preview, up to 2.5x output throughput) costs twice the standard rates, for example `$16/$80` per million input/output tokens for Fable 5.2, `$8/$40` for Opus 5.5, and `$10/$50` for Opus 5 and Opus 4.8. OpenClaw's estimate also doubles cache pricing.
    - On Claude CLI, `/fast on` launches Claude Code with `--fast-mode on` for models whose menu reports fast mode; Claude Code falls back to standard speed if refused.
    - OAuth/subscription-token API requests, proxies, Bedrock, Vertex, and Foundry never receive the beta or `speed` field.
    - Accounts need fast-mode access and a non-zero fast-mode rate limit; otherwise Anthropic returns a fast-specific `429`.
    - For other direct Anthropic models, `/fast on` maps to `service_tier: "auto"` and off to `service_tier: "standard_only"`. Explicit `serviceTier` or `service_tier` params override `/fast`.
    - Sonnet 5.5 and Sonnet 5 support neither fast mode nor Priority Tier. The Control UI disables Fast where it has no effect.

  </Accordion>

  <Accordion title="Media understanding (image and PDF)">
    The bundled Anthropic plugin registers image and PDF understanding from the
    configured Anthropic auth. No extra config is needed. Default model:
    `claude-opus-5-5`.
  </Accordion>

  <Accordion title="1M context window">
    The Claude 5.x models above, plus Opus 4.8, Opus 4.7, Opus 4.6, and Sonnet
    4.6, get a 1M context window automatically; no `params.context1m` needed.
    `params.context1m: true` is a harmless no-op for them, and OpenClaw drops the
    retired `context-1m-2025-08-07` beta from `anthropicBeta` config. Older
    unsupported Claude models keep their normal window. Long context requires
    access on your Anthropic credential.

    Claude CLI (`claude-cli/*`) has its own context budget: for older models
    such as Sonnet 4.6, an eligible `[1m]` model ref or `params.context1m: true`
    selects a 1M budget. See
    [Claude Code extended context](https://code.claude.com/docs/en/model-config#extended-context).

  </Accordion>

  <Accordion title="Claude Code native subagents and web search on managed turns">
    `plugins.entries.anthropic.config.managedNativeTools` chooses the Claude Code
    tools kept on OpenClaw-managed `claude-cli` turns. Accepted values: `Agent`,
    `Workflow`, `WebSearch`.

    | Key | Type | Default | Description |
    | --- | --- | --- | --- |
    | `default` | string[] | `["WebSearch"]` | List for every agent. `[]` turns native web search off. |
    | `agents.<id>` | string[] | | Replaces the list for one agent. |

    `WebSearch` is Claude Code's server-side search, billed to the Claude login.
    It is kept only while the agent's tool policy allows `web_search`, web search
    is enabled, and no `tools.web.search.provider` is pinned; it then replaces
    OpenClaw's `web_search`.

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

    Scope and limitations: [CLI backends](/gateway/cli-backends#keeping-claude-code-orchestration-tools-on-managed-turns).

  </Accordion>
</AccordionGroup>

## Troubleshooting

<AccordionGroup>
  <Accordion title="Claude CLI login could not be verified">
    OpenClaw waits up to 10 seconds for `claude auth status --json`. A timeout
    does not mean you are logged out. Run that command as the Gateway user on the
    same host, then retry setup. If it reports `loggedIn: false`, run
    `claude auth login` first.
  </Accordion>

  <Accordion title="Claude CLI OAuth session expired or could not be refreshed">
    Run as the Gateway user on the Gateway host, then retry the turn:

    ```bash
    claude auth status --text
    claude auth login
    ```

    A model picker may show the previous sign-in state on its first read. Do not
    copy an OAuth token into OpenClaw.

  </Accordion>

  <Accordion title="401 errors / token suddenly invalid">
    Anthropic token auth expires and can be revoked. For new setups, use an Anthropic API key instead.
  </Accordion>

  <Accordion title='No API key found for provider "anthropic"'>
    Agents read shared auth profiles, with agent-local profiles overriding shared ones with the same ID. Check the agent with `openclaw models status --agent <agentId>`. If no usable credential exists, configure an Anthropic API key on the Gateway host or set up auth for that agent. Copy flows follow the [agent copy portability policy](/auth-credential-semantics#agent-copy-portability).

    Native Claude CLI logins are not in the OpenClaw auth store; use the [Claude CLI setup](/providers/anthropic#getting-started).

  </Accordion>

  <Accordion title='No credentials found for profile "anthropic:default"'>
    Run `openclaw models status` to see which auth profile is active. Re-run onboarding, or configure an API key for that profile path.
  </Accordion>

  <Accordion title="No available auth profile (all in cooldown)">
    Check `openclaw models status --json` for `auth.unusableProfiles`. Cooldowns can be model-scoped, so a sibling Anthropic model may still work. Add another Anthropic profile or wait for cooldown.
  </Accordion>
</AccordionGroup>

More help: [Troubleshooting](/help/troubleshooting) and [FAQ](/help/faq).

## Related

<CardGroup cols={2}>
  <Card title="Model selection" href="/concepts/model-providers" icon="layers">
    Choosing providers, model refs, and failover behavior.
  </Card>
  <Card title="CLI backends" href="/gateway/cli-backends" icon="terminal">
    Claude CLI backend setup and runtime details.
  </Card>
  <Card title="Prompt caching" href="/reference/prompt-caching" icon="database">
    How prompt caching works across providers.
  </Card>
  <Card title="OAuth and auth" href="/gateway/authentication" icon="key">
    Auth details and credential reuse rules.
  </Card>
  <Card title="Claude Max API proxy" href="/providers/claude-max-api-proxy" icon="shuffle">
    Community proxy exposing Claude subscription credentials as an OpenAI-compatible endpoint.
  </Card>
  <Card title="Anthropic plugin reference" href="/plugins/reference/anthropic" icon="plug">
    Anthropic models, Claude CLI, and the native Claude session catalog.
  </Card>
</CardGroup>
