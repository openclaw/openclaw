---
doc-schema-version: 1
summary: "Add QA scenarios, a mock provider, a transport adapter, or a new channel"
read_when:
  - You are adding QA scenarios or seed assets
  - You are adding or extending a transport adapter
title: "Extending the QA stack"
---

## Repo-backed seeds

Scenarios are YAML files in `qa/scenarios/<theme>/`, listed in `qa/scenarios/index.yaml`. One file is one test. It has:

- `title`
- `scenario`: metadata, `docsRefs`, `codeRefs`, and optional plugin requirements and Gateway config
- `flow` with the steps, or `scenario.execution.kind` and `scenario.execution.path` for Vitest and Playwright tests

Group files by product feature, not source folder. Keep a scenario's ID when you move its file. For changes to who a message came from, run `channel-participant-identity-inspection`.

### Gateway update outcomes

When a flow updates its Gateway, QA Lab checks that the new build is really running. An accepted `update.run` is not enough. Set `scenario.execution.expectedUpdateOutcome` for other results:

| Value         | Use when                                                      |
| ------------- | ------------------------------------------------------------- |
| `activation`  | The flow updates in another way and must end on the new build |
| `preparation` | The release is only staged. The old build must still run      |
| `rollback`    | The new build is rejected. The old build must still run       |

Docker scenarios with an installed package must check their own running process.

### Native tool discovery proof

A flow can ask for a specific runtime with a specific model:

```yaml
execution:
  kind: flow
  liveConfiguredRuntime:
    id: codex
    model: openai/gpt-5.5
```

This applies only in `live-frontier`, when both `--model` and `--alt-model` are that model. It does not change your model choice.

### Runtime efficiency benchmark

To compare Codex and OpenClaw, choose primary and alternate models that both can run:

- `qa suite --runtime-pair openclaw,codex` checks that both behave the same.
- `qa suite --token-efficiency` compares token use.

Then make the report:

```bash
pnpm openclaw qa parity-report --runtime-axis --token-efficiency \
  --summary <path-to-qa-suite-summary.json>
```

A pair counts only when both runs pass on the expected runtime with recorded usage. Other pairs are listed under **Cache Continuity Failures**. The live report fails when a session loses its whole prompt cache without a compaction, or when evidence is missing. `costDiagnosticPass` compares cost, with a 15% limit.

## Provider mock lanes

`qa suite` has two local mock providers:

- `mock-openai` is the default. It gives fixed answers for each scenario.
- `aimock` is experimental. Use it for protocol, record and replay, and failure tests.

For IPv6, pass the bare address: `pnpm openclaw qa mock-openai --host ::1`. Use the printed URL, which has brackets.

Provider code is in `extensions/qa-lab/src/providers/`. Put defaults, server startup, and model config in the provider's folder, not in shared code.

## Transport adapters

| Driver       | What it uses                                                          |
| ------------ | --------------------------------------------------------------------- |
| `qa-channel` | The simulated channel. This is the default                            |
| `crabline`   | OpenClaw's real channel plugins with local copies of provider servers |
| `live`       | Real provider accounts                                                |

The adapter configures the Gateway for its channel, sends and reads messages, and reports when it is ready. QA Lab runs the scenarios and writes the reports.

### Adapter shutdown and failure hooks

An adapter can add these hooks. QA Lab calls them in this order:

1. `cleanup()`: stop new actions. Keep the credential, and keep anything you need to read final results.
2. QA Lab stops the Gateway.
3. `captureBeforeGatewayCleanup()`: save final evidence before temporary files are deleted. An error here fails the run.
4. `cleanupAfterGatewayStop()`: finish pending writes, delete test objects, and release the credential. This is skipped if the Gateway did not stop.

Report errors instead of claiming that cleanup worked. Do not send a write again when you do not know its result.

`whenUnhealthy` is an optional promise that **resolves** with an error when the adapter can no longer continue. QA Lab then stops the flow.

### Adding a channel

1. Write a transport runner on the `qa-lab` host. Do not add a new top-level QA command.
2. Declare `qaRunners` in `openclaw.plugin.json` and export a matching `qaRunnerCliRegistrations` array from `qa-runner-api.ts`. This adds `openclaw qa <runner>`. OpenClaw no longer reads runners from `runtime-api.ts`.
3. Add an `adapterFactory` to use the channel in shared scenarios. For flows that load modules, set `adapterFactory.supportsModuleFlows: true` and implement `prepareFlow`.
4. Add YAML scenarios under `qa/scenarios/`, with the generic helpers below.
5. For smoke CI, add a local Crabline server for the provider.

Load the runner's code only when it runs. Scenarios for one channel run one at a time, unless the factory declares that each run has its own credentials, Gateway state, and output folder.

Put behavior that several channels share in `qa-lab`, as a generic helper. Keep behavior for one channel in its plugin.

### Scenario helper names

Use these in new scenarios:

- `waitForTransportReady`
- `waitForChannelReady`
- `injectInboundMessage`
- `injectOutboundMessage`
- `waitForOutboundMessage`
- `waitForNoTransportOutbound`
- `getTransportSnapshot`
- `readTransportMessage`
- `readTransportTranscript`
- `formatTransportTranscript`
- `resetTransport`

Older scenarios can still use `waitForQaChannelReady`, `waitForNoOutbound`, `formatConversationTranscript`, and `resetBus`. Do not add channel-specific versions of `waitForOutboundMessage`.
