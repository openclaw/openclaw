---
summary: "Sign in to model providers with OAuth, keep several accounts, and fix sign-in problems"
read_when:
  - You want to sign in with a ChatGPT or Claude subscription
  - You hit token invalidation / logout issues
  - You want multiple accounts or profile routing
title: "OAuth"
---

You can sign in to some providers with a subscription instead of an API key, notably **OpenAI (ChatGPT)** and **Anthropic (through the Claude CLI)**.

- **Control UI:** open **Settings → Models** and choose **Add account**. **Test & use** also checks a model and selects it. **Sign out** removes the saved sign-in.
- **CLI:** run `openclaw models auth login --provider <id>`.

For Anthropic in production, an API key is the safer choice.

If the browser says **Authorization received**, return to the terminal and wait until it reports that sign-in is complete.

<a id="the-token-sink-why-it-exists" />

## Why you can get signed out

Some providers cancel your old refresh token when you sign in again with the same app. If you sign in with OpenClaw _and_ with Claude Code or Codex CLI, one of them can be signed out later.

To reduce this, OpenClaw keeps its own saved sign-in and refreshes it. If the provider rejects it, OpenClaw asks you to sign in again. It does not switch to another tool's saved token.

## Storage (where tokens live)

| What                                      | Where                                                      |
| ----------------------------------------- | ---------------------------------------------------------- |
| Shared credentials and personal accounts  | `~/.openclaw/state/openclaw.sqlite`                        |
| One agent's credentials and account order | `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite` |

Both follow `$OPENCLAW_STATE_DIR`. An agent without its own account uses the shared ones. For a separate account, sign in from that agent. OAuth sign-ins are not copied between agents by default, because a copy can stop the original from working.

For more, see [Auth storage](/gateway/config-secrets-env#auth-storage) and [Secrets Management](/gateway/secrets).

### Upgrading older credential files

OpenClaw does not read credentials from `auth-profiles.json`, `auth-state.json`, or per-agent `auth.json`. Run `openclaw doctor --fix` once after you upgrade. Doctor imports the values, archives the original files, and never replaces a working saved credential.

`AUTH_PROFILE_MIGRATION_REQUIRED` means that a provider's credentials are still in an old file. Run `openclaw doctor --fix`.

Doctor no longer imports the older `credentials/oauth.json`. To keep those sign-ins, first [upgrade through `2026.9.5`](/install/updating#upgrading-very-old-versions).

## Anthropic Claude CLI reuse

If you are signed in to the Claude CLI on the same machine, onboarding can reuse that login. OpenClaw prefers this when it is available. A setup-token also works.

<Warning>
Anthropic staff told us that this use is allowed again, so OpenClaw supports it unless Anthropic publishes a new policy. For plan limits, see [Using Claude Code with your Pro or Max plan](https://support.claude.com/en/articles/11145838-using-claude-code-with-your-pro-or-max-plan) and [Using Claude Code with your Team or Enterprise plan](https://support.anthropic.com/en/articles/11845131-using-claude-code-with-your-team-or-enterprise-plan/).
</Warning>

Other providers with subscription plans: [OpenAI Codex](/providers/openai), [Qwen Cloud Coding Plan](/providers/qwen), [MiniMax Coding Plan](/providers/minimax), and [Z.AI / GLM Coding Plan](/providers/zai).

<a id="oauth-exchange-how-login-works" />

## Signing in

<a id="restarting-sign-in-in-model-setup" />

### Restarting sign-in in Models

If you start the same sign-in again, it replaces your unfinished one. Use the newest browser link. The old one stops working. If another sign-in is already saving, let it finish first.

### Anthropic setup-token

1. Run `claude setup-token` on any machine with Claude Code.
2. In OpenClaw, choose the Anthropic setup-token or paste-token method and enter the token.

Model refs stay `anthropic/...`.

### OpenAI Codex (ChatGPT OAuth)

```bash
openclaw models auth login --provider openai
```

You can also run `openclaw onboard` and choose `openai`.

- **Browser on another computer:** paste the redirect URL or code into the terminal.
- **Callback address:** the browser returns to `http://localhost:1455/auth/callback`. Set `OPENCLAW_OAUTH_CALLBACK_HOST` to use another loopback host.
- **Several ChatGPT workspaces with one email:** sign in once for each, and choose the workspace on OpenAI's page. Each one is saved separately.
- **Profile names:** choose one with `--profile-id openai:<name>`. If OpenClaw cannot tell whether it is safe to replace a profile, sign in again with a different name.
- **Older `openai-codex` names:** `openclaw doctor --fix` changes `openai-codex:*` profiles and `auth.order.openai-codex` to `openai`. Check the new names with `openclaw models auth list --provider openai` before you use them in `auth.order` or `/model ...@<profileId>`.

## Refresh + expiry

OpenClaw refreshes OAuth sign-ins for you. For Claude CLI logins, it uses the login that the CLI maintains.

- If a sign-in has an end date, status and Doctor warn you within 24 hours of it. Sign in again before then.
- `refresh_failed` means that you must sign in again.
- Static tokens, and OAuth without automatic refresh, stop working when they expire.

## Multiple accounts (profiles) + routing

### 1) Preferred: separate agents

To keep "personal" and "work" fully apart, use separate agents. Each has its own sessions, accounts, and workspace:

```bash
openclaw agents add work
openclaw agents add personal
```

Then sign in for each agent, and [route chats](/concepts/multi-agent) to the right one.

### 2) Advanced: multiple profiles in one agent

One agent can have several accounts for a provider. When you add a second one, OpenClaw offers a name such as **Work**.

Choose which account is used:

- For all sessions, set the order in `auth.order`. See [Rotation order](/concepts/model-failover#rotation-order).
- For one session, use `/model ...@<profileId> -s`, for example `/model Opus@anthropic:work -s`.

To see profile IDs, run `openclaw models auth list --provider <id>`.

### 3) Multi-user: personal accounts

On a shared Gateway, each signed-in person can add their own accounts in **Settings → Profile → Saved accounts**, or with `openclaw models accounts login`. To list them, run `openclaw models accounts list`. See [Per-person model accounts](/concepts/multi-user#per-person-model-accounts).

## Related

- [OpenAI authentication](/providers/openai/authentication) - login methods, identity, and capabilities
- [Authentication](/gateway/authentication) - model provider auth overview
- [Secrets](/gateway/secrets) - credential storage and SecretRef
- [Configuration Reference](/gateway/config-secrets-env#auth-storage) - auth config keys
- [Auth credential semantics](/auth-credential-semantics) - the shared rules for auth profile ordering and runtime credential resolution
