---
summary: "Connect OpenAI with an API key, Codex subscription, or Sign in with ChatGPT"
read_when:
  - You are connecting OpenAI to OpenClaw for the first time
  - You want Codex subscription auth instead of API keys
  - You are recovering a broken Codex OAuth route or a long-context budget
title: "OpenAI setup"
sidebarTitle: "Setup"
---

Compare [OpenAI authentication methods](/providers/openai/authentication) to
choose based on model access, hosted plugins, usage tracking, and permissions.

## Getting started

<Tabs>
  <Tab title="API key (OpenAI Platform)">
    **Best for:** direct API access and usage-based billing.

    <Steps>
      <Step title="Get your API key">
        Create or copy an API key from the [OpenAI Platform dashboard](https://platform.openai.com/api-keys).
      </Step>
      <Step title="Run onboarding">
        ```bash
        openclaw onboard --auth-choice openai-api-key
        ```

        Or pass the key directly:

        ```bash
        openclaw onboard --openai-api-key "$OPENAI_API_KEY"
        ```
      </Step>
      <Step title="Verify the model is available">
        ```bash
        openclaw models list --provider openai
        ```
      </Step>
    </Steps>

    ### Route summary

    | Model ref  | Configuration                                         | Runtime               |
    | ---------- | ----------------------------------------------------- | --------------------- |
    | `openai/*` | Default                                               | Codex may be selected |
    | `openai/*` | `agentRuntime.id` set                                 | The runtime you set   |
    | `openai/*` | Completions API, custom endpoint, or request override | OpenClaw              |
    | `openai/*` | Official endpoint over plain HTTP                     | Rejected              |

    For agent models, use an `openai` API-key auth profile and order it with
    `auth.order.openai`. `OPENAI_API_KEY` covers OpenAI APIs outside agent turns. See
    [Implicit agent runtime](/providers/openai/runtimes#implicit-agent-runtime).

    ### Config example

    ```json5
    {
      env: { vars: { OPENAI_API_KEY: "example-openai-key-not-real" } },
      agents: { defaults: { model: { primary: "openai/gpt-6-astra" } } },
    }
    ```

    To try ChatGPT's current Instant model through the API:

    ```json5
    {
      env: { vars: { OPENAI_API_KEY: "example-openai-key-not-real" } },
      agents: { defaults: { model: { primary: "openai/chat-latest" } } },
    }
    ```

    The model behind `chat-latest` changes over time. It supports only `medium` text
    verbosity. If your organization does not have GPT-5.6, select `openai/gpt-5.5`.

    `gpt-5.3-codex-spark` is not available with an API key. It needs a Codex
    subscription that has it.

  </Tab>

  <Tab title="Codex subscription">
    **Best for:** using your ChatGPT/Codex subscription instead of an API key.

    <Steps>
      <Step title="Run Codex OAuth">
        ```bash
        openclaw onboard --auth-choice openai
        ```

        Or run OAuth directly:

        ```bash
        openclaw models auth login --provider openai
        ```

        Codex login shows a one-time device code, so it also works on headless or remote hosts.
      </Step>
      <Step title="Use the standard OpenAI model route">
        <a id="use-the-canonical-openai-model-route" />
        ```bash
        openclaw config set agents.defaults.model.primary openai/gpt-6-astra
        ```

        You do not need to configure a runtime. OpenClaw installs the bundled Codex plugin if it needs it.
      </Step>
      <Step title="Verify Codex auth is available">
        ```bash
        openclaw models list --provider openai
        ```

        When the Gateway is running, send `/codex status` or `/codex models` in chat to check the Codex runtime.
      </Step>
    </Steps>

    ### Route summary

    | Model ref                      | Configuration                                         | Runtime and sign-in                             |
    | ------------------------------ | ----------------------------------------------------- | ----------------------------------------------- |
    | `openai/*`                     | Default                                               | Codex may be selected; uses your Codex sign-in  |
    | `openai/*`                     | `agentRuntime.id: "openclaw"`                         | OpenClaw; uses your `openai` OAuth profile      |
    | `openai/*`                     | Completions API, custom endpoint, or request override | OpenClaw                                        |
    | `openai/*`                     | Official endpoint over plain HTTP                     | Rejected                                        |
    | Older Codex or `codex-cli/*` refs | -                                                  | Run `openclaw doctor --fix` to change them to `openai/*` |

    New subscription setups use `openai/gpt-6-astra`. If your account does not have
    Astra, select another model from the list.

    ### Config example

    ```json5
    {
      plugins: { entries: { codex: { enabled: true } } },
      agents: {
        defaults: {
          model: { primary: "openai/gpt-6-astra" },
        },
      },
    }
    ```

    To use an API key when the subscription reaches its limit, list both under `auth.order.openai`:

    ```json5
    {
      plugins: { entries: { codex: { enabled: true } } },
      agents: {
        defaults: {
          model: { primary: "openai/gpt-6-astra" },
        },
      },
      auth: {
        order: {
          openai: [
            "openai:user@example.com",
            "openai:api-key-backup",
          ],
        },
      },
    }
    ```

    Onboarding does not import your login from `~/.codex`. OpenClaw keeps its own Codex
    login for each agent.

    ### Check and recover Codex OAuth routing

    ```bash
    openclaw models status
    openclaw models auth list --provider openai
    openclaw config get agents.defaults.model --json
    openclaw config get models.providers.openai.agentRuntime --json
    ```

    For a specific agent, add `--agent <id>`:

    ```bash
    openclaw models status --agent <id>
    openclaw models auth list --agent <id> --provider openai
    ```

    If your config still has older Codex refs or profile ids, repair it:

    ```bash
    openclaw doctor --fix
    openclaw config validate
    ```

    If the account shows `blocked:subscription_limit`, check the reset time on that
    line. Signing in again does not reset it.

    If the account is missing or the sign-in is no longer valid:

    ```bash
    openclaw models auth login --provider openai
    openclaw models status --probe --probe-provider openai
    ```

    To use several Codex logins with one agent, name each one. Then choose with `auth.order.openai` or `/model ...@<profileId> -s`:

    ```bash
    openclaw models auth login --provider openai --profile-id openai:ritsuko
    openclaw models auth login --provider openai --profile-id openai:lain
    ```

    ### Advanced Account Security recovery

    When you enroll in OpenAI's [Advanced Account Security](https://help.openai.com/en/articles/20001221-advanced-account-security),
    OpenAI signs you out of all devices. If OpenClaw's sign-in stops working, stop the
    Gateway, sign in again with your passkey or security key, and restart it:

    ```bash
    openclaw models auth login --agent <id> --provider openai --method oauth --profile-id <profileId>
    openclaw models status --agent <id> --probe --probe-provider openai --probe-profile <profileId>
    ```

    A standalone `codex login` does not replace an OpenClaw profile. If sign-in still
    fails, report the error with secrets removed and the step that failed. Do not turn
    off Advanced Account Security, delete credential stores, or share tokens.

    ### Status indicator

    Chat `/status` shows the session's runtime; the Codex app-server harness
    appears as `Runtime: OpenAI Codex`.

    ### Doctor warning

    Doctor warns about older Codex model refs and stale runtime settings.
    `openclaw doctor --fix` changes them to `openai/*` with the Codex runtime, unless you
    chose the OpenClaw runtime.

    ### Context window defaults and long-context opt-in

    | Key | Meaning |
    | --- | --- |
    | `contextWindow` | The model's native window. |
    | `contextTokens` | How much of that window OpenClaw uses for active input. |

    With a ChatGPT/Codex subscription, the limit comes from your account, commonly
    `272000` tokens for GPT-5.6. With an API key, GPT-5.5 and GPT-5.6 also default to
    `272000`, although the API allows `1050000` with up to `128000` output. To use more,
    set `models.providers.openai.models[].contextTokens` on the model entry. `922000`
    leaves room for full output.

    OpenClaw compacts at 85% of `contextTokens`; see
    [compaction](/concepts/compaction). Native Codex uses its own settings.

    #### Embedded OpenClaw translation

    Use long context and Fast mode with Sol on the OpenClaw runtime:

    ```json5
    {
      models: {
        providers: {
          openai: {
            models: [
              {
                id: "gpt-5.6-sol",
                name: "GPT-5.6 Sol",
                contextWindow: 1050000,
                contextTokens: 922000,
                maxTokens: 128000,
              },
            ],
          },
        },
      },
      agents: {
        defaults: {
          model: { primary: "openai/gpt-5.6-sol" },
          models: {
            "openai/gpt-5.6-sol": {
              agentRuntime: { id: "openclaw" },
              params: {
                fastMode: true,
              },
            },
          },
        },
      },
    }
    ```

    #### Native Codex translation

    To use the Codex runtime instead:

    ```json5
    {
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

    Codex also needs its own context settings and an API-key profile. Follow
    [Codex harness long context](/plugins/codex-harness/configuration#direct-api-long-context).

    After you change the runtime, restart the Gateway, run `/model default -s`, and start
    a new chat. Existing Codex threads keep their original provider and model.

    <Warning>
    When a GPT-5.5 or GPT-5.6 request exceeds `272000` input tokens, OpenAI bills the
    whole request at 2× input and cache rates and 1.5× output rates. GPT-5.6 Sol Fast mode
    doubles that again. Every turn resends the prompt, so long sessions can cost much
    more. See [OpenAI API pricing](https://developers.openai.com/api/docs/pricing).
    </Warning>

    ### Catalog recovery

    If your account's model list omits `gpt-5.5`, OpenClaw adds it. If `Unknown model`
    appears for another model, check `openclaw models list --provider openai`.

  </Tab>
</Tabs>

<a id="chatgpt-token-sharing-preview" />

<a id="sign-in-with-chatgpt-preview" />

<a id="sign-in-with-chatgpt-beta" />

## Sign in with ChatGPT

Sign in with ChatGPT (SIWC) lets OpenClaw use your eligible ChatGPT plan for model
calls. Your account and workspace must support token sharing. On ChatGPT Business, your
admin controls this. See
[SIWC usage limits](/providers/openai/authentication#sign-in-with-chatgpt-usage-limits).

OpenShell assigns synthetic IP addresses from the RFC 2544 benchmarking
range (`198.18.0.0/15`) to sandbox DNS queries. If OpenShell or another
trusted network resolves `auth.openai.com` to an address in this range,
OpenClaw can block sign-in before sending a request.

Enable the setting below only if you trust the network to route token and
signing key requests for `auth.openai.com` to OpenAI. Leave it off if
addresses in this range can reach real hosts.

| Key                                                             | Type    | Default | Effect                                                         |
| --------------------------------------------------------------- | ------- | ------- | -------------------------------------------------------------- |
| `plugins.entries.openai.config.siwc.allowRfc2544BenchmarkRange` | boolean | `false` | Allow `198.18.0.0/15` for SIWC token and signing key requests. |

- `openclaw models auth login` and administrator sign-in through
  **Settings → Models** in the Control UI use this setting.
- Personal sign-in through **Settings → Profile → Saved accounts** or
  `openclaw models accounts login` uses the default DNS checks.
- Token refresh uses the current plugin configuration when available,
  including for existing personal accounts. If the DNS policy blocks the
  token request before OpenClaw sends it, OpenClaw keeps the refresh token.
  Ask your operator to check the route to `auth.openai.com`, then retry
  with your saved account.

Run this on the computer running OpenClaw:

```bash
openclaw models auth login --provider openai --method siwc
```

Approve token sharing during sign-in. If you approve identity only, OpenClaw saves the
account but cannot use it for model calls.

The browser returns to `http://localhost:PORT/auth/callback`; `PORT` changes each time.
If your browser runs on another computer, forward the port shown with the link first:

```bash
ssh -N -L PORT:127.0.0.1:PORT user@gateway-host
```

To reconnect an existing account, sign in with the same ChatGPT user and
workspace. To switch either, choose **Connect a different ChatGPT account or
workspace** in the sign-in prompt.

### Current limitations

- Function tools and web search work. OpenAI-hosted plugins, connected apps, hosted MCP
  tools, tool search, and hosted image generation do not.
- Text, image, and file input depends on the model. Audio and video input do not work.
- Image generation, transcription, speech, and memory embeddings need a separate
  credential.
- OpenClaw does not show SIWC quota.
- The Codex runtime needs a managed local process and an isolated agent home. Manual
  `/compact`, remote execution, and supervised sessions are not available.

The model list comes from your account. SIWC does not import ChatGPT conversations or
Codex history.
