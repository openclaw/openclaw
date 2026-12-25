// Runs every protocol check in one process, so the pre-commit hook can qualify its
// dependencies through scripts/lib/tooling-dependencies.mjs in checkouts without node_modules.
await import("./check-protocol-registry.mts");
await import("./protocol-gen.ts");
const { prepareNativeProtocol } = await import("./prepare-native-protocol.mjs");
await prepareNativeProtocol({ check: true });
await import("./check-protocol-since.mts");
