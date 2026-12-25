import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { expect, it } from "vitest";
import {
  closeHttpServer,
  readRequestText,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { withinTest } from "../../test/helpers/promise.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { acquireTestPortBlock } from "../test-utils/port-claims.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { createPluginEnabledGatewayTestEnv } from "./test-helpers.env.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

it("continuation-skip keeps the cached prefix and sends an edited file as an in-history update", async ({
  signal,
}) => {
  const state = await createOpenClawTestState({
    label: "continuation-skip-bootstrap",
    env: createPluginEnabledGatewayTestEnv(),
  });
  const sentinel = `BSKIP-${randomUUID()}`;
  const requests: string[] = [];
  const providerWork: Promise<void>[] = [];
  const endpoint = createServer((request, response) => {
    const work = (async () => {
      requests.push(await readRequestText(request));
      writeOpenAiResponsesText(response, {
        text: "CONTINUATION_SKIP_REPLY",
        messageId: `msg_${randomUUID()}`,
        responseId: `resp_${randomUUID()}`,
      });
    })();
    providerWork.push(work);
    void work.catch((error: unknown) => {
      response.destroy(error instanceof Error ? error : new Error(String(error)));
    });
  });
  const claim = await acquireTestPortBlock({ offsets: [0] });
  try {
    await new Promise<void>((resolve) => {
      endpoint.listen(claim.port, "127.0.0.1", resolve);
    });
    const address = endpoint.address();
    if (!address || typeof address === "string") {
      throw new Error("Fixture provider did not bind a TCP port");
    }
    const model = buildMockOpenAiResponsesProvider(
      `http://127.0.0.1:${address.port}/v1`,
      "continuation-proof",
    );
    await fs.writeFile(
      path.join(state.workspaceDir, "AGENTS.md"),
      `# Continuation proof workspace\n\nSentinel ${sentinel}\n`,
    );
    const token = "continuation-skip-gateway-token";
    const cfg = {
      gateway: {
        mode: "local",
        auth: { mode: "token", token },
        controlUi: { enabled: false },
        reload: { mode: "off" },
      },
      agents: {
        defaults: {
          workspace: state.workspaceDir,
          skipBootstrap: true,
          contextInjection: "continuation-skip",
          model: { primary: model.modelRef, fallbacks: [] },
        },
      },
      models: {
        mode: "replace",
        catalogRefresh: { enabled: false },
        providers: {
          [model.providerId]: { ...model.config, agentRuntime: { id: "openclaw" } },
        },
      },
      hooks: { enabled: false },
    } satisfies OpenClawConfig;
    await state.writeConfig(cfg);
    let pending: { runId: string; terminal: Deferred<Record<string, unknown>> } | undefined;
    const { client, server } = await startGatewayWithClient({
      cfg,
      configPath: state.configPath,
      token,
      scopes: ["operator.admin"],
      onEvent: (event) => {
        const turn = pending;
        if (event.event !== "chat" || !turn) {
          return;
        }
        const payload = asOptionalRecord(event.payload);
        if (
          payload?.runId === turn.runId &&
          (payload.state === "final" || payload.state === "error" || payload.state === "aborted")
        ) {
          turn.terminal.resolve(payload);
        }
      },
    });
    try {
      await withinTest(server.startupSettled, signal);
      const sessionKey = `agent:main:continuation-${randomUUID()}`;
      const turn = async (message: string): Promise<{ input: unknown[] }> => {
        const requestStart = requests.length;
        const runId = randomUUID();
        const terminal = createDeferredCore<Record<string, unknown>>();
        pending = { runId, terminal };
        try {
          const accepted = await client.request<{ runId: string; status: string }>(
            "chat.send",
            { sessionKey, message, deliver: false, idempotencyKey: runId },
            { signal },
          );
          expect(accepted).toMatchObject({ runId, status: "started" });
          expect(await withinTest(terminal.promise, signal)).toMatchObject({ state: "final" });
        } finally {
          pending = undefined;
        }
        const sent = requests.slice(requestStart);
        expect(sent).toHaveLength(1);
        return JSON.parse(sent[0]!) as { input: unknown[] };
      };

      const first = await turn("Name the workspace sentinel.");
      expect(JSON.stringify(first.input[0])).toContain(sentinel);

      const continuation = await turn("And now the sentinel again?");
      const [initialSystemPrompt, ...appendedContext] = continuation.input;
      expect(initialSystemPrompt).toMatchObject({ role: "system" });
      expect(JSON.stringify(initialSystemPrompt)).toContain(sentinel);
      expect(initialSystemPrompt).toEqual(first.input[0]);
      expect(JSON.stringify(appendedContext)).not.toContain(sentinel);

      const editedSentinel = `BSKIP-EDITED-${randomUUID()}`;
      await fs.writeFile(
        path.join(state.workspaceDir, "AGENTS.md"),
        `# Continuation proof workspace\n\nSentinel ${editedSentinel}\n`,
      );
      const edited = await turn("Which sentinel applies now?");
      const [editedSystemPrompt, ...editedHistory] = edited.input;
      expect(editedSystemPrompt).toEqual(first.input[0]);
      expect(editedHistory.slice(0, continuation.input.length - 1)).toEqual(appendedContext);
      const updates = editedHistory
        .map((item) => JSON.stringify(item))
        .filter((item) => item.includes(editedSentinel));
      expect(updates).toHaveLength(1);
      expect(updates[0]).toContain("System prompt update.");
      expect(updates[0]).not.toContain("Which sentinel applies now?");
    } finally {
      try {
        await disconnectGatewayClient(client);
      } finally {
        await server.close({ reason: "Continuation-skip replay complete" });
      }
    }
  } finally {
    endpoint.closeAllConnections();
    try {
      if (endpoint.listening) {
        await closeHttpServer(endpoint);
      }
      await Promise.all(providerWork);
    } finally {
      await claim.release();
      await state.cleanup();
    }
  }
}, 90000);
