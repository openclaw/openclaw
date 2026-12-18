import { createControlUiMockSessionRow } from "../../ui/src/test-helpers/control-ui-mock-session-row.ts";

export function createMcpRelayFixture(count: number, now: number) {
  const caller = {
    principal: { kind: "owner" },
    principalLabel: "Benchmark operator",
    ceiling: ["operator.read", "operator.write", "operator.admin"],
    canAdmin: true,
    canPair: true,
  };
  return {
    plugin: "mcp-relay" as const,
    count,
    now,
    snapshot: {
      caller,
      relayUrl: "https://relay.example.test",
      grants: Array.from({ length: count }, (_, index) => ({
        grantId: `fixture-grant-${index}`,
        clientId: `fixture-client-${index}`,
        clientName: `Fixture app ${String(index).padStart(3, "0")}`,
        principal: caller.principal,
        principalLabel: caller.principalLabel,
        ceiling: ["operator.read", "operator.write"],
        createdAt: now - 86_400_000 - index * 1000,
        lastUsedAt: now - 60_000 - index * 1000,
      })),
    },
    consent: {
      kind: "oauth",
      clientName: "Fixture consent client",
      redirectHost: "client.example.test",
      expiresAt: now + 3_600_000,
      caller,
    },
    pairing: {
      code: "SYNTHETIC-ONLY",
      expiresAt: now + 3_600_000,
      mcpUrl: "https://relay.example.test/mcp",
    },
  };
}

export function createKnowledgeFixture(count: number, now: number) {
  const at = new Date(now - 3_600_000).toISOString();
  const hash = "a".repeat(64);
  const summary = (index: number, kind = "page") => ({
    id: `${kind}-${index}`,
    title: `Fixture ${kind} ${String(index).padStart(3, "0")}`,
    kind,
    type: kind === "claim" ? "fact" : "project",
    path: `${kind}s/fixture-${index}.md`,
    lifecycle: "active",
    revision: 1,
    valid: true,
    recordedAt: at,
    updatedAt: at,
  });
  const pages = Array.from({ length: count }, (_, index) => summary(index));
  const claims = Array.from({ length: 60 }, (_, index) => ({
    ...summary(index, "claim"),
    card: {
      hash,
      body: `Synthetic saved fact ${index}.`,
      truncated: false,
      evidenceTotal: 0,
      metadata: {},
    },
  }));
  const source = { ...summary(999), title: "Fixture grouped source" };
  const freshness = { queriedAt: at, scannedAt: at, indexedAt: at };
  const status = {
    service: "knowledge",
    phase: "structured-writes",
    limits: {
      recordBytes: 5_000_000,
      bodyInputChars: 48_000,
      textPageChars: 65_536,
      recordResponseBytes: 245_760,
    },
    backendRevision: "fixture",
    instanceId: "fixture-instance",
    startedAt: at,
    checkedAt: at,
    snapshot: hash,
    vault: "fixture-vault",
    agent: "main",
    store: "ready",
    scope: "fixture-main",
    writesEnabled: true,
    live: "watching",
    records: count + claims.length,
    validRecords: count + claims.length,
    definitions: 1,
    ontologyAvailable: true,
    ontologyFingerprint: hash,
    issues: 0,
  };
  const sessionKey = "agent:main:main";
  const session = createControlUiMockSessionRow(sessionKey, "Benchmark Knowledge", now, {
    sessionId: "00000000-0000-4000-8000-000000000001",
    agentId: "main",
  });
  const recentItems = pages.slice(0, 20).map((record, index) => ({
    sequence: 300 - index,
    id: record.id,
    at,
    kind: record.kind,
    type: record.type,
    change: "created",
    title: record.title,
  }));
  return {
    plugin: "knowledge" as const,
    count,
    now,
    at,
    hash,
    pages,
    claims,
    source,
    freshness,
    status,
    upperSequence: 300,
    recentItems,
    sessionKey,
    session,
  };
}
