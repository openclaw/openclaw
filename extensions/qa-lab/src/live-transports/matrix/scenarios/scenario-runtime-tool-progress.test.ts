import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { withinTest } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, expect, it, vi } from "vitest";
import { normalizeMatrixQaObservedEvent } from "../substrate/events.js";
import { mockMatrixQaHttp } from "../substrate/http.test-support.js";
import { createMatrixQaE2eeTestContext } from "./scenario-runtime-e2ee.test-helpers.js";
import { createCurrentScenarioEventPredicate } from "./scenario-runtime-event-scope.js";
import {
  MATRIX_QA_TOOL_PROGRESS_MENTION_GATE_DIRECTORY,
  MATRIX_QA_TOOL_PROGRESS_TASK_FILENAME,
  type MatrixQaScenarioContext,
} from "./scenario-runtime-shared.js";
import { prepareMatrixMentionProgressGate } from "./scenario-runtime-tool-progress-gate.js";
import {
  runToolProgressCommandPreviewScenario,
  runToolProgressMentionSafetyScenario,
  runToolProgressPreviewScenario,
} from "./scenario-runtime-tool-progress.js";
import { matrixMessage, matrixSyncResponse } from "./scenario-runtime.test-support.js";

const publications = vi.hoisted(() => new Map<string, () => void>());
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    mkdir: vi.fn(async (...args: Parameters<typeof mkdir>) => {
      const result = await actual.mkdir(...args);
      publications.get(String(args[0]))?.();
      return result;
    }),
  };
});
afterEach(() => {
  publications.clear();
  vi.restoreAllMocks();
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("does not reuse events observed before the current progress scenario", () => {
  const event = (eventId: string) =>
    normalizeMatrixQaObservedEvent("!room:matrix-qa.test", matrixMessage(eventId, "Working"))!;
  const stale = event("$stale");
  const isCurrent = createCurrentScenarioEventPredicate([stale, event("$current")], 1);
  expect([stale, event("$stale"), event("$current")].map(isCurrent)).toEqual([false, false, true]);
});

it("skips the release-directory-backed mention progress scenario on Windows", async () => {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  try {
    const scenario = runToolProgressMentionSafetyScenario({} as MatrixQaScenarioContext);
    await expect(scenario).rejects.toMatchObject({
      name: "QaSuiteScenarioSkipError",
      message: "Matrix tool progress mention safety requires POSIX shell support.",
    });
  } finally {
    if (platformDescriptor) {
      Object.defineProperty(process, "platform", platformDescriptor);
    }
  }
});

async function prepareGate(consumeTimeoutMs?: number) {
  const gatewayWorkspaceDir = tempDirs.make("matrix-progress-gate-");
  const gatePath = path.join(gatewayWorkspaceDir, MATRIX_QA_TOOL_PROGRESS_MENTION_GATE_DIRECTORY);
  const published = Promise.withResolvers<void>();
  publications.set(gatePath, () => published.resolve());
  const context = { gatewayWorkspaceDir };
  const gate = await prepareMatrixMentionProgressGate(context, { consumeTimeoutMs });
  return { gate, gatePath, published: published.promise };
}

const gateTest = it.skipIf(process.platform === "win32");
gateTest.for(["cleanup", "release"])("consumes the gate on %s", async (mode, { signal }) => {
  const { gate, gatePath, published } = await prepareGate();
  const pending =
    mode === "cleanup"
      ? gate.cleanup()
      : Promise.all([gate.release(), gate.release()]).then(() => undefined);
  try {
    await withinTest(published, signal);
    expect((await stat(gatePath)).isDirectory()).toBe(true);
    expect(await readdir(gatePath)).toEqual([]);
    await rm(gatePath, { recursive: true });
    await withinTest(pending, signal);
  } finally {
    await rm(gatePath, { recursive: true, force: true });
    await gate.cleanup();
    await pending;
  }
});

gateTest.each([false, true])("cleans unconsumed gate (pending release: %s)", async (release) => {
  const { gate, gatePath } = await prepareGate(10);
  const releasePromise = release ? gate.release() : undefined;
  const cleanupPromise = gate.cleanup();
  if (releasePromise) {
    await expect(releasePromise).rejects.toThrow("did not consume its release gate");
  }
  await cleanupPromise;
  await expect(stat(gatePath)).rejects.toMatchObject({ code: "ENOENT" });
  if (!release) {
    await expect(gate.release()).rejects.toThrow("has already been cleaned up");
  }
});

it.each(["command", "command-completed", "read", "read-detached"])(
  "waits for the quiet final edit before the next turn: %s",
  async (mode) => {
    const read = mode.startsWith("read");
    const gatewayWorkspaceDir = tempDirs.make("matrix-quiet-progress-");
    const context = createMatrixQaE2eeTestContext({ gatewayWorkspaceDir });
    let token = "";
    const edit = (id: string, body: string, msgtype: string) => ({
      ...matrixMessage(id, body, context.sutUserId),
      content: {
        body: `* ${body}`,
        msgtype,
        "m.new_content": { body, msgtype },
        "m.relates_to": { rel_type: "m.replace", event_id: "$preview" },
      },
    });
    mockMatrixQaHttp(async (input, init) => {
      if (init?.method === "PUT") {
        const { body } = (await new Response(init.body).json()) as { body: string };
        const source = read
          ? await readFile(
              path.join(gatewayWorkspaceDir, MATRIX_QA_TOOL_PROGRESS_TASK_FILENAME),
              "utf8",
            )
          : body;
        token = source.match(/MATRIX_QA_TOOL_PROGRESS_(?:COMMAND_)?[A-F0-9]+/u)?.[0] ?? "";
        expect(token).not.toBe("");
        return Response.json({ event_id: "$driver" });
      }
      const url = new URL(input instanceof Request ? input.url : input);
      switch (url.searchParams.get("since")) {
        case null:
          return Response.json({ next_batch: "primed" });
        case "primed":
          return matrixSyncResponse(
            context.roomId,
            [
              matrixMessage(
                "$preview",
                read
                  ? "Working\n\n- `Read: from QA_KICKOFF_TASK.md`"
                  : "Working\n\n- `Exec: running`",
                context.sutUserId,
                "m.notice",
              ),
              ...(mode === "command-completed"
                ? [edit("$done", "Exec: completed", "m.notice")]
                : []),
              edit("$draft", token, "m.notice"),
            ],
            "draft",
          );
        case "draft":
          return matrixSyncResponse(
            context.roomId,
            [
              mode === "read-detached"
                ? matrixMessage("$detached", token, context.sutUserId, "m.text")
                : edit("$final", token, "m.text"),
            ],
            "final",
          );
        default:
          throw new Error("unexpected sync after final");
      }
    });
    const scenario = read
      ? runToolProgressPreviewScenario(context)
      : runToolProgressCommandPreviewScenario(context);
    if (mode === "read-detached") {
      await expect(scenario).rejects.toThrow("unexpected sync after final");
      return;
    }
    const result = await scenario;
    expect(result.details).toContain("final reply event: $final");
  },
);
