# Control UI E2E

- Check `*.test-support.ts` before writing setup. For real Gateway pairing, reuse `connectPairedGateway` in `provider-browser-login.test-support.ts`. Extract a shared flow when a third test needs it.
- When a test proves that UI went away, also assert what replaced it. An absence check alone keeps passing after a rename.
- Follow the [root source-comment policy](../../../AGENTS.md#design) when editing these tests.
