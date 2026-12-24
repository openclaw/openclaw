import { beforeEach, expect, it, vi } from "vitest";
import { sleepWithAbort } from "../../../infra/backoff.js";
import type { PreparedProviderFailoverOwner } from "../../failover/provider-patterns.js";
import {
  recoverAfterTransportDrop,
  type TransportDropScenario,
} from "./attempt-recovery.test-support.js";

vi.mock("../../../infra/backoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../infra/backoff.js")>()),
  sleepWithAbort: vi.fn(async () => {}),
}));

beforeEach(() => vi.mocked(sleepWithAbort).mockClear());

// Same rule as the Ollama plugin: a refused local socket with no HTTP status is a dead route.
const localProviderOwner = {
  id: "ollama",
  classifyFailoverReason: (error) =>
    error.errorType === "local_daemon_connection_refused" &&
    error.status === undefined &&
    error.code === "ECONNREFUSED"
      ? "route_unavailable"
      : undefined,
} satisfies PreparedProviderFailoverOwner;

async function countRequests(scenario: TransportDropScenario) {
  const fixture = await recoverAfterTransportDrop(scenario);
  let { recovery } = fixture;
  let requests = 1;
  while (recovery.action === "retry" && requests < 20) {
    requests += 1;
    recovery = await fixture.recover();
  }
  return { fixture, requests };
}

it.each([true, false])(
  "sends one request to a refused local provider route (fallback configured: %s)",
  async (fallbackConfigured) => {
    const { fixture, requests } = await countRequests({
      errorMessage: "Connection error.",
      errorCode: "ECONNREFUSED",
      errorType: "local_daemon_connection_refused",
      diagnostics: [],
      noTools: true,
      replaySafe: true,
      content: [],
      providerOwner: localProviderOwner,
      fallbackConfigured,
    });
    expect(requests).toBe(1);
    expect(fixture.recovery).toEqual({ action: "proceed" });
    expect(sleepWithAbort).not.toHaveBeenCalled();
    expect(fixture.failoverRetryController.advanceAuthProfile).not.toHaveBeenCalled();
  },
);

it("keeps retrying a local server that answers 503 while it loads the model", async () => {
  const { requests } = await countRequests({
    errorMessage: '503 {"error":{"message":"Loading model","type":"unavailable_error","code":503}}',
    diagnostics: [],
    noTools: true,
    replaySafe: true,
    content: [],
    providerOwner: localProviderOwner,
    fallbackConfigured: true,
  });
  expect(requests).toBeGreaterThan(1);
  expect(sleepWithAbort).toHaveBeenCalled();
});
