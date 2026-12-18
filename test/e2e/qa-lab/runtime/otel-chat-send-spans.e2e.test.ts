import { randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, onTestFailed, test } from "vitest";
import {
  createQaBusState,
  createQaChannelTransport,
  startQaBusServer,
  createQaGatewayChild,
  startQaMockOpenAiServer,
} from "../../../../extensions/qa-lab/api.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import { otelTraceConfig, settleOtelCleanup } from "./otel-runtime.test-support.js";
import { type CapturedSpan, startLocalOtlpReceiver } from "./otel-test-support.js";

function describeTree(spans: CapturedSpan[], root: CapturedSpan): string[] {
  const lines: string[] = [];
  const visit = (span: CapturedSpan, depth: number) => {
    const labels = [
      span.attributes["openclaw.phase"],
      span.attributes["openclaw.phase.detail.stage"],
      span.attributes["openclaw.sqlite.request_class"],
    ]
      .filter((value) => value !== undefined)
      .map(String);
    lines.push(`${"  ".repeat(depth)}${[span.name, ...labels].join(" ")}`);
    for (const child of spans.filter((candidate) => candidate.parentSpanId === span.spanId)) {
      visit(child, depth + 1);
    }
  };
  visit(root, 0);
  return lines;
}

test("exports one chat.send trace with request phases and SQLite worker requests under the RPC dispatch", async () => {
  const state = createQaBusState();
  const transport = createQaChannelTransport(state);
  let bus: Awaited<ReturnType<typeof startQaBusServer>> | undefined;
  let receiver: ReturnType<typeof startLocalOtlpReceiver> | undefined;
  let mock: Awaited<ReturnType<typeof startQaMockOpenAiServer>> | undefined;
  const gatewayOwner = createQaGatewayChild();
  let gatewayLogs: (() => string) | undefined;
  onTestFailed(() => {
    process.stderr.write(`${gatewayLogs?.().slice(-12_000) ?? ""}\n`);
    process.stderr.write(
      `${JSON.stringify(
        receiver?.capturedSpans.map((span) => [
          span.name,
          span.traceId?.slice(0, 8),
          span.spanId?.slice(0, 8),
          span.parentSpanId?.slice(0, 8),
          span.attributes["openclaw.phase"] ?? span.attributes["openclaw.gateway.rpc.method"],
        ]),
      )}\n`,
    );
  });

  try {
    bus = await startQaBusServer({ state });
    const activeReceiver = startLocalOtlpReceiver([]);
    const receiverPort = await activeReceiver.listen();
    receiver = activeReceiver;
    mock = await startQaMockOpenAiServer();
    const gateway = await gatewayOwner.start({
      repoRoot: path.resolve(import.meta.dirname, "../../../.."),
      useRepoCli: true,
      providerBaseUrl: `${mock.baseUrl}/v1`,
      providerMode: "mock-openai",
      transport,
      transportBaseUrl: bus.baseUrl,
      enabledPluginIds: ["diagnostics-otel"],
      controlUiEnabled: false,
      mutateConfig: (cfg) => ({
        ...cfg,
        diagnostics: otelTraceConfig({ endpoint: `http://127.0.0.1:${receiverPort}` }, 1, 1000),
      }),
    });
    gatewayLogs = gateway.logs;

    const started = (await gateway.call(
      "chat.send",
      {
        idempotencyKey: randomUUID(),
        sessionKey: "agent:qa:otel-chat-send",
        message: "Reply with only this exact marker: `OTEL-CHAT-SEND-OK`.",
        deliver: false,
      },
      { timeoutMs: 30_000 },
    )) as { runId?: string };
    expect(started.runId).toBeTruthy();

    const isChatSendPhase = (span: CapturedSpan) =>
      String(span.attributes["openclaw.phase"]).startsWith("chat.send.");
    const isRequestStage = (span: CapturedSpan) =>
      span.attributes["openclaw.phase.detail.stage"] === "request";
    const deadline = Date.now() + 45_000;
    let found:
      | {
          dispatch: CapturedSpan;
          dispatchSpans: CapturedSpan[];
          run: CapturedSpan;
          runSpans: CapturedSpan[];
        }
      | undefined;
    while (!found && Date.now() < deadline) {
      const captured = activeReceiver.capturedSpans;
      const dispatch = captured.find(
        (span) =>
          span.name === "openclaw.gateway.rpc.dispatch" &&
          span.attributes["openclaw.gateway.rpc.method"] === "chat.send",
      );
      const dispatchSpans = dispatch
        ? captured.filter((span) => span.traceId === dispatch.traceId)
        : [];
      const children = dispatchSpans.filter((span) => span.parentSpanId === dispatch?.spanId);
      const run = captured.find(
        (span) =>
          span.name === "openclaw.message.processed" &&
          captured.some(
            (phase) =>
              phase.traceId === span.traceId && isChatSendPhase(phase) && !isRequestStage(phase),
          ),
      );
      if (
        dispatch &&
        run &&
        ["chat.send.authority", "chat.send.preparation", "chat.send.persist"].every((name) =>
          children.some(
            (span) => isRequestStage(span) && span.attributes["openclaw.phase"] === name,
          ),
        ) &&
        children.some((span) => span.name === "openclaw.sqlite.request")
      ) {
        found = {
          dispatch,
          dispatchSpans,
          run,
          runSpans: captured.filter((span) => span.traceId === run.traceId),
        };
      } else {
        await sleep(100);
      }
    }
    expect(
      found,
      "chat.send dispatch with request phases (incl. pre-handler authority and preparation) and SQLite worker spans, plus run trace with post-ack phases",
    ).toBeDefined();
    const { dispatch, dispatchSpans, run, runSpans } = found!;
    process.stdout.write(
      `chat.send span tree:\n${describeTree(dispatchSpans, dispatch).join("\n")}\n` +
        `run span tree (chat.send phases):\n${describeTree(
          runSpans.filter((span) => span === run || isChatSendPhase(span)),
          run,
        ).join("\n")}\n`,
    );

    expect(dispatch.parentSpanId).toBeFalsy();
    const captured = activeReceiver.capturedSpans;
    expect(captured.filter((span) => isChatSendPhase(span) && !span.parentSpanId)).toEqual([]);
    for (const span of captured.filter(isChatSendPhase)) {
      expect(span.traceId).toBe(isRequestStage(span) ? dispatch.traceId : run.traceId);
    }
    const sqlite = captured.filter((span) => span.name === "openclaw.sqlite.request");
    expect(JSON.stringify(sqlite.map((span) => span.attributes))).not.toContain(
      "OTEL-CHAT-SEND-OK",
    );
  } finally {
    await settleOtelCleanup(
      () => stopQaGatewayFixture(gatewayOwner),
      async () => {
        await mock?.stop();
      },
      async () => {
        await receiver?.close();
      },
      async () => {
        await bus?.stop();
      },
    );
  }
}, 120_000);
