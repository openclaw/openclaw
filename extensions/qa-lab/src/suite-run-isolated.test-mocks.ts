import { vi } from "vitest";
import type { writeQaSuiteArtifacts } from "./suite-artifacts.js";

const mocks = vi.hoisted(() => ({
  captureTransportArtifacts: vi.fn(async () => ({
    artifacts: [
      { kind: "channel-capability-matrix" as const, path: "capabilities.json" },
      { kind: "channel-driver-smoke" as const, path: "readiness.json" },
    ],
  })),
  disposeRegisteredAgentHarnesses: vi.fn(async () => {}),
  fetchWithSsrFGuard: vi.fn(async () => ({
    response: new Response(null, { status: 204 }),
    release: vi.fn(async () => {}),
  })),
  startQaGatewayChild: vi.fn(async (params: { repoRoot: string }) => ({
    runtimeEnv: { OPENCLAW_STATE_DIR: params.repoRoot },
    baseUrl: "http://127.0.0.1:18789",
    token: "qa-test-token",
    cfg: {},
    getProcessCpuMs: () => null,
    getProcessRssBytes: () => null,
    stop: vi.fn(async () => {}),
  })),
  writeQaSuiteArtifacts: vi.fn<typeof writeQaSuiteArtifacts>(async (params) => ({
    evidence: params.recordedEvidence,
    evidencePath: "/qa-output/qa-evidence.json",
    report: "",
    reportPath: "/qa-output/qa-suite-report.md",
    summaryPath: "/qa-output/qa-suite-summary.json",
  })),
}));

vi.mock("openclaw/plugin-sdk/agent-harness", () => ({
  disposeRegisteredAgentHarnesses: mocks.disposeRegisteredAgentHarnesses,
}));
vi.mock("openclaw/plugin-sdk/ssrf-runtime", () => ({
  fetchWithSsrFGuard: mocks.fetchWithSsrFGuard,
}));
// mock-isolation: isolated suite workers simulate their owned Gateway and cleanup.
vi.mock("./gateway-child.js", () => ({
  createQaGatewayChild: () => ({
    start: (params: { repoRoot: string }) => mocks.startQaGatewayChild(params),
    stop: async () => ({ process: "confirmed-stopped", errors: [] }),
  }),
}));
vi.mock("./crabline-transport.js", () => {
  const createTransport = vi.fn(async () => ({
    id: "telegram",
    label: "Crabline Telegram",
    accountId: "sut",
    requiredPluginIds: [],
    supportedActions: [],
    sendInbound: vi.fn(async () => {}),
    createGatewayConfig: () => ({}),
    waitReady: vi.fn(async () => {}),
    buildAgentDelivery: ({ target }: { target: string }) => ({
      channel: "telegram",
      to: target,
      replyChannel: "telegram",
      replyTo: target,
    }),
    handleAction: vi.fn(async () => {}),
    createReportNotes: () => [],
    captureArtifacts: mocks.captureTransportArtifacts,
    cleanupAfterGatewayStop: vi.fn(async () => {}),
  }));
  return {
    createQaCrablineTransportAdapter: createTransport,
    createQaCrablineTransportDefinition: createTransport,
  };
});
vi.mock("./providers/server-runtime.js", () => ({
  startQaProviderServer: vi.fn(async () => undefined),
}));
vi.mock("./suite-artifacts.js", () => ({
  invalidateQaSuiteArtifactGeneration: vi.fn(async () => {}),
  writeQaSuiteArtifacts: mocks.writeQaSuiteArtifacts,
}));
vi.mock("./suite-runtime-gateway.js", () => ({
  waitForGatewayHealthy: vi.fn(async () => {}),
  waitForTransportReady: vi.fn(async () => {}),
}));
vi.mock("./web-runtime.js", () => ({
  closeQaWebSessions: vi.fn(async () => {}),
}));
vi.mock("./evidence-environment.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./evidence-environment.js")>()),
  captureQaEvidenceLaunchIdentity: vi.fn(async () => ({
    source: { ref: "fixture-source", integrity: "fixture-integrity" },
    runtime: { id: "node", version: "fixture-version" },
    package: null,
    protocol: null,
    accountRef: null,
    proofClass: "fixture-only",
  })),
}));

export { mocks };
