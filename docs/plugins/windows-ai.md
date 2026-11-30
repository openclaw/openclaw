---
summary: "Use the experimental on-device Windows AI Aion Instruct model for Utility work on a Windows Gateway"
read_when:
  - You want to try Windows AI Aion Instruct as an on-device Utility model
  - You built the OpenClaw Windows AI helper and want the Gateway to use it
title: "Windows AI (experimental)"
---

The bundled, experimental **Windows AI** plugin runs Microsoft's Aion Instruct
preview model on the Windows machine that hosts the Gateway. It is an on-device
**Utility** model. Setup saves it in `utilityModel` and leaves your primary
conversation model unchanged.

OpenClaw does not ship the model runtime. You build the OpenClaw Windows AI helper
from the `openclaw-windows-node` repository (`src/OpenClaw.WindowsAi.Helper`) and
tell the plugin where it is. The Gateway starts that helper as a child process and
talks to it over a private stdio protocol. The plugin does not route through a
paired node and does not use Foundry Local; for Foundry Local models see
[Foundry Local](/plugins/foundry-local).

## Requirements

- The Gateway runs on a Windows device that the Aion Instruct preview supports
  (a Copilot+ PC with an NPU).
- The Windows App Runtime and the Aion Instruct preview framework are installed,
  as described in the helper's README. Aion Instruct is a Microsoft preview under
  its own preview license; OpenClaw does not accept it for you.
- A locally built `OpenClaw.WindowsAi.Helper.exe` for the device's architecture.

## Configure the helper

Point the plugin at the helper with an absolute path:

```bash
openclaw config set plugins.entries.windows-ai.config.helperPath "C:\\path\\to\\OpenClaw.WindowsAi.Helper.exe"
```

By default the helper starts with generation disabled. The first Aion Instruct
model load can make Windows download an NPU execution provider. To allow that,
opt in explicitly:

```bash
openclaw config set plugins.entries.windows-ai.config.allowExecutionProviderAcquisition true
```

With this setting, OpenClaw launches the helper with
`--allow-execution-provider-acquisition`. Without it, generation requests fail
with a message naming this setting.

## Set up

Run `openclaw onboard` and choose **Windows AI (experimental, on-device)** from
the provider list. The option is not detected automatically, because detection
would need to start your helper.

Setup asks the helper for its status. It checks that the device architecture is
supported, that the Windows App Runtime and the Aion Instruct framework are
present, and that generation is allowed. If anything is missing, setup fails with
the reason and does not change your configuration. The status check does not load
the model, so a successful setup does not prove that the NPU can run it.

The model reference is `windows-ai/aion-instruct-preview`. No API key or auth
profile is created.

## Runtime and lifecycle

- OpenClaw keeps one helper process warm and sends it one request at a time. It
  closes the helper after 5 minutes idle and when the Gateway stops.
- Status checks have a 30-second limit. Generation has a 10-minute limit, and
  OpenClaw asks the helper to finish 2 seconds earlier so it can report a timeout.
- If a request times out, is cancelled, the helper reports itself busy, or the
  model fails to load, OpenClaw terminates the helper process, because the native
  work may still be running. The next request starts a fresh helper. A helper's
  timeout or cancellation reply is not treated as proof that native work stopped.
- If OpenClaw cannot confirm the helper stopped, Windows AI refuses further work
  until the Gateway restarts.

## Limitations

- One user text message per request, with an optional system prompt. Multi-turn
  history, images, tools, and structured output fail with an explicit error.
- The helper cannot enforce an output token limit; OpenClaw does not send one.
- Temperature is passed through. Other sampling options are not exposed.
- NPU readiness is unknown until the first model load.
- Windows AI is never used as a fallback for your primary model.
