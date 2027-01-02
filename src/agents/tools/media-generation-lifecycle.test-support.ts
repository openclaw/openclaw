import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi, type MockInstance } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type * as SessionEntryRuntime from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { encodePngRgba } from "../../media/png-encode.js";
import type { loadWebMedia } from "../../media/web-media.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { findMediaGenerationOperation } from "../media-generation-activity.js";
import { observeMediaGenerationSettlement } from "../media-generation-activity.observer.test-support.js";
import type { AnyAgentTool } from "./common.js";
import type { createImageGenerateTool } from "./image-generate-tool.js";

type MediaKind = "image" | "video" | "music";
type ToolOptions = NonNullable<Parameters<typeof createImageGenerateTool>[0]>;
type TaskMocks = Record<
  "createOperation" | "completeOperation" | "failOperation",
  ReturnType<typeof vi.fn>
>;
type ToolContract = {
  kind: MediaKind;
  createTool: (options: ToolOptions) => AnyAgentTool;
  tasks: TaskMocks;
  requesterOrigin?: DeliveryContext;
};
const agentSessionKey = "agent:main:discord:direct:123";

export function createMediaRequesterReadMock(
  readEntry: () => SessionEntry | undefined = () => ({
    sessionId: "media-requester",
    updatedAt: 1,
  }),
): Pick<
  typeof SessionEntryRuntime,
  "withSessionEntryReadOnlyInWorker" | "readSessionEntryReadOnlyInWorker"
> {
  return {
    readSessionEntryReadOnlyInWorker: async (_scope, assertCurrent) => {
      assertCurrent?.();
      return readEntry();
    },
    withSessionEntryReadOnlyInWorker: async (_scope, assertCurrent, consume) => {
      assertCurrent();
      return consume({ ok: true, value: readEntry() }, { kind: "file", assertCurrent });
    },
  };
}

function mediaConfig(kind: MediaKind, primary: string, timeoutMs?: number): OpenClawConfig {
  return { agents: { defaults: { mediaModels: { [kind]: { primary, timeoutMs } } } } };
}

const imageReference = (value: string) => ({
  kind: "image" as const,
  buffer: Buffer.from(value),
  contentType: "image/png",
});

export async function withHeldMediaGenerationResult(
  generate: MockInstance,
  tasks: TaskMocks,
  run: (complete: (count?: number) => Promise<void>) => Promise<void>,
) {
  const producer = generate.getMockImplementation()!;
  const released = createDeferred();
  generate.mockImplementation(async (...args: unknown[]) => {
    const result: unknown = await producer(...args);
    await released.promise;
    return result;
  });
  const settlement = observeMediaGenerationSettlement(tasks);
  try {
    await run(async (count = 1) => {
      released.resolve();
      expect(await settlement.wait(count)).toEqual(Array(count).fill("succeeded"));
    });
  } catch (error) {
    released.resolve();
    throw error;
  }
  released.resolve();
  await settlement.wait(tasks.createOperation.mock.calls.length);
}

export function defineMediaGenerationCancellationTests(
  params: ToolContract & {
    setup: (phase: "preparation" | "reference" | "accepted") => {
      primary: string;
      generate: MockInstance;
    };
    loadMedia: () => MockInstance<typeof loadWebMedia>;
    references: string[];
  },
) {
  const { kind, tasks } = params;
  function setup(phase: Parameters<typeof params.setup>[0], options: Partial<ToolOptions> = {}) {
    const { primary, generate } = params.setup(phase);
    tasks.createOperation.mockReturnValue({ taskId: `task-${kind}-${phase}` });
    const controller = new AbortController();
    const abortReason = new Error(`${kind} requester cancelled`);
    const tool = params.createTool({
      config: mediaConfig(kind, primary),
      requesterOrigin: params.requesterOrigin,
      agentSessionKey,
      ...options,
    });
    return {
      controller,
      abortReason,
      generate,
      execute: (request: { prompt: string; images?: string[] } = { prompt: `a ${kind}` }) =>
        tool.execute(`call-${kind}-${phase}`, request, controller.signal),
      async expectNotStarted(pending: ReturnType<typeof tool.execute>) {
        await expect(pending).rejects.toBe(abortReason);
        expect(tasks.createOperation).not.toHaveBeenCalled();
        expect(generate).not.toHaveBeenCalled();
      },
    };
  }

  it.each([
    { mode: "inline", agentSessionKey: undefined },
    { mode: "detached", agentSessionKey },
  ])(
    `does not start $mode ${kind} generation when its caller aborts during preparation`,
    async ({ agentSessionKey: sessionKey }) => {
      const f = setup("preparation", { agentSessionKey: sessionKey });
      const pending = f.execute();
      f.controller.abort(f.abortReason);
      await f.expectNotStarted(pending);
    },
  );

  it(`stops loading later ${kind} references when the caller aborts a pending reference`, async () => {
    const f = setup("reference", { workspaceDir: process.cwd() });
    const reference = createDeferred<Awaited<ReturnType<typeof loadWebMedia>>>();
    const loadMedia = params.loadMedia().mockResolvedValue(imageReference("second-image"));
    loadMedia.mockImplementationOnce(() => reference.promise);
    const pending = f.execute({ prompt: `a ${kind} with references`, images: params.references });
    await vi.waitFor(() => expect(loadMedia).toHaveBeenCalledOnce());
    f.controller.abort(f.abortReason);
    reference.resolve(imageReference("first-image"));

    await f.expectNotStarted(pending);
    expect(loadMedia).toHaveBeenCalledOnce();
    const loadOptions = loadMedia.mock.calls[0]?.[1];
    const signal = typeof loadOptions === "object" ? loadOptions.requestInit?.signal : undefined;
    expect(signal).toBe(f.controller.signal);
  });

  it(`keeps an accepted detached ${kind} task running after its requester aborts`, async () => {
    const f = setup("accepted");
    await withHeldMediaGenerationResult(f.generate, tasks, async (complete) => {
      const result = await f.execute();
      f.controller.abort(f.abortReason);
      expect(result.details).toMatchObject({ status: "started" });
      expect(tasks.completeOperation).not.toHaveBeenCalled();
      await complete();
      expect(f.generate).toHaveBeenCalledOnce();
      expect(tasks.completeOperation).toHaveBeenCalledOnce();
    });
  });
}

export function defineMediaGenerationDuplicateTests(
  params: ToolContract & {
    setupProviders: () => MockInstance;
    listTasks: ReturnType<typeof vi.fn>;
    cases: Array<{
      name: string;
      primary: string;
      model: string;
      defaultModel?: boolean;
      timeoutMs?: number;
      request: { prompt: string; filename?: string; instrumental?: boolean };
      progressSummary: string;
    }>;
    agentDir?: string;
  },
) {
  const { kind, tasks } = params;
  it.each(params.cases)("$name", async (testCase) => {
    const generate = params.setupProviders();
    const now = Date.now();
    const taskId = `task-${testCase.defaultModel ? "recent" : "model-only"}-${kind}`;
    tasks.createOperation.mockReturnValue({ taskId });
    const tool = params.createTool({
      config: mediaConfig(kind, testCase.primary, testCase.timeoutMs),
      agentDir: params.agentDir,
      agentSessionKey,
      requesterOrigin: params.requesterOrigin,
    });
    await withHeldMediaGenerationResult(generate, tasks, async (complete) => {
      await tool.execute("call-model-only-start", testCase.request);
      const activeRetry = await tool.execute("call-active-retry", testCase.request);
      expect(activeRetry.details).toMatchObject({ duplicateGuard: true, active: true });
      expect(tasks.createOperation).toHaveBeenCalledTimes(1);
      await complete();
      const createdTask = tasks.createOperation.mock.calls[0]?.[0];
      params.listTasks.mockReturnValue([
        {
          taskId,
          runId: createdTask.runId,
          requestKey: findMediaGenerationOperation(String(createdTask.runId))?.requestKey,
          taskKind: `${kind}_generation`,
          sourceId: `${kind}_generate:google`,
          requesterSessionKey: agentSessionKey,
          task: testCase.request.prompt,
          status: "succeeded",
          endedAt: now - 10_000,
          progressSummary: testCase.progressSummary,
        },
      ]);
      const repeats = testCase.defaultModel
        ? [testCase.primary, testCase.model]
        : [`google/${testCase.model}`];
      for (const [index, model] of repeats.entries()) {
        const result = await tool.execute(`call-repeat-${index}`, {
          ...testCase.request,
          model,
        });
        expect(generate).toHaveBeenCalledOnce();
        expect(tasks.createOperation).toHaveBeenCalledTimes(1);
        expect(result.details).toMatchObject({ duplicateGuard: true, active: false });
      }
    });
  });
}

export function defineMediaGenerationReferenceIdentityTests(
  params: ToolContract & {
    primary: string;
    references: Array<"image" | "video" | "audio">;
    setupProviders: () => MockInstance | Promise<MockInstance>;
  },
) {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  it.each(params.references)(
    `starts new ${params.kind} work for overwritten %s references but dedupes unchanged active and recent retries`,
    async (reference) => {
      const root = tempDirs.make(`${params.kind}-reference-identity-`);
      const extension = { image: "png", video: "mp4", audio: "wav" }[reference];
      const file = path.join(root, `reference.${extension}`);
      const buffers = [1, 2, 3].map((value) => {
        if (reference === "image") {
          return encodePngRgba(Buffer.from([value, 0, 0, 255]), 1, 1);
        }
        if (reference === "audio") {
          const bytes = Buffer.from(
            "UklGRjQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YRAAAAAAAAAAAAAAAAAAAAAAAAAA",
            "base64",
          );
          bytes.writeInt16LE(value, 44);
          return bytes;
        }
        const bytes = Buffer.from(
          "0000001c6674797069736f6d0000000069736f6d00000000000000000000000c6672656500000000",
          "hex",
        );
        bytes.writeUInt32BE(value, bytes.length - 4);
        return bytes;
      });
      const generate = await params.setupProviders();
      const tool = params.createTool({
        config: mediaConfig(params.kind, params.primary),
        workspaceDir: root,
        agentSessionKey,
        requesterOrigin: params.requesterOrigin,
      });
      const request = {
        prompt: "Use the updated reference",
        [reference === "audio" ? "audioRef" : reference]: file,
      };
      await withHeldMediaGenerationResult(generate, params.tasks, async (complete) => {
        for (const [index, bytes] of buffers.entries()) {
          await fs.writeFile(file, bytes);
          const started = await tool.execute(`start-${index}`, request);
          expect(started.details).toMatchObject({ status: "started" });
          expect(started.details).not.toHaveProperty("duplicateGuard");
          if (index === 1) {
            await complete(2);
          }
          if (index < 2) {
            const retry = await tool.execute(`retry-${index}`, request);
            expect(retry.details).toMatchObject({ duplicateGuard: true, active: index === 0 });
          }
        }
        await complete(3);
        const input = { image: "inputImages", video: "inputVideos", audio: "inputAudios" }[
          reference
        ];
        expect(generate.mock.calls.map(([options]) => options[input]?.[0]?.buffer)).toEqual(
          buffers,
        );
      });
    },
  );
}
