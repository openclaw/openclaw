import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import {
  sendChallenge,
  sendResponse,
  transportFixture,
} from "../../packages/gateway-client/src/client.transport.test-support.js";
import { rawDataToString } from "../../packages/gateway-client/src/websocket-data.js";
import {
  captureRestartAudit,
  type RestartAuditSnapshot,
} from "../../scripts/perf/team-shape-restart-audit.ts";
import { createDeferred } from "../helpers/promise.js";

const { client: createClient, startWebSocketServer } = transportFixture();
const activity = { items: [], nextCursor: "page-2" };
const sequence = ["health", "audit.activity.list", "first", "held", "last"];

it.each(["health", "audit.activity.list", "held"])(
  "cancels a pending %s without waiting for its response or losing preceding audit evidence",
  async (hold) => {
    const abort = new AbortController();
    const deadline = new Error("Campaign deadline");
    const received: string[] = [];
    const clientAborts: string[] = [];
    const { server, url } = await startWebSocketServer(
      createServer((_request, response) =>
        response.end("openclaw_audit_total 1\nprivate_metric 2"),
      ),
    );
    const hello = createDeferred();
    const held = createDeferred<() => void>();
    server.on("connection", (socket) => {
      sendChallenge(socket, { nonce: "synthetic", ts: Date.now() });
      socket.on("message", (raw) => {
        const frame = JSON.parse(rawDataToString(raw)) as {
          method: string;
          id: string;
          params: { runId?: string };
        };
        if (frame.method === "connect") {
          sendResponse(socket, frame.id, { type: "hello-ok" });
          return;
        }
        const key = frame.params.runId ?? frame.method;
        received.push(key);
        const reply = () =>
          sendResponse(
            socket,
            frame.id,
            frame.method === "audit.activity.list" ? activity : { key },
          );
        if (key === hold) {
          held.resolve(reply);
        } else {
          reply();
        }
      });
    });
    const client = createClient({
      url,
      deviceIdentity: null,
      onHelloOk: () => hello.resolve(),
      onConnectError: hello.reject,
      onRequestTiming: (timing) => {
        if (timing.errorCode === "CLIENT_ABORTED") {
          clientAborts.push(timing.method);
        }
      },
    });
    client.start();
    await hello.promise;
    const auditSnapshots: RestartAuditSnapshot[] = [];
    const errors: string[] = [];
    const outcome = captureRestartAudit({
      stage: "before-managed",
      client,
      instance: { port: Number(new URL(url).port), gatewayToken: "synthetic" },
      inputs: ["first", "held", "last"].map((runId) => ({ ack: { runId } })),
      signal: abort.signal,
      auditSnapshots,
      errors,
    }).catch((error: unknown) => error);
    const release = await held.promise;
    abort.abort(deadline);
    if (!clientAborts.length) {
      release();
    }
    expect(await outcome).toBe(deadline);
    expect(clientAborts).toEqual([hold === "held" ? "audit.run.inspect" : hold]);
    expect(received).toEqual(sequence.slice(0, sequence.indexOf(hold) + 1));
    expect(auditSnapshots).toHaveLength(1);
    const [sample] = auditSnapshots;
    expect(sample?.completedAt).toBeUndefined();
    expect(sample?.healthMs).toEqual(hold === "health" ? undefined : expect.any(Number));
    expect(sample?.activity).toEqual(hold === "held" ? activity : undefined);
    expect(sample?.executions ?? []).toEqual(hold === "held" ? [{ key: "first" }] : []);
    expect(errors).toEqual([]);
  },
);

it("does not start a scrape or an RPC when the campaign is already cancelled", async () => {
  const reason = new Error("Campaign interrupted");
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(""));
  const request = vi.fn().mockResolvedValue({});
  const auditSnapshots: RestartAuditSnapshot[] = [];
  try {
    const outcome = await captureRestartAudit({
      stage: "settled",
      client: { request },
      instance: { port: 0, gatewayToken: "synthetic" },
      inputs: [{ ack: { runId: "unused" } }],
      signal: AbortSignal.abort(reason),
      auditSnapshots,
      errors: [],
    }).catch((error: unknown) => error);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(outcome).toBe(reason);
    expect(auditSnapshots).toEqual([]);
  } finally {
    fetchSpy.mockRestore();
  }
});
