# Control UI E2E

Follow the [Control UI guide](../../AGENTS.md#tests-and-exports) for shared test rules.

- Reuse existing steps before writing a setup flow. Search `*.test-support.ts` files here first: for example, device pairing against a real Gateway is `connectPairedGateway` in `provider-browser-login.test-support.ts`. When a third test needs the same flow, move it into a support file.
- When a test proves that UI went away, also assert what replaced it. An absence check alone keeps passing after a rename.
- Follow the [root source-comment policy](../../../AGENTS.md#design) when editing these tests.
