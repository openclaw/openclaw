---
summary: "Use on-device Apple Foundation Models for lightweight OpenClaw setup on a Mac"
read_when:
  - You want to set up OpenClaw on a Mac without an API key
  - You want to use Apple Intelligence for short local tasks
title: "Apple Foundation Models"
---

The bundled Apple Foundation Models plugin runs Apple's on-device model through
the native Foundation Models framework. It is a free local **setup and utility**
model. Setup saves it in `utilityModel` and preserves your regular agent model.
When no primary model is configured, it can power the OpenClaw setup assistant.
Choose a separate primary model before starting regular agent chat.

## Requirements

These requirements apply to the Mac running the Gateway. A Mac app connected to
a Linux or Windows Gateway does not provide this local inference route.

- A Mac with Apple silicon running macOS 27 or later.
- Apple Intelligence enabled in System Settings, with its model downloaded.
- Installed Apple Swift developer tools with the macOS 27 SDK.
- An available system model with at least 8,192 context tokens.

Older on-device models with a 4K context window do not qualify.

## Set up

Run:

```bash
openclaw onboard
```

Allow local discovery, then choose **Apple Foundation Models** when it appears.
The option stays hidden when prerequisites are missing or the model has fewer than
8,192 context tokens.

OpenClaw compiles its bundled Swift helper with your installed Apple tools. It
does not install developer tools, download an executable, or accept license terms
for you. If the tools are missing, install Xcode or the Apple Command Line Tools
with a macOS 27 SDK and retry.

OpenClaw tests the model before saving it. The model reference is
`apple-fm/system`. No API key is needed.

On a fresh installation, onboarding opens the OpenClaw setup assistant. It can
inspect configuration and help with channels and other setup. Regular agent setup
stays incomplete until you choose and verify a primary model in **Models** or by
rerunning `openclaw onboard`. Apple then remains the utility model.

On an existing installation, choosing Apple preserves your primary model,
fallbacks, and credentials. If a
[utility-model migration](/gateway/config-agents/models#agents.defaults.model) is
pending, setup asks you to run `openclaw doctor --fix` or choose an explicit
primary first.

To set a utility model for one agent, use `agents.entries.<id>.utilityModel`.

To connect Apple Foundation Models after onboarding, run this in an interactive
terminal on the Gateway's Mac:

```bash
openclaw models auth login --provider apple-fm
```

This saves Apple as the utility model if none is configured. An existing utility
selection is kept, and your primary model is unchanged. `--set-default` is ignored
with a notice because Apple cannot be the regular chat model.
To select Apple from a script:

```bash
openclaw onboard --non-interactive --auth-choice apple-fm --accept-risk
```

## Runtime behavior

Inference runs on the Gateway's Mac. Tool calls go through OpenClaw's normal
approval checks. The helper starts for each model request; no HTTP server, launch
agent, or separate daemon is installed.

Each generation is limited to 120 seconds by default. Set
`models.providers.apple-fm.timeoutSeconds` to change this limit.

The utility model handles short internal tasks such as session titles and progress
narration.

The context window is shared by instructions, tool definitions, conversation, tool
results, and output. Replies are limited to 1,024 output tokens by default. A large
workspace or a full agent prompt can exceed the window, so keep setup questions
focused. The small model can be less reliable on complex requests.

Structured output supports closed objects, arrays, primitive types, enums, nullable
values, and supported schema unions. Other structural schemas fail with an error.

## Troubleshooting

If Apple Intelligence is unavailable, enable it in System Settings and wait for
the model download to finish. Retry setup after changing its availability.

If the reported context window is below 8,192 tokens, choose another local or
cloud model.

After an OpenClaw or macOS update, the Gateway may rebuild the helper at startup.
Apple requests return an out-of-date error until the rebuild finishes; retry then.
If the rebuild fails or the helper is missing, use **Recheck & repair** on the
utility card in **Models**, or select the detected Apple model again in onboarding.

See [Model providers](/concepts/model-providers) for other inference options.
