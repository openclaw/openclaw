---
summary: "Connect OpenClaw to Radius with browser sign-in or an organization API key"
read_when:
  - You want to use Radius models in OpenClaw
  - You need Radius authentication or model discovery help
title: "Radius"
---

[Radius](https://radius.earendil.com) is Earendil's model gateway. The `radius`
plugin gives OpenClaw's agent access to its models. Radius controls routing,
model policies, and billing.

## Sign in

Create a Radius account on the [Radius website](https://radius.earendil.com), then
sign in from OpenClaw:

```bash
openclaw models auth login --provider radius --method oauth --set-default
```

OpenClaw displays a pairing code and opens the Radius verification page. Enter
the code, choose your organization, and authorize access. On a remote Gateway,
open the displayed URL in your local browser. OpenClaw refreshes the sign-in
automatically. Signing in to Pi separately does not sign OpenClaw in.

You can also select Radius during onboarding:

```bash
openclaw onboard --auth-choice radius
```

### Organization API key

Create an API key from your organization's **API keys** page in Radius, then use
the interactive prompt:

```bash
openclaw models auth login --provider radius --method api-key --set-default
```

For unattended setup, supply `RADIUS_API_KEY` through your environment or secret
manager and run:

```bash
openclaw onboard --non-interactive --accept-risk --skip-health \
  --auth-choice radius-api-key
```

Both methods use the selected organization's credits, budgets, and model
access. Replace an API key when it expires or is revoked.

## Choose a model

```bash
openclaw models list --provider radius --refresh
openclaw models set radius/balanced
```

OpenClaw discovers your organization's models from Radius. Sign-in recommends
`radius/balanced` when available, otherwise the first model in the catalog. Use
a model ID shown by `models list`; available models can change.

The plugin sets the endpoint and protocol for you. Do not configure Radius as an
OpenAI-compatible `/chat/completions` endpoint.

## Scope and troubleshooting

This plugin provides model access only. It does not install Radius's Pi
extension packages, such as the `/radius` commands, web search, artifacts, or
Google Workspace tools.

If sign-in expires, start it again and enter the new pairing code. If model
discovery rejects authentication, sign in again or replace the organization API
key. If no models are available, check the organization's model access and
budgets in Radius.

See [Radius documentation](https://radius.earendil.com/docs),
[Radius models](https://radius.earendil.com/docs/models), and
[model authentication](/concepts/oauth).
