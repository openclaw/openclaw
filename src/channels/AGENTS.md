# Channels Boundary

## Ownership

- Core owns shared actions, message tools and dispatch. Channels own accounts, security, conversations and transport. Keep commands, approvals, URLs and actions typed until encoding. Never infer commands from strings.
- Scope single-channel fields to relevant actions in `describeMessageTool`. Only shared fields belong in core.

## Public Contracts

- Follow the [source-comment rule](../../AGENTS.md#design). Cover delivery guarantees in their owning tests, including the [ingress drain tests](message/ingress-drain.test.ts).
- Channel plugin types: `src/channels/plugins/types.{plugin,core,adapters}.ts`.

## Durable Ingress

`src/channels/message/ingress-drain.ts` and `ingress-monitor.ts` own ingress with claim and retry owners. Prove in `ingress-drain.test.ts`, `ingress-claim-owner.test.ts` and `ingress-retry-policy.test.ts`.

- Tombstone with `complete()` at adoption, not settlement. Never delete. Supersede only before adoption. Core reply-run/queue interruption owns later stops.
- Keep claims and watchdogs through deferral. Refresh every `claimLeaseMs / 3` during dispatch and deferral. Release or fail transient errors and timeouts through shared retry policy.
- Ordinary failures require both attempts and age (default 8 and 24 hours). Runtime recovery counts two actual failures per live queue, excluding backoff. Replay at next owner eligibility before retaining failure.

## Boundary Rules

- Keep async operations and broad runtime barrels out of `channel.ts`, `shared.ts`, `channel.setup.ts`, `gateway.ts` and `outbound.ts` unless startup requires them. Prefer narrow local runtime modules.
- Gateway/tool discovery reads light artifacts first for targets, thread hints, command/tool descriptors, auth bypass and setup promotion. For registered plugins only, pass `{ loadedOnly: true }` to `resolveChannelPluginRegistration` without bundled fallback.
- Install/reset test registries on the same lifecycle as runtime resets.
- Prove shared routing, pairing, allowlists, command gates, onboarding and replies across built-in and bundled channels.

## Verification

- Bundled plugin channel changes that can affect startup/import cost:
  `pnpm test:extensions:memory -- --extension <id> --skip-combined --concurrency 1`
