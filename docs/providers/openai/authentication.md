---
summary: "Choose Codex login, Sign in with ChatGPT, or an API key for the OpenAI capabilities you need"
read_when:
  - You are choosing between Codex login, an API key, and Sign in with ChatGPT
  - You want to use OpenAI-hosted plugins with OpenClaw
  - You are connecting an OpenAI account for an agent or a person
title: "OpenAI authentication"
sidebarTitle: "Authentication"
---

Choose your OpenAI authentication method based on the access you need:

- **Codex login:** use your ChatGPT account for Codex models. Sign in with a
  one-time device code, which works locally and on remote machines. OpenAI-hosted
  plugins require a grant with connector scopes.
- **Sign in with ChatGPT** (SIWC): use your ChatGPT plan for eligible Responses API
  requests in OpenClaw. OpenAI-hosted plugins are not supported yet.
- **API key:** use OpenAI Platform models with your project's permissions and
  API billing.

## Compare capabilities

|                                                        | Sign in with ChatGPT                                      | Codex login                                                 | OpenAI Platform API key                                    |
| ------------------------------------------------------ | --------------------------------------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------- |
| Identity                                               | Your ChatGPT account and workspace authorizing OpenClaw   | Your ChatGPT account and workspace using the Codex product  | The API key's Platform project and permissions             |
| Model access                                           | Eligible Responses models when token sharing is granted   | Models available to your Codex account                      | Models permitted for your Platform project                 |
| Usage allowance                                        | Included ChatGPT plan usage or applicable credits         | Your Codex allowance                                        | Platform API billing                                       |
| Usage limits                                           | Weekly app limits and a workspace sharing cap on Business | —                                                           | —                                                          |
| OpenAI-hosted plugins and connected apps through Codex | Not supported yet                                         | Requires a connector-scoped grant outside OpenClaw login    | Not provided by API-key authentication                     |
| OpenClaw tools and locally configured plugins          | Supported                                                 | Supported                                                   | Supported                                                  |
| Web search                                             | Supported when the model and account allow it             | Supported where enabled                                     | Supported where enabled                                    |
| Image and file inputs                                  | Model-dependent; does not grant Files API access          | Model-dependent                                             | Model/project-dependent                                    |
| OpenClaw `image_generate`                              | Not supported by this credential                          | Requires an OpenClaw Codex OAuth profile and account access | Images API, subject to project access                      |
| Audio transcription                                    | Not supported by this credential                          | Subscription transcription route, subject to account access | Audio API, subject to project access                       |
| Realtime voice                                         | Not supported by this credential                          | Selected browser and GPT-Live relay routes                  | Supported routes, subject to project access                |
| Memory embeddings                                      | Requires a separate compatible credential                 | Supported when the account grants embedding access          | Supported API, subject to project access                   |
| Text-to-speech                                         | Requires a separate compatible credential                 | Requires a separate compatible credential                   | Supported API, subject to project access                   |
| Monitoring and analytics                               | Shared ChatGPT Usage page; no per-app OpenClaw metrics    | Codex usage and quota reporting                             | Platform project usage and billing                         |
| Permission control                                     | App-specific OAuth grants and workspace policy            | Codex product permissions and workspace policy              | API-key and project permissions                            |
| Default model endpoint                                 | `https://api.openai.com/v1/responses`                     | `https://chatgpt.com/backend-api/codex/responses`           | `https://api.openai.com/v1/responses` for Responses models |

**OpenAI-hosted plugins through Codex need a grant with connector scopes.** Signing in
to Codex from OpenClaw does not give you one. For the native Codex harness, use a
[native Codex browser sign-in or imported credential](/plugins/codex-harness/auth#auth-and-environment-isolation)
whose grant includes `api.connectors.invoke`, then follow
[native plugin setup](/plugins/codex-native-plugins). You may also need to connect
the external account and get workspace permission.

OpenClaw tools and locally configured plugins use their own credentials, so they work
with any of these methods. For example, a Slack integration in OpenClaw is separate
from a Slack app hosted by OpenAI.

You can keep SIWC for chat and add another account or provider for images,
transcription, speech, and embeddings. `image_generate` needs an OpenClaw auth
profile; a separate `codex login` does not provide one. See
[image generation](/providers/openai/image-and-video) and
[OpenAI coverage and cost](/providers/openai/coverage-and-cost#openclaw-feature-coverage).

### Sign in with ChatGPT usage limits

Open [ChatGPT Settings → Usage](https://chatgpt.com/settings/usage), or **Manage usage**
in the Control UI, to review OpenClaw's usage or change your weekly per-app limit.
OpenClaw does not show SIWC quota. Business members can set a limit below their
workspace's sharing cap. To disconnect OpenClaw, use
[ChatGPT login connections](https://chatgpt.com/#settings/Security/linked-apps).

Business admins manage app access and the sharing cap in the [OpenAI Admin Console](https://admin.openai.com).

- To allow an app, open **Tenant settings → External access**, select the app,
  and set **Use ChatGPT plan** to **Allowed**.
- To set the sharing cap, select the Business workspace and open
  **Usage limits → ChatGPT plan → Usage in other services**. The percentage
  applies to each Standard or Premium member's included allowance across approved
  apps. Usage-based members use workspace credits when permitted.

If the workspace sharing cap blocks a request, ask your admin to review it.
When OpenClaw offers **Copy request for admin**, copy the message and send it
to your admin. For credit permissions and plan-specific limits, see
[Using your ChatGPT plan in other apps and sites](https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites).

### Choose model access and harness separately

The [agent runtime](/concepts/agent-runtimes), or harness, runs the agent loop and
tools. The sign-in method decides which OpenAI service and account pays for it.

Both the OpenClaw and native Codex runtimes support all three methods. With native
Codex, SIWC needs a managed local process and does not support manual `/compact`.

See [runtime selection](/providers/openai/runtimes#implicit-agent-runtime) and
[SIWC setup](/providers/openai/setup#sign-in-with-chatgpt).

## Shared agent credential or personal account?

| You want to…                                                                | Use                                                                    |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Configure the credential an agent uses for its conversations                | **Settings → Models → Connect provider** or `models auth login`        |
| Connect an account to your person on a Gateway and select it for your chats | **Settings → Profile → Connected accounts** or `models accounts login` |

These are model credentials, not the Gateway access token.

To connect SIWC as a personal account:

```bash
openclaw models accounts login openai --method siwc
```

Check the **Gateway**, **Person**, and **Scope** shown before you sign in. A personal
account does not replace the agent's shared credential. Its default applies to new
chats; existing chats keep their account. If other people continue a chat, they use
that chat's account. See
[per-person model accounts](/concepts/multi-user#per-person-model-accounts).

## Set up an agent's credential

In **Settings → Models**, select the agent, choose **Connect provider → OpenAI**,
then choose a sign-in method. For SIWC, choose **Sign in with ChatGPT** and approve
token sharing in your browser. When the account is connected, choose a model and
use **Test & use** to verify a reply and select it.

Or run the command on the machine that runs OpenClaw:

```bash
# Codex login (device code; browser fallback when device code is turned off)
openclaw models auth login --provider openai --method oauth

# Sign in with ChatGPT
openclaw models auth login --provider openai --method siwc

# OpenAI Platform API key
openclaw models auth login --provider openai --method api-key
```

Codex login shows a one-time device code, so you can approve it in a browser on
another machine. It uses a localhost browser flow only when OpenAI has device-code
login turned off.

| Flag                       | Effect                                                           |
| -------------------------- | ---------------------------------------------------------------- |
| `--method`                 | `oauth` (default), `siwc`, or `api-key`                          |
| `--agent <agentId>`        | Saves the credential for that agent                              |
| `--profile-id <profileId>` | Names the saved credential                                       |
| `--set-default`            | Also selects the recommended model; otherwise your model is kept |

For guided setup, use `openclaw onboard`. See [model setup](/providers/openai/setup)
and the [models CLI](/cli/models).

## Check the selected account

In a conversation, use the model/account selector to choose an account, and `/status`
to see its authentication and endpoint. Send a message to check that it works.

If SIWC shows as saved but model calls fail, sign in again and approve token sharing.
Your account and workspace must also allow SIWC and the model.
