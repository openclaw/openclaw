---
summary: "Use Anthropic Claude via API keys or Claude CLI in OpenClaw"
read_when:
  - You want to use Anthropic models in OpenClaw
  - You want to browse Claude CLI or Claude Desktop sessions across paired computers
title: "Anthropic"
---

Anthropic builds the **Claude** model family. OpenClaw supports two auth routes:

- **API key** - Anthropic API access with usage-based billing
- **Claude CLI** - reuse an existing Claude Code login through the installed executable on the same host

## Connect a Claude subscription in Models

Choose **Connect → Claude → Use my Claude subscription**. OpenClaw checks Claude
Code on the Gateway, shows the reported account, and asks you to confirm it.
Claude handles browser approval and validates any return code; OpenClaw never
asks for your Claude password. A different account gets a separate Claude Code
configuration directory instead of replacing the Gateway's existing native login.

If Claude Code is missing, the administrator-admitted connection dialog asks
before downloading and running Anthropic's official per-user native installer
on the named Gateway. It does not use sudo, elevate permissions, or bypass
PowerShell execution policy. Supported installer targets are macOS, Linux/WSL,
and Windows on x64 or ARM64; Anthropic's OS requirements still apply. Unix
hosts need Bash and curl or wget; Windows needs PowerShell. Missing OS
prerequisites, restricted execution policy, download failures, or unwritable
home directories remain explicit setup errors, not API-key fallback.

The dialog checks the installed executable and continues to sign-in without
restarting the Gateway. Installing software does not connect an account or
select a model. Cancelling stops the owned installer, but does not uninstall
software it already installed. On a remote Gateway all installation happens
there under its OS user, never on the computer running your browser.

### Installation ownership and platform limits

Anthropic owns the installer, supported OS versions, binary layout, and native
updates. OpenClaw only adapts its official shell or PowerShell installer to the
existing consent and process lifecycle. It installs only when the executable is
missing: it does not take over existing package-managed installations, install
shells, repair distributions, elevate permissions, or relax execution policy.

- **macOS:** the Gateway service must use the intended OS user's home and have
  access to that user's native credential storage. Executable discovery does
  not prove Keychain login is available; OpenClaw does not unlock Keychain.
- **Windows:** native installation uses PowerShell under the Gateway user and
  honors its script policy. A service account's installation and credentials
  are separate from the person using the browser.
- **WSL:** a Gateway running in WSL uses the Linux installer inside that
  distribution, not the Windows installation or browser user's credentials.
- **Containers/read-only hosts:** installation needs a writable Gateway home.
  Persist that home and OpenClaw state, including native account directories,
  across container replacement. Read-only deployments must provision the CLI
  externally; sign-in still needs writable persistent native credential storage.

Choose a model from that account's native menu. **Verify only** tests it without
changing your current model or connection. **Verify and switch** tests the exact
account and model, then selects it for new chats on the chosen Claw. The switch
binds a stop-on-failure policy to that account: a subscription failure stops rather
than selecting an API fallback. Existing configured fallback lists and API credentials
remain saved. Existing chats keep their original account reference and native
configuration directory. Chats using the Gateway’s existing native login or
environment/config API credentials do not inherit the newly connected account,
including on later switches. Connecting a different account uses a separate directory.

To restore an expired login used by an older chat, choose its saved account, then
choose **Sign in again to this account** if Claude Code still reports its identity.
The renewal action is available even when the saved account appears signed in.
OpenClaw asks before Claude Code updates that native login because
existing chats or other Claude Code users on the same OS account may share it.
The reported account and organization must match the saved reference. Existing
chats can then retry without changing their model or account selection. Cancelling
cannot undo a sign-in that Claude Code has already saved.

If setup is cancelled or the Gateway restarts after Claude Code saves a new native
login but before OpenClaw saves its reference, reopen Connect. Native logins in
this Claw's account directory appear as **Interrupted Claude sign-in**, with their
start time. Choose one to check its account. If Claude Code finished authorization,
confirm the reported account to finish connecting without another browser approval.
An authorization that Claude Code has not finished must start again;
the old authorization prompt is not resumed. No model changes until verification
and explicit selection complete.

OpenClaw stores a non-secret reference to the native configuration directory and
reported account, not a copy of Claude's tokens. The native runtime refuses an
account mismatch or non-subscription login before dispatch. Claude Code still
owns sign-in, refresh, and credential storage. Removing an OpenClaw reference is
not a provider-side sign-out. Requests using Claude Code's own login keep their
stop-on-failure policy even after an OpenClaw reference is removed. Explicitly
forwarded API credentials retain their existing fallback behavior.
These account references are Gateway-local; paired-node
execution is refused rather than borrowing the node's native login.

Subscription access is what Claude Code reports, not a guarantee of included
allowance or an invoice audit. Anthropic may charge third-party usage to paid
usage credits even when subscription quota remains. OpenClaw does not enable
paid credits, change caller identity, or retry through an API key to bypass a
provider refusal. This stop policy applies to the selected model request, not to
separately configured utility-model calls, which can still use their existing API
connection and be billed separately. If sign-in succeeds but model listing or verification fails,
no model is switched; the dialog reports that no usable model was verified.

The official binary and its built-in authentication methods remain unmodified.
End users must use their own credentials. Hosting Claude Code for others is
subject to [Anthropic's Commercial Terms and hosting conditions](https://code.claude.com/docs/en/legal-and-compliance),
including no resale or intermediation of end-user usage. This integration is
not a statement of Anthropic approval or a promise of subscription billing.
Anthropic's [plan-usage guidance](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)
and [third-party authentication/billing policy](https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account)
address different conditions; a successful small test does not establish how
future full conversations will be classified or charged.

## Choose a model route

The model picker shows each Claude model once per route. API and Claude CLI are
not interchangeable billing choices: `anthropic/*` is the standard model
identity and can run through either runtime; `claude-cli/*` selects the native
Claude runtime explicitly. When a configured `anthropic/*` model already runs
through Claude CLI, the picker omits its matching `claude-cli/*` entry, unless the
agent's model policy or a Gateway role allows that `claude-cli/*` entry but not
the `anthropic/*` one.

- **API / API · OpenClaw** uses the configured Anthropic API connection.
- **Claude CLI / Claude CLI · native** runs through Claude Code, using its native
  login or a selected saved account.
- **Configured route** means the picker does not have a resolved runtime to show.
  The provider name alone is not proof of API or subscription billing.
  An Anthropic Default row also uses this label when it will clear a pinned session runtime:
  the current session route does not describe the configured route being restored.

For native login, the web picker's Claude CLI group reads the billing label from
Claude Code's `claude auth status --json`: a Claude account shows its recognized
plan or **Subscription**, API authentication shows **API**, and an unrecognized
login type shows **Native login**. An explicitly selected saved account takes
precedence. This does not import a saved account or change who manages login
and token refresh.

The web picker shows route details on hover or keyboard focus. Telegram `/models`
shows route guidance before selection and labels models when their runtime is
known. Model IDs and explicit runtime choices remain unchanged.

Check the selected account as well as the runtime. An API key explicitly selected
for Claude CLI still uses separate API billing. A Claude CLI selection does not
silently switch to the direct API if the executable cannot run.

## Claude Haiku 5.5

Select `anthropic/claude-haiku-5-5` for API access or
`claude-cli/claude-haiku-5-5` for an existing Claude Code login. The `haiku`
alias and Anthropic's default utility model use Haiku 5.5; explicit Haiku 4.5
refs remain available.

Haiku 5.5 supports text and image input, a 1M context window, and up to 128K
output tokens. Thinking defaults to adaptive at medium effort. Available levels
are `off`, `low`, `medium`, `high`, `xhigh`, and `max`; `minimal` maps to `low`.
OpenClaw omits unsupported sampling parameters and preserves signed thinking
for same-model replay. It does not enable native fast mode, Priority Tier, or
server-side fallback for this model.

API pricing is $0.10 / $0.50 per million input / output tokens for prompts up
to 100K tokens and $0.50 / $2.50 above that threshold. Cache reads and writes
use the corresponding tier. Claude CLI retains subscription accounting.
See Anthropic's [Haiku 5.5 migration guide](https://platform.claude.com/docs/en/models/haiku-5-5/migration-guide)
for the new tokenizer and account-bound thinking requirements.

## Usage and cost tracking

OpenClaw detects the available Anthropic credential and selects the matching usage surface:

- OpenClaw-managed subscription/setup credentials show quota windows and optional extra-usage budget.
- File-backed native Claude CLI logins show the same quota windows on demand (`/status`, `openclaw status --usage`, Control UI **Usage**) when no other Anthropic credential reports them and config routes Claude through `claude-cli`. Quota is fetched directly from Anthropic's usage endpoint and stays local (`openclaw models status` only prints usage next to stored OAuth/token profiles).
- `ANTHROPIC_ADMIN_KEY` or `ANTHROPIC_ADMIN_API_KEY` shows 30 days of provider-reported organization cost and Messages API usage in Control UI **Usage**, including daily spend, token/cache totals, top models, and cost categories.
- An `sk-ant-admin...` credential stored in the Anthropic provider profile is detected as an Admin API key automatically.

Admin API cost history comes from Anthropic's [Usage and Cost API](https://platform.claude.com/docs/en/manage-claude/usage-cost-api). It is actual provider billing, separate from OpenClaw's session-derived estimated cost.

<Warning>
Claude Code owns its existing login and subscription; OpenClaw does not persist
or refresh that login. Agent SDK and `claude -p`
usage currently draw from the signed-in subscription's limits. API-key auth
uses separate pay-as-you-go billing and is preferable for shared automation or
predictable production spend.

Anthropic's current support articles can change this behavior without an
OpenClaw release:

- [Claude Code CLI reference](https://code.claude.com/docs/en/cli-usage)
- [Use the Claude Agent SDK with your Claude plan](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)
- [Use Claude Code with your Pro or Max plan](https://support.claude.com/en/articles/11145838-use-claude-code-with-your-pro-or-max-plan)
- [Use Claude Code with your Team or Enterprise plan](https://support.claude.com/en/articles/11845131-using-claude-code-with-your-team-or-enterprise-plan)
- [Manage Claude Code costs](https://code.claude.com/docs/en/costs)

</Warning>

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

        API-key setup asks for an optional **Anthropic workspace ID**. If your key
        is not scoped to a workspace, enter its `wrkspc_...` ID from the Claude
        Console. Leave it blank for a workspace-scoped key. Existing workspace
        headers are preserved.

        This is a provider account setting, separate from an agent's local
        workspace directory. It applies to all requests through the configured
        Anthropic provider. Use workspace-scoped keys or separate provider
        configurations when accounts need different workspaces.

        For non-interactive setup, configure
        `models.providers.anthropic.headers["anthropic-workspace-id"]` beforehand.
        See [Anthropic authentication](https://platform.claude.com/docs/en/manage-claude/authentication#select-a-workspace).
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
        OpenClaw communicates directly with the installed Claude Code executable.
        Verify that Claude Code is installed and up to date:

        ```bash
        claude --version
        claude auth status --text
        ```

        If Claude is not logged in, authenticate once as the Gateway user:

        ```bash
        claude auth login
        ```

        If the installed build is incompatible, update Claude Code and restart
        OpenClaw so the gateway launches the new binary:

        ```bash
        claude update
        ```
      </Step>
      <Step title="Run onboarding">
        ```bash
        openclaw onboard
        # choose: Claude CLI
        ```

        Normal agent turns use the installed, authenticated Claude Code executable
        through OpenClaw's direct CLI transport. OpenClaw uses a non-secret route
        marker and never reads, persists, refreshes, selects, or forwards the
        native login tokens. Claude owns the login and token refresh lifecycle.
        Gateway startup shares the native login check across agent workspaces using
        the same config and environment. Checks use `claude auth status --json`;
        an explicit logged-out response or a `claude` executable missing from
        `PATH` blocks the native route, while a timeout or unreadable response
        allows Claude to try the request. Captures expire
        after one minute. Model lists, chat model pickers, and `/model` recheck an
        expired capture, and spawn admission rechecks an unavailable native login
        immediately, so signing in after Gateway start does not require a restart.

        For native-login users, the model picker reads Claude Code's own model menu
        in the background, without sending a prompt or using an inference turn.
        It shows unique native model IDs as `anthropic/<id>` on the Claude CLI
        runtime, with the effort levels reported by Claude Code. Models that allow
        thinking to be disabled also offer `/think off`, independently of those
        effort levels. Claude Code's menu reports which models allow disabled
        thinking and which support fast mode; OpenClaw reads those flags instead of
        model-name rules.
        Account and organization restrictions therefore affect the menu. The hosted
        OpenClaw catalog adds metadata only to those exact IDs; it cannot add native models.
        New native models do not require an OpenClaw upgrade or a catalog edit.

        Before the first discovery completes, only already configured or selected
        models are available through the native route. Pickers never wait for the
        subprocess. Existing configured and selected IDs remain listed and runnable,
        including older IDs absent from the menu; deprecated rows stay hidden.
        Use `openclaw models list --refresh --provider anthropic` to request fresh
        discovery. API-only users and users with both API and native credentials
        keep their existing API catalog behavior.

        If a menu refresh fails temporarily, the picker keeps the last accepted
        menu for the same authentication state. A successful refresh replaces
        that menu, including when access becomes more restrictive. Changing
        authentication discards the retained menu.

        New sessions select saved subscription credentials by account order and
        use protected file-descriptor forwarding, including tokens saved with
        `openclaw models auth paste-token --provider anthropic`. API keys saved for
        the `anthropic` provider require an explicit account selection for CLI
        forwarding. Saved subscription accounts also make configured Claude CLI
        models available in the picker without a native `claude auth login`;
        switching models preserves the configured Claude CLI runtime.
        Existing sessions keep their account until you select another
        or remove its saved profile. Schema-valid native calls pass through
        OpenClaw's `before_tool_call` policy; OpenClaw's exec approvals do not
        gate Claude's own tools. Isolated side-question completions and
        paired-node execution retain the supervised CLI path.

        Consecutive agent turns reuse the same warm Claude Code subprocess
        when their authenticated session and execution policy
        match. If that process ends or the gateway restarts, the next turn
        resumes the persisted Claude Code session.

        An explicit Claude CLI model selection stays on that runtime across resumed
        turns. If the executable cannot run, the selection fails instead of switching
        to direct Anthropic API access. Selecting an API route or forwarding an API
        key through an explicit account selection remains a separate billing choice.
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
    Claude CLI reuse expects the OpenClaw process to run on the same host as the
    Claude CLI login. Docker installs can persist a container home and log in to
    Claude Code there; see
    [Claude CLI backend in Docker](/install/docker#claude-cli-backend-in-docker).
    Other container installs such as [Podman](/install/podman) do not mount host
    `~/.claude` into setup or runtime; use an Anthropic API key there, or choose
    a provider with OpenClaw-managed OAuth such as
    [OpenAI Codex](/providers/openai).
    </Warning>

    ### Get a setup token

    Run `claude setup-token` on any machine with Claude Code installed. It prints
    a long-lived token starting with `sk-ant-oat01-`.

    During onboarding, paste the token in the macOS app by choosing
    **Anthropic setup-token** under **Connect with an API key or token**, or use:

    ```bash
    openclaw models auth login --provider anthropic --method setup-token
    ```

    Direct Messages API requests using a setup token advertise a Claude Code
    client version, or the installed CLI version when newer. Anthropic uses that
    identity to gate newer models. When Anthropic rejects a request because the
    version is too old, OpenClaw adopts the version named in the rejection,
    resends the request once, and keeps that version for later requests until
    the process restarts. A new model therefore needs no OpenClaw update; each
    new process pays for at most one rejected request. Discovery is
    shared with the CLI backend and cached for the resolved executable file.
    After an in-place update or symlink change, the next request checks the new
    file without a Gateway restart. Failed checks keep the floor until the
    executable changes. Native-install fallback locations outside `PATH` keep
    their existing process-scoped lookup. API-key requests do not run the check.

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

    Legacy `claude-cli/claude-opus-4-7` model refs still work for
    compatibility, but new config should keep provider/model selection as
    `anthropic/*` and put the execution backend in provider/model runtime policy.

    ### Billing and `claude -p`

    Anthropic currently treats Agent SDK and non-interactive CLI invocations as
    programmatic usage:

    - Anthropic's June 15, 2026 support update paused the previously announced
      separate Agent SDK credit plan.
    - Subscription-plan Claude Agent SDK, `claude -p`, and third-party app usage
      still draw from the signed-in subscription's usage limits.
    - The previously announced monthly Agent SDK credit is not available while
      Anthropic revises that plan.
    - Console/API-key logins use pay-as-you-go API billing and do not receive
      the subscription Agent SDK credit.

    Anthropic can change Claude Code billing and rate-limit behavior without an
    OpenClaw release. Check `claude auth status`, `/status`, and
    Anthropic's linked docs when billing predictability matters.

    <Tip>
    For shared production automation, use an Anthropic API key instead of
    Claude CLI. OpenClaw also supports subscription-style options from
    [OpenAI Codex](/providers/openai), [Qwen Cloud](/providers/qwen),
    [MiniMax](/providers/minimax), and [Z.AI / GLM](/providers/zai).
    </Tip>

  </Tab>
</Tabs>

## Use Claude Opus 5.5

After setting up either auth route above, select the standard model ref:

```bash
openclaw models set anthropic/claude-opus-5-5
```

The bare `opus` alias and explicit aliases `opus-5.5` / `opus-5-5` select this model.
Fresh API and Claude CLI setup defaults to Opus 5.5; existing version-pinned
models and authored aliases remain unchanged.

For Claude CLI authentication, keep the standard ref and select the CLI runtime:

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

The API and Claude CLI catalogs expose a 1,000,000-token context window and
128,000-token output limit. API pricing is `$4/$20` per million input/output
tokens, with `$0.20` cache reads and `$5` five-minute cache writes. See
Anthropic's [Opus 5.5 specifications](https://platform.claude.com/docs/en/models/opus-5-5/overview).

Opus 5.5 always uses adaptive thinking. OpenClaw defaults to `medium` and offers
`low`, `medium`, `high`, `xhigh`, and `max`. Stored `off` and `minimal` settings
map to `low`; stored `adaptive` uses the `medium` default. Use `/think low`
to reduce thinking effort. OpenClaw omits manual thinking budgets, custom
sampling parameters, assistant prefills, and Priority Tier.

Forced tool choices become `auto`; state in the prompt when a particular tool
must run. Opus 5.5 also binds retained thinking to its conversation prefix.
OpenClaw applies the append-only context and retained-thinking repair described
under [Tool calls and retained thinking](/providers/anthropic#tool-calls-and-retained-thinking).
See Anthropic's [migration guide](https://platform.claude.com/docs/en/models/opus-5-5/migration-guide)
for model-switching and response-shape changes.

## Use Claude Sonnet 5.5

After setting up either auth route above, select the standard model ref:

```bash
openclaw models set anthropic/claude-sonnet-5-5
```

The bare `sonnet` alias and explicit aliases `sonnet-5.5` / `sonnet-5-5` select
this model. Fresh API and Claude CLI setup still defaults to Opus 5.5; select
Sonnet 5.5 explicitly. Existing version-pinned models and authored aliases
remain unchanged. Use `sonnet-5` to keep Sonnet 5.

For Claude CLI authentication, keep the standard ref and select the CLI runtime:

```json5
{
  agents: {
    defaults: {
      model: { primary: "anthropic/claude-sonnet-5-5" },
      models: {
        "anthropic/claude-sonnet-5-5": {
          agentRuntime: { id: "claude-cli" },
        },
      },
    },
  },
}
```

The API and Claude CLI catalogs expose a 1,000,000-token context window and
128,000-token output limit. Sonnet 5.5 supports image and PDF input. API pricing
is `$2/$10` per million input/output tokens, with `$0.20` cache reads and `$2.50`
five-minute cache writes, the same rates as Sonnet 5. See Anthropic's
[Sonnet 5.5 specifications](https://platform.claude.com/docs/en/models/sonnet-5-5/overview).

Sonnet 5.5 uses adaptive thinking at `high` effort by default. OpenClaw offers
`off`, `low`, `medium`, `high`, `xhigh`, and `max`. `/think off` sends Anthropic's
`between_tools` setting: it disables up-front thinking, while notes between tool
calls still return as ordinary text. New `/think minimal` and `/think adaptive`
directives are rejected with the supported choices; stored `minimal` maps to
`low`, and stored `adaptive` uses the `high` default. Use `/think default` to
restore that default. OpenClaw omits manual thinking budgets, custom sampling
parameters, and assistant prefills. Sonnet 5.5 supports neither native fast mode
nor Priority Tier.

Forced tool choices become `auto`, including with `/think off`; state in the
prompt when a particular tool must run. Sonnet 5.5 binds retained thinking to its
conversation prefix. OpenClaw applies the append-only context and
retained-thinking repair described under
[Tool calls and retained thinking](/providers/anthropic#tool-calls-and-retained-thinking).
A session moving onto Sonnet 5.5 keeps reasoning from Sonnet 5 or Claude 4.x
models, but not from Opus 5, Opus 5.5, Fable, or Mythos. No other model reads
Sonnet 5.5 reasoning. Direct API-key requests opt into Anthropic's safety
fallback to Sonnet 5 for `cyber` and `frontier_llm` declines, at the same price.
See Anthropic's [migration guide](https://platform.claude.com/docs/en/models/sonnet-5-5/migration-guide)
for model-switching and response-shape changes.

## Use Claude Fable 5.1

After setting up either auth route above, select the standard model ref:

```bash
openclaw models set anthropic/claude-fable-5-1
```

For Claude CLI authentication, keep that same ref and select the CLI runtime:

```json5
{
  agents: {
    defaults: {
      model: { primary: "anthropic/claude-fable-5-1" },
      models: {
        "anthropic/claude-fable-5-1": {
          agentRuntime: { id: "claude-cli" },
        },
      },
    },
  },
}
```

The API and Claude CLI catalogs expose a 1,000,000-token context window and
128,000-token output limit. Fable 5.1 always uses adaptive thinking. OpenClaw defaults to
`medium`, with native `low`, `medium`, `high`, `xhigh`, and `max` effort available.
For API-key billing, input and output remain `$10/$50` per million tokens;
cache reads cost `$0.25` per million tokens, one quarter of Fable 5's rate.
See Anthropic's [Fable 5.1 specifications](https://platform.claude.com/docs/en/models/fable-5-1/overview).

The bare `fable` alias now selects `anthropic/claude-fable-5-1`. Explicit
`fable-5` and `anthropic/claude-fable-5` selections still use Fable 5; OpenClaw
does not rewrite them to Fable 5.1.

### Tool calls and retained thinking

Fable 5.1 accepts automatic or disabled tool use, not forced tool calls.
OpenClaw's Anthropic adapter converts a forced tool choice to `auto`
when thinking is enabled. State in the prompt when a particular tool must run;
see Anthropic's [migration guide](https://platform.claude.com/docs/en/models/fable-5-1/migration-guide).

Opus 5.5, Sonnet 5.5, Fable, and Mythos return
[progress updates](https://platform.claude.com/docs/en/build-with-claude/thinking#progress-updates)
(the short notes they write between tool calls) as signed `thinking` blocks.
OpenClaw shows them as normal replies, so what the model says while it keeps
working appears in chat. On the next request, OpenClaw sends the original signed
block back unchanged.

Fable 5.1 binds retained thinking to the preceding system prompt, tools, and
chat history. Changing that prefix can invalidate later thinking blocks.
OpenClaw pins the complete system prompt on every Anthropic route and preserves
earlier runtime context in its original user-side position. Tool loops, retries,
and later turns append to that history instead of moving or replacing context.

Workspace instructions, skills, and permission changes arrive as appended prompt
updates. The transport chooses their supported role. Direct Anthropic API-key
routes that support mid-conversation system messages use that channel for
persistent prompt updates, not runtime facts. Other routes use user-role notes.

Changing the provider, model, transport, or selected personal profile, or
compacting the session, starts a new prefix series. After a Gateway restart,
the saved series continues and refreshed sections arrive as appended updates.
Runtime context remains in the context window until compaction.
Messages API routes preserve consecutive user turns. Bedrock Converse merges
them in its wire format.

Provider plugins cannot disable runtime-context retention. The legacy
`appendOnlyRuntimeContext` and `inHistorySystemUpdates` replay-policy fields are
deprecated and ignored. Fallback attempts preserve the original user message
and attachments without submitting them again.
See [Session prefix stability](/reference/prompt-caching#session-prefix-stability).

Direct Anthropic API-key requests and Amazon Bedrock Claude requests with
adaptive thinking send the `thinking-binding-controls-2026-08-01` beta and
`thinking.block_binding.prefix_mismatch_behavior: "drop_block"`. Anthropic drops
invalidated replayed thinking server-side; on direct API-key requests OpenClaw
also logs a warning with the count and up to five affected paths. These controls
are not sent for OAuth, proxies, Bedrock GovCloud, Vertex, Foundry, or
budget-based, disabled, or `between_tools` thinking.
Client-side compaction drops stale thinking from every later request; a provider-confirmed
thinking rejection can still trigger one retry without prior thinking and
persist the successful repair. Adaptive mode remains enabled,
but a response may contain no thinking block. Integrations that build Messages API
requests directly should follow Anthropic's [preserved-thinking rules](https://platform.claude.com/docs/en/build-with-claude/thinking#preserved-thinking).

With `contextPruning.mode: "cache-ttl"`, direct Anthropic API-key requests use
[server-side tool-result clearing](/concepts/session-pruning#direct-anthropic-api-key-requests).
Anthropic's server-side clearing and compaction never invalidate Fable 5.1
thinking: the prefix check uses the history sent by the client, before those
server edits. See Anthropic's [context-editing contract](https://platform.claude.com/docs/en/build-with-claude/context-editing).
On other eligible routes, a client-side prune is a one-time prefix edit. OpenClaw
retains that projection for later requests, so pruning does not flip back to the
original bytes and invalidate newly created thinking. Earlier thinking affected
by a client-side edit is handled by `drop_block` where the binding controls above
apply, or by the existing rejection-and-repair path elsewhere.

Prefix-bound thinking is also bound to the model that produced it: the
system prompt and tools change with the model, so those blocks cannot follow a
model switch. When a session moves to another Claude model, OpenClaw omits
earlier prefix-bound thinking (for example Fable 5.2, Fable 5.1, Opus 5.5, and
Sonnet 5.5 blocks) and keeps thinking from older, unbound generations. Anthropic
drops any kept block the new model cannot read, unbilled, so OpenClaw keeps no
table of which model reads which. Switching away and back does not restore the
pre-switch reasoning of a prefix-binding model when the switch changed the
system prompt. On direct API-key and Bedrock routes Anthropic drops such blocks
server-side (direct API-key routes also log the drop); elsewhere, organizations
that enforce the prefix check reject the request once and the embedded runtime
retries without prior
thinking. Changing the thinking level with `/think` has the same effect. Pick
the model and thinking level when you start the session when reasoning
continuity matters.

## Claude sessions across computers

The bundled Anthropic plugin adds a **Claude Code** group to the normal sessions
sidebar. Rows open in the normal Chat pane. It discovers non-archived Claude
Code sessions on the Gateway and on connected node hosts:

- Claude CLI sessions come from valid project-index records. For unindexed
  transcripts, a bounded metadata fallback recognizes concurrent non-sidechain
  interactive (`cli`) and headless Agent SDK CLI (`sdk-cli`) sessions under
  `~/.claude/projects/`. Gateway-side discovery also recognizes bidirectional
  stream-json (`sdk-ts`) sessions; the native macOS node reader does not.
- Claude Desktop sessions use the Desktop title, activity time, and
  archive state when its metadata points to the same Claude Code session ID.
- A CLI-only session has no archive flag, so it remains visible while its
  transcript is present.

Claude Code `/rename` titles take precedence over automatic titles and the first
prompt. `/color` imports the matching session color; cleared or unrecognized
colors stay unset. Discovery reads a bounded transcript prefix and tail, so recent
metadata appended to large transcripts is included without reading the entire
history. Metadata outside those windows may be unavailable. Desktop rows retain
their Desktop title and remain colorless.

Routine discovery reads at most 64 MiB of transcript metadata across 10,000 files.
If it reaches either limit, the final discovered page reports `DISCOVERY_TRUNCATED`
instead of claiming the inventory is complete. Search by an exact session ID to
look up matching transcripts independently of that frontier; reading, continuing,
and opening a known session in a terminal use the same bounded lookup. Per-file
metadata windows and normal path, sidechain, and archive checks still apply.

No additional OpenClaw config is required for discovery. The Anthropic plugin
is bundled and enabled by default; a native macOS node advertises the read-only
Claude session commands when the local Claude projects directory exists
(`$CLAUDE_CONFIG_DIR/projects/` when `CLAUDE_CONFIG_DIR` is set, otherwise
`~/.claude/projects/`, matching Gateway-side discovery).
Approve the node pairing upgrade when those commands first appear.

The sidebar groups rows by their Gateway or paired-node host and shows each
host's newest bounded page as soon as that computer answers. It reconciles again
after host-connectivity changes, when the page becomes visible, and every two
minutes while visible, so Claude sessions created outside OpenClaw appear
without a reload. Discovery pauses while hidden. Use **Load more
sessions** below a catalog group to append the next page for every host that has
more history; appended rows stay visible and are re-fetched to the same depth
across refreshes. Catalog clients use `sessions.catalog.list`; opening a row uses
`sessions.catalog.read`.

Those refreshes are cheap on the Gateway: the plugin watches `~/.claude/projects/`
and the Desktop session store for changes instead of re-reading them on every
poll, so an unchanged tree costs no disk access and a change re-reads only the
affected project directory. It re-reads the whole tree at most every five
minutes as a backstop, and falls back to per-request scanning if the platform
cannot provide a file watcher. Desktop metadata also refreshes every 60 seconds
to pick up custom-group changes outside the watched session store.
Desktop metadata caching keeps only bounded catalog fields and PR summaries;
unused MCP configurations and launch snapshots are discarded after each read.
Gateway enumeration keeps each caller isolated;
the plugin reuses its watched filesystem snapshot across those enumerations.

Catalog visibility follows the authenticated Gateway profile. Admin connections
see every discovered Claude row, and solo or shared-secret Gateways remain
unfiltered. On a multi-user Gateway, a non-admin sees only rows already adopted
by their durable profile; unattributed host-discovered Claude CLI and Desktop
rows stay hidden. This is a privacy control within one trusted Gateway domain;
see [Multi-user mode](/concepts/multi-user).

Terminal takeover resolves `claude` from the owning host user's login-shell
PATH before the service/daemon PATH. This keeps app-launched sessions aligned
with the Claude CLI the operator gets in a normal terminal.

Selecting a row reads the newest transcript page first. **Load older transcript
items** follows an opaque byte cursor and reads another bounded section from the
JSONL file instead of loading the entire history. Normal user, assistant,
reasoning, tool-call, and tool-result content is preserved. An individual item
larger than the node/Gateway safety ceiling is clearly marked as truncated.

For a Gateway-local `claude-cli` row, typing in the normal composer calls
`sessions.catalog.continue`. OpenClaw re-resolves the local catalog record,
creates or reuses a model-locked native session, imports at most 200 visible
items or 512 KiB, and seeds the Claude CLI binding. The first turn resumes with
`--fork-session`; Claude assigns the fork a new session ID, so later turns use
the fork and the source session stays untouched.

The new OpenClaw session starts with the catalog title and color. Continuing an
already adopted session preserves any title or color changes made in OpenClaw.

A headless node host can also make its Claude CLI rows continuable by enabling
the node-local setting below and restarting the node host:

```json5
{
  nodeHost: {
    agentRuns: {
      claude: { enabled: true },
    },
  },
}
```

The node advertises `agent.cli.claude.run.v1` only when the setting is enabled
and its local `claude` executable resolves. OpenClaw re-resolves the catalog
record on that node, imports the same bounded history, and binds the adopted
session to the node and catalog-reported working directory. Each turn runs the
node's real `claude -p` process using that node's Claude files and login. The
node's exec approval policy still applies; the Gateway cannot force the opt-in.

Node continuation v1 is one-shot only. It omits Gateway loopback MCP config and
Gateway skills plugin arguments, does not reseed from a Gateway transcript, and
rejects attachments and images. Claude Desktop rows remain view-only. Native
macOS app nodes also remain view-only until the app advertises the run command.

<Note>
Paired-node Claude sessions remain read-only unless the headless node explicitly
advertises `agent.cli.claude.run.v1`. OpenClaw never modifies Claude Desktop
metadata or archives Claude sessions. Catalog list and read use `operator.read`,
while continuation uses `operator.write`. Paired-node command advertisement and
Gateway node policy remain additional requirements for node-backed rows.
</Note>

See [Nodes: Claude sessions and transcripts](/nodes/session-catalogs#claude-sessions-and-transcripts)
for the node command and security boundary.

## Live model discovery

With an Anthropic API key configured, OpenClaw refreshes the Claude catalog from
Anthropic's models endpoint, so newly published models appear without an
OpenClaw release. Models the shipped catalog already describes keep their
published metadata and pricing.

Each listed row carries the thinking and effort capabilities Anthropic
advertises for it (adaptive thinking, whether thinking can be disabled, and
`xhigh`/`max` effort) as `params.claudeCapabilities` on the catalog row.
Request shaping and the offered thinking levels follow those capabilities, so a
new model gets the request shape it accepts on its first turn. Rows without
them (shipped models absent from the listing, configured rows, and catalogs
saved before discovery ran) keep OpenClaw's model-id rules. An unknown model
whose listing carries no capability data stays hidden.
Discovery is advisory: without an API key, or if the endpoint is unreachable,
the shipped catalog is used unchanged.

<a id="thinking-defaults-(claude-opus-5%2C-sonnet-5%2C-mythos-5%2C-fable-5%2C-4.8%2C-and-4.6)" />
<a id="thinking-defaults-claude-opus-5-sonnet-5-mythos-5-fable-5-4-8-and-4-6" />

## Thinking defaults (Claude 5.5, 5, 4.8, and 4.6)

Bare family aliases are rolling: `opus` currently resolves to
`anthropic/claude-opus-5-5`, and `sonnet` resolves to
`anthropic/claude-sonnet-5-5`. Upgrading OpenClaw can move either alias onto a
newer model generation. Pin a version to opt out: `opus-5`, `sonnet-5`,
`claude-opus-5`, `claude-sonnet-5`, and other explicit versioned selections keep
their own model.

`anthropic/claude-opus-5` uses adaptive thinking at `high` effort by default.
Use `/think off` to disable thinking, or `/think xhigh|max` for the model's
higher native effort levels. OpenClaw omits manual thinking budgets, custom
sampling parameters, assistant prefills, and Priority Tier for Opus 5 because
Anthropic does not support those request features on this model. The catalog
publishes its 1,000,000-token context window, 128,000-token output limit, image
input, and `$5/$25` input/output pricing.

`anthropic/claude-sonnet-5` uses the same adaptive-thinking defaults and request
restrictions. The catalog uses Anthropic's standard `$2/$10` input/output pricing
per million tokens. Anthropic canceled the previously scheduled September 2026
increase; see [current model pricing](https://platform.claude.com/docs/en/about-claude/pricing#model-pricing).

`anthropic/claude-fable-5-1` and `anthropic/claude-fable-5` always use adaptive
thinking. OpenClaw defaults both versions to `medium` effort. Anthropic does not allow thinking to be
disabled for these models, so stored `off` and `minimal` settings map to `low`
effort instead. OpenClaw also omits caller-selected sampling parameters for
both Fable versions.

Fable effort controls offer `low`, `medium`, `high`, `xhigh`, and `max`, matching
[Anthropic's effort levels](https://platform.claude.com/docs/en/build-with-claude/effort).
Adaptive thinking is always on; it is not a separate effort choice. Existing
stored `adaptive` selections resolve to OpenClaw's `medium` default. Custom
`anthropic-messages` providers use the same profile, including model IDs with
routing namespaces such as `Claude Gateway/claude-fable-5-1`.

`anthropic/claude-mythos-5` is a limited-access model with the same always-on
adaptive-thinking and five-effort contract. OpenClaw defaults to `high`, maps
stored `off` and `minimal` settings to `low`, and omits caller-selected sampling parameters.
The catalog publishes its 1,000,000-token context window, 128,000-token output
limit, image input, and `$10/$50` input/output pricing.

For Opus 5.5, Sonnet 5.5, Fable, and Mythos, new `/think minimal` and
`/think adaptive` directives are rejected with the supported choices. Use
`/think low` in place of `minimal`,
and `/think default` to use the model's default effort. The remapping above
applies to previously stored settings.

Claude Opus 4.8 keeps thinking off by default in OpenClaw. When you explicitly
enable adaptive thinking with `/think high|xhigh|max`, OpenClaw sends
Anthropic's Opus 4.8 effort values; Claude 4.6 models (Opus 4.6 and Sonnet 4.6)
default to `adaptive`.

Override per-message with `/think:<level>` or in model params:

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

<Note>
Related Anthropic docs:
- [Adaptive thinking](https://platform.claude.com/docs/en/build-with-claude/adaptive-thinking)
- [Extended thinking](https://platform.claude.com/docs/en/build-with-claude/extended-thinking)

</Note>

<a id="safety-refusal-fallback-claude-fable-5" />
<a id="safety-refusal-fallback-(claude-opus-5-and-fable-5)" />
<a id="safety-refusal-fallback-claude-opus-5-and-fable-5" />

## Safety refusal fallback (Claude Opus, Sonnet 5.5, and Fable)

<Warning>
Claude Opus 5.5, Opus 5, Sonnet 5.5, Fable 5.1, and Fable 5 can route a
safety-classifier refusal to another Claude model. OpenClaw opts into Anthropic's recommended per-category
routing for direct API-key requests. A fallback-served turn is billed at the model
that answered. If your policy requires every turn to stay on the requested
model, do not use these models through the automatic fallback path.
</Warning>

### Why this exists

Opus 5.5, Opus 5, Sonnet 5.5, and Fable classifiers return `stop_reason: "refusal"`
on requests in restricted domains. Without a fallback, the turn ends with an error even when
Anthropic has a recommended model for that refusal category.

### How it works

1. For every direct API-key request to `anthropic/claude-opus-5-5`,
   `anthropic/claude-opus-5`, `anthropic/claude-sonnet-5-5`,
   `anthropic/claude-fable-5-1`, or `anthropic/claude-fable-5`, OpenClaw sends the
   `server-side-fallback-2026-07-01` beta header plus
   `fallbacks: "default"`. Anthropic selects the recommended model for the
   reported refusal category. Sonnet 5.5 falls back to Sonnet 5 for `cyber` and
   `frontier_llm` declines.
2. Only a safety-classifier decline triggers the fallback. Rate limits,
   overloads, and server errors behave exactly as before and go through
   OpenClaw's normal [model failover](/concepts/model-failover).
3. The rescue happens inside the same call. A decline before any output is
   invisible apart from latency; the whole answer comes from the serving
   model. On a
   mid-stream decline the partial text is kept as the prefix the fallback
   model continues from, while the declined model's reasoning and tool calls
   are discarded per Anthropic's replay rules (they must not be echoed back or
   executed).
4. If the recommended model declines as well, the turn surfaces the refusal
   as an error. OpenClaw does not retry a final refusal or advance to another
   configured model.

The fallback happens at the Anthropic API level, so the serving model does not
need to be in your configured OpenClaw fallback chain.

### Observability and billing

- A fallback-served turn records a `provider_fallback` diagnostic on the
  assistant message naming `fromModel` and `toModel`, and the message's
  `responseModel` reports the model that answered.
- Anthropic bills the fallback attempt at the serving model's rates. OpenClaw
  prices known Opus 4.8 fallback-served turns at Opus 4.8 rates. Sonnet 5.5
  fallback-served turns on Sonnet 5 keep the requested cost because their rates
  are identical.
- A mid-stream decline additionally bills the already-streamed primary-model partial
  on Anthropic's side; that portion is reported in the API's per-attempt
  usage but not folded into OpenClaw's per-turn estimate.

### Scope

Applies to `anthropic/claude-opus-5-5`, `anthropic/claude-opus-5`,
`anthropic/claude-sonnet-5-5`, `anthropic/claude-fable-5-1`, and
`anthropic/claude-fable-5` with API-key auth against `api.anthropic.com`.
OAuth (including Claude CLI subscription reuse), proxy base URLs, Bedrock,
Vertex, and Foundry requests are unchanged and still surface refusals as errors there.

See Anthropic's [refusals and fallback
guide](https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback)
for the underlying behavior.

## Prompt caching

OpenClaw supports Anthropic's prompt caching feature for API-key auth.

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

    Config merge order:

    1. `agents.defaults.models["provider/model"].params`
    2. `agents.entries.*.params` (matching `id`, overrides by key)

    This lets one agent keep a long-lived cache while another agent on the same model disables caching for bursty/low-reuse traffic.

  </Accordion>

  <Accordion title="Bedrock Claude notes">
    - Anthropic Claude models on Bedrock (`amazon-bedrock/*anthropic.claude*`) accept `cacheRetention` pass-through when configured.
    - Supported Nova models offer opt-in explicit caching: set `cacheRetention` explicitly to `short` or `long` for system/message checkpoints with a five-minute TTL. Unset retention adds no checkpoints. Nova explicit caching has not been live-verified against AWS by OpenClaw maintainers yet. Other non-Claude models remain at `cacheRetention: "none"`; see [Bedrock prompt caching](/reference/prompt-caching#amazon-bedrock) for model IDs, AWS limits, and the live acceptance proof gap.
    - API-key smart defaults also seed `cacheRetention: "short"` for Claude-on-Bedrock refs when no explicit value is set.

  </Accordion>
</AccordionGroup>

## Advanced configuration

<AccordionGroup>
  <Accordion title="Fast mode">
    For Claude Fable 5.2, Opus 5.5, Opus 5, Opus 4.8, and Claude models released after
    this OpenClaw version, OpenClaw's shared `/fast` toggle uses Anthropic's native fast
    mode for direct API-key traffic to `api.anthropic.com`. If Anthropic answers that a
    model does not support the `speed` parameter, OpenClaw resends that request at
    standard speed and stops offering native fast mode for the model, including after a
    restart. That one resent request is estimated at fast-mode prices.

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

    <Note>
    - Native fast mode is a research preview with up to 2.5x higher output-token throughput. It is billed at twice the standard rates, for example `$16/$80` per million input/output tokens for Fable 5.2, `$8/$40` for Opus 5.5, and `$10/$50` for Opus 5 and Opus 4.8. OpenClaw applies the same 2x multiplier to cache pricing in its cost estimate.
    - Native fast mode only applies to direct `api.anthropic.com` requests made with an API key, and to the Claude CLI runtime. OAuth/subscription-token API requests, proxies, Bedrock, Vertex, and Foundry never receive the beta or `speed` field.
    - On the Claude CLI runtime, `/fast on` launches Claude Code with `--fast-mode on` for models whose Claude Code menu reports fast mode. Claude Code sends the fast request; when Anthropic refuses it (for example, without usage credits), Claude Code resends the turn at standard speed.
    - Accounts need fast-mode access and a non-zero fast-mode rate limit. Anthropic returns a fast-specific `429` when the separate fast quota is exhausted or zero.
    - For other direct Anthropic models, `/fast` retains the existing Priority Tier mapping: on uses `service_tier: "auto"` and off uses `service_tier: "standard_only"`.
    - Explicit `serviceTier` or `service_tier` params override `/fast` when both are set.
    - Claude Sonnet 5.5 and Sonnet 5 support neither native fast mode nor Priority Tier, so OpenClaw omits both fields.
    - The Control UI disables confirmed no-op Fast choices, including Claude CLI models whose menu does not report fast mode, Sonnet 5.5, Sonnet 5, and requests governed by an explicit service tier. Saved Fast preferences remain clearable; unknown route or auth facts preserve existing controls.

    </Note>

  </Accordion>

  <Accordion title="Media understanding (image and PDF)">
    The bundled Anthropic plugin registers image and PDF understanding. OpenClaw
    auto-resolves media capabilities from the configured Anthropic auth; no
    additional config is needed.

    | Property        | Value                 |
    | --------------- | --------------------- |
    | Default model   | `claude-opus-5-5`       |
    | Supported input | Images, PDF documents |

    When an image or PDF is attached to a conversation, OpenClaw automatically
    routes it through the Anthropic media understanding provider.

  </Accordion>

  <Accordion title="1M context window">
    Claude Haiku 5.5, Opus 5.5, Opus 5, Sonnet 5.5, Sonnet 5, Mythos 5, Fable 5.1, and
    Fable 5 have an exact 1,000,000-token input window and support up to 128,000 output tokens.
    Anthropic's 1M context window is also GA on Claude 4.x models with adaptive
    thinking: Opus 4.8,
    Opus 4.7, Opus 4.6, and Sonnet 4.6. OpenClaw sizes these models
    automatically, no `params.context1m` needed:

    ```json5
    {
      agents: {
        defaults: {
          models: {
            "anthropic/claude-opus-5": {},
            "anthropic/claude-sonnet-5-5": {},
            "anthropic/claude-sonnet-5": {},
            "anthropic/claude-mythos-5": {},
            "anthropic/claude-opus-4-8": {},
          },
        },
      },
    }
    ```

    Older configs can keep `params.context1m: true`; it is a harmless no-op for
    these models and OpenClaw no longer sends the retired
    `context-1m-2025-08-07` beta header regardless. Older `anthropicBeta` config
    entries with that value are dropped during request header resolution, and
    unsupported older Claude models stay on their normal context window.

    Claude CLI (`claude-cli/*`) has its own context budget. For older models
    such as Sonnet 4.6, API availability does not automatically select the CLI's
    extended context. OpenClaw uses CLI-owned metadata and configured limits;
    an eligible `[1m]` model ref or `params.context1m: true` selects a 1M budget.
    Native extended-context access still depends on the installed CLI and your
    account; see [Claude Code extended context](https://code.claude.com/docs/en/model-config#extended-context).

    <Warning>
    Requires long-context access on your Anthropic credential. OAuth/subscription token auth keeps its required Anthropic beta headers, but OpenClaw strips the retired 1M beta header if it remains in older config.
    </Warning>

  </Accordion>

  <Accordion title="Claude Opus 5 1M context">
    `anthropic/claude-opus-5` and its `claude-cli` variant have a 1M context
    window by default; no `params.context1m: true` needed.
  </Accordion>

  <Accordion title="Claude Code native subagents and web search on managed turns">
    `plugins.entries.anthropic.config.managedNativeTools` chooses the Claude Code
    tools kept on `claude-cli` turns that OpenClaw manages. Without a `default`
    list, agents keep only `WebSearch`: Claude Code's server-side search, billed to
    the Claude login, so no OpenClaw search provider is needed. It is kept only
    while the agent's tool policy allows `web_search`, web search is enabled, and
    no OpenClaw search provider is pinned; it then replaces OpenClaw's managed
    `web_search`, even when a provider's credentials are configured. A pinned
    `tools.web.search.provider` keeps search on OpenClaw's `web_search`. `default` applies to every agent and replaces the
    built-in list; `agents.<id>` replaces it for one agent. Set `default: []` to
    turn native web search off, or `[]` for one agent.
    Accepted values: `Agent`, `Workflow`, `WebSearch`.

    Upgrading from a release before `WebSearch` became the default changes the
    launch tool list. Each existing `claude-cli` conversation starts one fresh
    Claude Code session on its next turn (logged as `reason=prompt-tools`).
    OpenClaw keeps the chat history; earlier turns reach the new session as a
    history notice rather than being replayed, and that first turn rebuilds the
    cached prompt prefix once.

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
    OpenClaw waits up to 10 seconds for `claude auth status --json`, including
    startup on slow hosts. A timeout does not mean that you are logged out.
    Run that command as the Gateway user on the same host, then retry setup.
    If it reports `loggedIn: false`, run `claude auth login` first.
  </Accordion>

  <Accordion title="Claude CLI OAuth session expired or could not be refreshed">
    Run these commands as the Gateway user on the Gateway host:

    ```bash
    claude auth status --text
    claude auth login
    ```

    Retry the turn after signing in. The running Gateway rechecks expired login
    captures when you open a model picker or use `/model`. A picker may show
    the previous sign-in state on its first read while the check runs.

    Claude Code owns its login and refresh lifecycle; do not copy an OAuth token into OpenClaw.

  </Accordion>

  <Accordion title="401 errors / token suddenly invalid">
    Anthropic token auth expires and can be revoked. For new setups, use an Anthropic API key instead.
  </Accordion>

  <Accordion title='No API key found for provider "anthropic"'>
    Agents read shared auth profiles at runtime, with agent-local profiles overriding shared profiles with the same ID. A new agent does not need a separate API key when a usable shared Anthropic profile exists.

    Check the affected agent with `openclaw models status --agent <agentId>`. If no usable credential is available, configure an Anthropic API key on the Gateway host or set up auth for that agent.

    Read-through is separate from copying: non-portable profiles can still be used from the shared store. Explicit copy flows follow the [agent copy portability policy](/auth-credential-semantics#agent-copy-portability).

    Native Claude CLI logins remain owned by Claude Code, not the shared OpenClaw auth store. For that route, use the [Claude CLI setup](/providers/anthropic#getting-started); do not copy native OAuth tokens into OpenClaw.

  </Accordion>

  <Accordion title='No credentials found for profile "anthropic:default"'>
    Run `openclaw models status` to see which auth profile is active. Re-run onboarding, or configure an API key for that profile path.
  </Accordion>

  <Accordion title="No available auth profile (all in cooldown)">
    Check `openclaw models status --json` for `auth.unusableProfiles`. Anthropic rate-limit cooldowns can be model-scoped, so a sibling Anthropic model may still be usable. Add another Anthropic profile or wait for cooldown.
  </Accordion>
</AccordionGroup>

<Note>
More help: [Troubleshooting](/help/troubleshooting) and [FAQ](/help/faq).
</Note>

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
