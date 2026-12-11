import fs from "node:fs/promises";
import path from "node:path";
import {
  detectAndLoadAgentHarnessPromptImages,
  queueAgentHarnessMessage,
  resolveActiveEmbeddedRunSessionId,
  runAgentHarnessGatewayQuestion,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  createWorkspaceAttachmentPreparer,
  registerAgentWorkspaceAccess,
  type AgentWorkspaceAccess,
} from "openclaw/plugin-sdk/agent-workspace-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { getMediaDir } from "openclaw/plugin-sdk/media-runtime";
import { createRemoteShellSandboxFsBridge } from "openclaw/plugin-sdk/sandbox";
import { upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import {
  appendSessionTranscriptMessageByIdentity,
  readVisibleSessionTranscriptMessageEntries,
} from "openclaw/plugin-sdk/session-transcript-runtime";
import { createSolidPngBuffer } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { CODEX_TURN_START_TEXT_INPUT_MAX_CHARS } from "./context-engine-projection.js";
import { createCodexNativeTestState } from "./native-app-server.test-support.js";
import type { CodexUserInput } from "./protocol.js";
import { CodexAppServerRpcError } from "./rpc-error.js";
import {
  createParams,
  createStartedThreadHarness,
  bindProductionHarnessHostCapabilitiesForTest,
  fastWait,
  runCodexAppServerAttempt,
  setCodexAppServerClientFactoryForTest,
  setupRunAttemptTestHooks,
  tempDir,
} from "./run-attempt-test-harness.js";
import { createIsolatedCodexAppServerClient } from "./shared-client.js";
import {
  listenForNativeResponses,
  nativeAppServerOptions,
  nativeProviderConfig,
} from "./thread-native.test-support.js";
import { CODEX_APP_SERVER_VERSION } from "./version.js";

type QueueOptions = NonNullable<Parameters<typeof queueAgentHarnessMessage>[2]>;
type Recorder = NonNullable<QueueOptions["userTurnTranscriptRecorder"]>;
type UserMessage = NonNullable<Recorder["message"]>;
type Scenario = "offloaded" | "mixed" | "resolved";
type SteerRequest = {
  threadId: string;
  expectedTurnId: string;
  clientUserMessageId: string;
  input: CodexUserInput[];
};

setupRunAttemptTestHooks();
vi.unmock("node:child_process");
const managedFixtures: string[] = [];
afterEach(async () => {
  await Promise.all(
    managedFixtures.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

async function createMediaFixture(scenario: Scenario, managed = false) {
  const root = await fs.realpath(tempDir);
  const params = createParams(path.join(root, "session.jsonl"), path.join(root, "workspace"));
  params.modelId = "gpt-5.6-luna";
  params.model = {
    ...params.model,
    id: params.modelId,
    name: params.modelId,
    input: ["text", "image"],
  };
  await fs.mkdir(params.workspaceDir, { recursive: true });
  let mediaDir = params.workspaceDir;
  if (managed) {
    const inbound = path.join(getMediaDir(), "inbound");
    await fs.mkdir(inbound, { recursive: true });
    mediaDir = await fs.mkdtemp(path.join(inbound, "steering-"));
    managedFixtures.push(mediaDir);
  }
  const blueBytes = createSolidPngBuffer(1, 1, { r: 0, g: 0, b: 255 });
  const greenBytes = createSolidPngBuffer(1, 1, { r: 0, g: 255, b: 0 });
  const redBytes = createSolidPngBuffer(1, 1, { r: 255, g: 0, b: 0 });
  const blue = { path: path.join(mediaDir, "blue.png"), contentType: "image/png" };
  const green = { path: path.join(mediaDir, "green.png"), contentType: "image/png" };
  const document = {
    path: path.join(mediaDir, "document.png"),
    kind: "document" as const,
  };
  const described = {
    path: path.join(mediaDir, "described.png"),
    contentType: "image/png",
  };
  await Promise.all([
    fs.writeFile(blue.path, blueBytes),
    fs.writeFile(green.path, greenBytes),
    fs.writeFile(document.path, redBytes),
    fs.writeFile(described.path, redBytes),
  ]);
  const inline = {
    type: "image" as const,
    data: redBytes.toString("base64"),
    mimeType: "image/png",
  };
  const mixed = scenario !== "offloaded";
  const canonical = scenario === "resolved";
  const media: NonNullable<QueueOptions["media"]> = canonical
    ? [document, described, blue, { kind: "image" }, green]
    : mixed
      ? [blue, { kind: "image" }, green]
      : [blue, green];
  const message: UserMessage & { content: string } = {
    role: "user",
    content: "compare these attachments",
    timestamp: 1_750_000_000_000,
    __openclaw: {
      media,
      ...(canonical
        ? {
            mediaImageLayout: {
              slots: [
                { kind: "offloaded", factIndex: 2 },
                { kind: "inline", factIndex: 3 },
                { kind: "offloaded", factIndex: 4 },
              ],
              suppressedFactIndexes: [1],
            },
          }
        : {}),
    },
  };
  const target = {
    agentId: "main",
    sessionId: params.sessionId,
    sessionKey: params.sessionKey!,
    storePath: path.join(root, "sessions.sqlite"),
  };
  params.sessionTarget = target;
  await upsertSessionEntry({
    ...target,
    entry: { sessionId: params.sessionId, sessionFile: params.sessionFile, updatedAt: Date.now() },
  });
  let persisted = false;
  const recorder = {
    message:
      scenario === "resolved"
        ? { ...message, __openclaw: { media: [green, { kind: "image" }, blue] } }
        : message,
    resolveMessage: vi.fn(async (): Promise<UserMessage> => message),
    getAdmissionReceipt: () => undefined,
    markRuntimePersistencePending: vi.fn(),
    markRuntimePersisted: vi.fn(),
    markBlocked: vi.fn(),
    hasPersisted: () => persisted,
    isBlocked: () => false,
    hasRuntimePersistencePending: () => false,
    waitForRuntimePersistence: async () => {},
    persistApproved: vi.fn(async () => {
      if (!persisted) {
        const result = await appendSessionTranscriptMessageByIdentity({
          ...target,
          message,
          cwd: params.workspaceDir,
        });
        persisted = Boolean(result);
      }
      return undefined;
    }),
    persistBlocked: vi.fn(async () => undefined),
    persistFallback: vi.fn(async () => undefined),
  } satisfies Recorder;
  const options: QueueOptions = {
    debounceMs: 0,
    isInboundUserMessage: true,
    get toolAuthorityFingerprint() {
      return params.toolAuthorityFingerprint;
    },
    waitForTranscriptCommit: true,
    images: mixed ? [inline] : [],
    // Deliberately disagree with the recorder's canonical facts and layout.
    media: canonical ? [green, { kind: "image" }, blue] : media,
    imageOrder: canonical
      ? ["inline", "offloaded", "offloaded"]
      : mixed
        ? ["offloaded", "inline", "offloaded"]
        : ["offloaded", "offloaded"],
    ...(canonical ? { userTurnTranscriptRecorder: recorder } : {}),
  };
  const expectedImages = [
    { type: "image", url: `data:image/png;base64,${blueBytes.toString("base64")}` },
    ...(mixed ? [{ type: "image", url: `data:image/png;base64,${inline.data}` }] : []),
    { type: "image", url: `data:image/png;base64,${greenBytes.toString("base64")}` },
  ];
  const readSteeredMessages = async () =>
    (await readVisibleSessionTranscriptMessageEntries(target))
      .map((entry) => entry.message)
      .filter((entry) => entry.role === "user" && entry.timestamp === message.timestamp);
  return {
    params,
    options,
    message,
    recorder,
    canonicalMedia: media,
    expectedImages,
    readSteeredMessages,
  };
}

type MediaFixture = Awaited<ReturnType<typeof createMediaFixture>>;
type StartedHarness = ReturnType<typeof createStartedThreadHarness>;

async function relocateSteeringImage(
  fixture: MediaFixture,
  source: "session" | "sibling" | "shared",
) {
  const stateDir = path.dirname(getMediaDir());
  const sandboxesDir = path.join(stateDir, "sandboxes");
  const sharedWorkspaceDir = path.join(stateDir, "workspace");
  await Promise.all([
    fs.mkdir(sandboxesDir, { recursive: true }),
    fs.mkdir(sharedWorkspaceDir, { recursive: true }),
  ]);
  const sessionWorkspace = await fs.mkdtemp(path.join(sandboxesDir, "steering-session-"));
  const siblingWorkspace = await fs.mkdtemp(path.join(sandboxesDir, "steering-sibling-"));
  const sharedWorkspace = await fs.mkdtemp(path.join(sharedWorkspaceDir, "steering-shared-"));
  managedFixtures.push(sessionWorkspace, siblingWorkspace, sharedWorkspace);
  fixture.params.workspaceDir = sessionWorkspace;
  const sourceDir =
    source === "session"
      ? sessionWorkspace
      : source === "sibling"
        ? siblingWorkspace
        : sharedWorkspace;
  const imagePath = path.join(sourceDir, `${source}.png`);
  const imageBytes = createSolidPngBuffer(1, 1, { r: 0, g: 0, b: 255 });
  await fs.writeFile(imagePath, imageBytes);
  const media = [{ path: imagePath, contentType: "image/png" }];
  fixture.options.media = media;
  fixture.options.imageOrder = ["offloaded"];
  fixture.message["__openclaw"] = { media };
  fixture.recorder.message = fixture.message;
  fixture.options.userTurnTranscriptRecorder = fixture.recorder;
  return imageBytes;
}

async function withActiveMediaTurn(
  fixture: MediaFixture,
  harness: StartedHarness,
  exercise: (controller: AbortController) => Promise<void>,
) {
  // Drive media/closure ordering without charging filesystem setup to the run budget.
  // The turn-context handoff adds another native request before steering becomes active.
  fixture.params.timeoutMs = 60_000;
  vi.useFakeTimers();
  const controller = new AbortController();
  const started = createDeferred<void>();
  const onAgentEvent = fixture.params.onAgentEvent;
  fixture.params.abortSignal = controller.signal;
  fixture.params.onAgentEvent = (event) => {
    if (event.stream === "lifecycle" && event.data.phase === "start") {
      started.resolve();
    }
    return onAgentEvent?.(event);
  };
  const run = runCodexAppServerAttempt(fixture.params);
  try {
    // Polling waitFor advances fake time while cold runtime preparation is still loading.
    await started.promise;
    await run.waitForTurnAccepted();
    expect(harness.requests.some((entry) => entry.method === "turn/start")).toBe(true);
    expect(resolveActiveEmbeddedRunSessionId(fixture.params.sessionKey!)).toBe(
      fixture.params.sessionId,
    );
    await exercise(controller);
  } finally {
    // Assertions may fail while a steer awaits consumption; always retire its owner.
    controller.abort();
    await run;
  }
}

async function notifyConsumed(harness: StartedHarness, clientId: string, turnId = "turn-1") {
  await harness.notify({
    method: "item/completed",
    params: {
      threadId: "thread-1",
      turnId,
      item: { id: `user-${clientId}`, type: "userMessage", clientId },
    },
  });
}

function registerSteeringWorkspace(
  fixture: MediaFixture,
  prepareTurnAttachments?: AgentWorkspaceAccess["prepareTurnAttachments"],
) {
  return registerAgentWorkspaceAccess(fixture.params.workspaceDir, {
    bridge: {
      readFileWithSource: async () => {
        throw Object.assign(new Error("No bootstrap file in remote fixture"), { code: "ENOENT" });
      },
      readFile: async () => Buffer.alloc(0),
      writeFile: async () => {},
      stat: async () => null,
    },
    prepareTurnAttachments,
  });
}

describe("Codex active-run steering media", () => {
  it.each([
    { source: "session", accepted: true },
    { source: "sibling", accepted: false },
    { source: "shared", accepted: false },
  ] as const)(
    "with workspaceOnly false accepts $source workspace images: $accepted",
    async ({ source, accepted: expectedAccepted }) => {
      const fixture = await createMediaFixture("offloaded");
      fixture.params.config = {
        ...fixture.params.config,
        tools: { ...fixture.params.config?.tools, fs: { workspaceOnly: false } },
      };
      const imageBytes = await relocateSteeringImage(fixture, source);
      const harness = createStartedThreadHarness();
      await withActiveMediaTurn(fixture, harness, async () => {
        const accepted = vi.fn();
        expect(
          queueAgentHarnessMessage(fixture.params.sessionId, "inspect this", {
            ...fixture.options,
            onQueueAccepted: accepted,
          }),
        ).toBe(true);
        await vi.waitFor(
          () => expect(accepted).toHaveBeenCalledExactlyOnceWith(expectedAccepted),
          fastWait,
        );
        const steers = harness.requests.filter((entry) => entry.method === "turn/steer");
        if (expectedAccepted) {
          expect(steers).toHaveLength(1);
          expect((steers[0]!.params as SteerRequest).input).toEqual([
            { type: "text", text: "inspect this", text_elements: [] },
            { type: "image", url: `data:image/png;base64,${imageBytes.toString("base64")}` },
          ]);
        } else {
          expect(steers).toEqual([]);
          expect(fixture.recorder.persistApproved).not.toHaveBeenCalled();
          expect(await fixture.readSteeredMessages()).toEqual([]);
        }
      });
    },
  );

  it.each([
    { source: "session", accepted: true },
    { source: "sibling", accepted: false },
    { source: "shared", accepted: false },
  ] as const)(
    "with a native app-server accepts $source workspace images: $accepted",
    async ({ source, accepted: expectedAccepted }) => {
      const fixture = await createMediaFixture("offloaded");
      fixture.params.config = {
        ...fixture.params.config,
        tools: { ...fixture.params.config?.tools, fs: { workspaceOnly: false } },
      };
      const imageBytes = await relocateSteeringImage(fixture, source);
      const nativeRoot = path.join(tempDir, `native-${source}`);
      await fs.mkdir(nativeRoot, { recursive: true });
      const native = await createCodexNativeTestState(await fs.realpath(nativeRoot));
      const providerStarted = createDeferred<void>();
      const openResponses = new Set<import("node:http").ServerResponse>();
      const port = await listenForNativeResponses({ onTestFinished }, (request, response) => {
        request.resume();
        request.on("end", () => {
          if (request.method !== "POST" || request.url !== "/v1/responses") {
            response.writeHead(404).end();
            return;
          }
          openResponses.add(response);
          response.on("close", () => openResponses.delete(response));
          response.writeHead(200, { "Content-Type": "text/event-stream" });
          response.write(
            `event: response.created\ndata: ${JSON.stringify({
              type: "response.created",
              response: { id: `steering-${source}` },
            })}\n\n`,
          );
          providerStarted.resolve();
        });
      });
      await fs.writeFile(
        path.join(native.codexHome, "config.toml"),
        nativeProviderConfig(
          "steering-proof",
          port,
          ['sandbox_mode="read-only"', "allow_login_shell=false"],
          ["code_mode=false", "shell_snapshot=false"],
        ),
      );
      const appServer = { ...nativeAppServerOptions(native), sandbox: "read-only" as const };
      const client = await createIsolatedCodexAppServerClient({
        startOptions: appServer.start,
        agentDir: path.join(nativeRoot, "agent"),
        authProfileId: null,
        config: {},
        timeoutMs: 20_000,
      });
      expect(client.getServerVersion()).toBe(CODEX_APP_SERVER_VERSION);
      const nativeSteers: SteerRequest[] = [];
      const request = client.request.bind(client);
      vi.spyOn(client, "request").mockImplementation(async (method, params, options) => {
        const result = await request(method, params, options);
        if (method === "turn/steer") {
          nativeSteers.push(params as SteerRequest);
        }
        return result;
      });
      setCodexAppServerClientFactoryForTest(async () => client);
      fixture.params.timeoutMs = 60_000;
      const controller = new AbortController();
      fixture.params.abortSignal = controller.signal;
      const run = runCodexAppServerAttempt(fixture.params, {
        pluginConfig: { appServer: { homeScope: "user" } },
      });
      try {
        await run.waitForTurnAccepted();
        await providerStarted.promise;
        const accepted = vi.fn();
        expect(
          queueAgentHarnessMessage(fixture.params.sessionId, "inspect this", {
            ...fixture.options,
            onQueueAccepted: accepted,
            waitForTranscriptCommit: false,
          }),
        ).toBe(true);
        await vi.waitFor(
          () => expect(accepted).toHaveBeenCalledExactlyOnceWith(expectedAccepted),
          fastWait,
        );
        if (expectedAccepted) {
          expect(nativeSteers).toHaveLength(1);
          expect(nativeSteers[0]!.input).toEqual([
            { type: "text", text: "inspect this", text_elements: [] },
            { type: "image", url: `data:image/png;base64,${imageBytes.toString("base64")}` },
          ]);
        } else {
          expect(nativeSteers).toEqual([]);
          expect(fixture.recorder.persistApproved).not.toHaveBeenCalled();
          expect(await fixture.readSteeredMessages()).toEqual([]);
        }
      } finally {
        controller.abort();
        for (const response of openResponses) {
          response.end();
        }
        await run;
        await client.closeAndWait();
      }
    },
    60_000,
  );

  it.each(["ro"] as const)(
    "prepares remote attachments with sandbox access %s without changing images or transcript",
    async (workspaceAccess) => {
      const fixture = await createMediaFixture("resolved", true);
      const sandboxRoot = path.join(tempDir, "sandbox");
      await fs.mkdir(sandboxRoot);
      const docker = {
        image: "fixture",
        containerPrefix: "fixture",
        workdir: "/workspace",
        readOnlyRoot: true,
        tmpfs: [],
        network: "none",
        capDrop: [],
      };
      fixture.params.sandbox = {
        enabled: true,
        backendId: "docker",
        sessionKey: fixture.params.sessionKey!,
        workspaceDir: sandboxRoot,
        agentWorkspaceDir: fixture.params.workspaceDir,
        workspaceAccess,
        runtimeId: "fixture",
        runtimeLabel: "fixture",
        containerName: "fixture",
        containerWorkdir: "/workspace",
        docker,
        tools: { allow: [], deny: [] },
        browserAllowHostControl: false,
        fsBridge: createRemoteShellSandboxFsBridge({
          sandbox: {
            workspaceDir: sandboxRoot,
            agentWorkspaceDir: fixture.params.workspaceDir,
            workspaceAccess,
            containerName: "fixture",
            containerWorkdir: "/workspace",
            docker,
          },
          runtime: {
            remoteWorkspaceDir: "/workspace",
            remoteAgentWorkspaceDir: "/agent",
            runRemoteShellScript: async () => {
              throw new Error("Gateway originals are not in the sandbox");
            },
          },
        }),
      };
      // Deferred originals must be resolved even when the initial snapshot has no file paths.
      fixture.recorder.message = { ...fixture.message, __openclaw: { media: [{ kind: "image" }] } };
      fixture.options.media = [];
      const note = "Attachments are available in /remote/workspace/.inputs/steered-turn.";
      const prepare = vi.fn<NonNullable<AgentWorkspaceAccess["prepareTurnAttachments"]>>(
        async (_turn, assertCurrent) => {
          assertCurrent();
          return note;
        },
      );
      const release = registerSteeringWorkspace(fixture, prepare);
      const harness = createStartedThreadHarness();
      try {
        await withActiveMediaTurn(fixture, harness, async () => {
          const accepted = vi.fn();
          expect(
            queueAgentHarnessMessage(fixture.params.sessionId, fixture.message.content, {
              ...fixture.options,
              onQueueAccepted: accepted,
            }),
          ).toBe(true);
          await vi.waitFor(() => expect(accepted).toHaveBeenCalledExactlyOnceWith(true), fastWait);
          const steer = harness.requests.find((entry) => entry.method === "turn/steer")
            ?.params as SteerRequest;
          expect(steer.input).toEqual([
            { type: "text", text: `${fixture.message.content}\n\n${note}`, text_elements: [] },
            ...fixture.expectedImages,
          ]);
          expect(prepare).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              media: fixture.canonicalMedia.map((fact) => expect.objectContaining(fact)),
              config: fixture.params.config,
              abortSignal: expect.any(AbortSignal),
            }),
            expect.any(Function),
          );
          await notifyConsumed(harness, steer.clientUserMessageId);
          expect(await fixture.readSteeredMessages()).toEqual([fixture.message]);
        });
      } finally {
        release();
      }
    },
  );

  it("retains required remote paths when native steering exceeds the text limit", async () => {
    const fixture = await createMediaFixture("resolved", true);
    const prompt = "x".repeat(CODEX_TURN_START_TEXT_INPUT_MAX_CHARS - 16);
    fixture.message.content = prompt;
    fixture.recorder.message = fixture.message;
    const staged = new Map<string, Buffer>();
    const prepare = createWorkspaceAttachmentPreparer({
      remoteRoot: "/remote/workspace",
      createBridge: () => ({
        readFile: async ({ filePath }) => {
          const bytes = staged.get(filePath);
          if (!bytes) {
            throw new Error("Remote fixture file is missing");
          }
          return bytes;
        },
        stat: async ({ filePath }) => {
          const bytes = staged.get(filePath);
          return bytes ? { type: "file", size: bytes.length, mtimeMs: 1 } : null;
        },
        createFileExclusive: async ({ filePath, data }) => {
          if (staged.has(filePath)) {
            return "exists";
          }
          staged.set(filePath, Buffer.from(data));
          return "created";
        },
      }),
    });
    let remoteNote: string | undefined;
    const release = registerSteeringWorkspace(fixture, async (turn, assertCurrent) => {
      remoteNote = await prepare(turn, assertCurrent);
      return remoteNote;
    });
    let serializedScalars = 0;
    const harness = createStartedThreadHarness(
      async (method, params) => {
        if (method !== "turn/steer") {
          return undefined;
        }
        const input = (params as SteerRequest).input;
        for (const item of input) {
          if (item.type === "text") {
            const characters = item.text[Symbol.iterator]();
            while (!characters.next().done) {
              serializedScalars += 1;
            }
          }
        }
        if (serializedScalars > CODEX_TURN_START_TEXT_INPUT_MAX_CHARS) {
          throw new CodexAppServerRpcError(
            {
              code: -32602,
              message: `Input exceeds the maximum length of ${CODEX_TURN_START_TEXT_INPUT_MAX_CHARS} characters.`,
              data: {
                input_error_code: "input_too_large",
                max_chars: CODEX_TURN_START_TEXT_INPUT_MAX_CHARS,
                actual_chars: serializedScalars,
              },
            },
            method,
          );
        }
        return {};
      },
      { persistedThreads: [] },
    );
    const run = runCodexAppServerAttempt(fixture.params);
    try {
      await run.waitForTurnAccepted();
      const options = { ...fixture.options, userTurnTranscriptRecorder: fixture.recorder };
      const fallback = vi.fn((text: string, input: QueueOptions) => ({ text, input }));
      const accepted = vi.fn((value: boolean) => {
        if (!value) {
          fallback(prompt, options);
        }
      });
      expect(
        queueAgentHarnessMessage(fixture.params.sessionId, prompt, {
          ...options,
          onQueueAccepted: accepted,
        }),
      ).toBe(true);
      await vi.waitFor(() => expect(accepted).toHaveBeenCalledOnce(), fastWait);
      expect(remoteNote).toBeDefined();
      const files = [...staged.keys()].filter((file) => !file.endsWith("/.gitignore"));
      expect(files).toHaveLength(4);
      for (const file of files) {
        const original = fixture.canonicalMedia.find(
          (fact) => fact.path && file.endsWith(`/input-${path.basename(fact.path)}`),
        );
        expect(staged.get(file)).toEqual(await fs.readFile(original!.path!));
        expect(remoteNote).toContain(`/remote/workspace/${file}`);
      }
      if (!("writes" in harness)) {
        throw new Error("Remote-path proof requires native client serialization");
      }
      const requests = harness.writes
        .map((line) => JSON.parse(line))
        .filter((frame) => frame.method === "turn/steer");
      expect(requests).toHaveLength(1);
      const steer = requests[0]!.params as SteerRequest;
      expect(steer.input.slice(1)).toEqual(fixture.expectedImages);
      const text = steer.input[0]?.type === "text" ? steer.input[0].text : "";
      let consumed = false;
      if (accepted.mock.calls[0]?.[0]) {
        await notifyConsumed(harness, steer.clientUserMessageId);
        consumed = true;
      }
      const fallbackPayload = fallback.mock.results[0]?.value;
      expect({
        stagedPathsSent: files.every((file) => text.includes(`/remote/workspace/${file}`)),
        requiredPromptIntact: text.startsWith(prompt),
        serializedScalars,
        accepted: accepted.mock.calls[0]?.[0],
        consumed,
        fallbackSelected: fallbackPayload?.text === prompt && fallbackPayload.input === options,
      }).toEqual({
        stagedPathsSent: true,
        requiredPromptIntact: true,
        serializedScalars: prompt.length + 2 + remoteNote!.length,
        accepted: false,
        consumed: false,
        fallbackSelected: true,
      });
      expect(await fixture.readSteeredMessages()).toEqual([fixture.message]);
      await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
      await run;
    } finally {
      release();
      harness.close();
      await Promise.allSettled([run]);
    }
  });

  it.each(["replaced", "host-closed"] as const)(
    "rejects %s workspace attachment preparation before native steering",
    async (failure) => {
      const fixture = await createMediaFixture("resolved");
      const closeHost = await bindProductionHarnessHostCapabilitiesForTest(fixture.params);
      const prepared = createDeferred<string>();
      const prepare = vi.fn<NonNullable<AgentWorkspaceAccess["prepareTurnAttachments"]>>(
        async () => await prepared.promise,
      );
      const release = registerSteeringWorkspace(fixture, prepare);
      let releaseReplacement: (() => void) | undefined;
      const harness = createStartedThreadHarness();
      try {
        await withActiveMediaTurn(fixture, harness, async () => {
          const accepted = vi.fn();
          expect(
            queueAgentHarnessMessage(fixture.params.sessionId, fixture.message.content, {
              ...fixture.options,
              onQueueAccepted: accepted,
            }),
          ).toBe(true);
          await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce(), fastWait);
          expect(harness.requests.filter((entry) => entry.method === "turn/steer")).toEqual([]);
          if (failure === "replaced") {
            release();
            releaseReplacement = registerSteeringWorkspace(fixture, prepare);
          } else {
            closeHost();
          }
          prepared.resolve("Attachments prepared.");
          await vi.waitFor(() => expect(accepted).toHaveBeenCalledExactlyOnceWith(false), fastWait);
          expect(harness.requests.filter((entry) => entry.method === "turn/steer")).toEqual([]);
          expect(fixture.recorder.persistApproved).not.toHaveBeenCalled();
          expect(await fixture.readSteeredMessages()).toEqual([]);
        });
      } finally {
        prepared.resolve("Attachments prepared.");
        closeHost();
        release();
        releaseReplacement?.();
      }
    },
  );

  it("keeps consumed question answers accepted when their host closes during the response", async () => {
    const fixture = await createMediaFixture("offloaded");
    const onAttemptTimeout = vi.fn();
    fixture.params.onAttemptTimeout = onAttemptTimeout;
    const closeHost = await bindProductionHarnessHostCapabilitiesForTest(fixture.params);
    const harness = createStartedThreadHarness();
    await withActiveMediaTurn(fixture, harness, async (controller) => {
      const result = { status: "answered" as const, answers: { answers: { choice: ["yes"] } } };
      const answer = createDeferred<typeof result>();
      const onBlockReply = vi.fn();
      const questionId = "ask_0123456789abcdef0123456789abcdef";
      const gatewayCall = vi.fn(async (method: string) => {
        if (method === "question.request") {
          return { id: questionId };
        }
        if (method === "question.waitAnswer") {
          return await answer.promise;
        }
        if (method === "question.resolve") {
          answer.resolve(result);
          closeHost();
          return {};
        }
        throw new Error(`unexpected question method: ${method}`);
      });
      const question = runAgentHarnessGatewayQuestion({
        questionId,
        questions: [{ id: "choice", header: "Choice", question: "Continue?", options: [] }],
        sessionKey: fixture.params.sessionKey!,
        timeoutMs: 60_000,
        gatewayCall,
        delivery: { onBlockReply },
        signal: controller.signal,
      });
      try {
        await vi.waitFor(() => expect(onBlockReply).toHaveBeenCalledOnce(), fastWait);
        expect(onAttemptTimeout).not.toHaveBeenCalled();
        const accepted = vi.fn();
        expect(
          queueAgentHarnessMessage(fixture.params.sessionId, "yes", {
            debounceMs: 0,
            isInboundUserMessage: true,
            toolAuthorityFingerprint: fixture.params.toolAuthorityFingerprint,
            onQueueAccepted: accepted,
          }),
        ).toBe(true);
        await expect(question).resolves.toEqual(result);
        await vi.waitFor(() => expect(accepted).toHaveBeenCalledExactlyOnceWith(true), fastWait);
        expect(onAttemptTimeout).not.toHaveBeenCalled();
        expect(harness.requests.filter((entry) => entry.method === "turn/steer")).toEqual([]);
      } finally {
        closeHost();
        answer.resolve(result);
        await question;
      }
    });
  });

  it.each(["outside-workspace"] as const)(
    "rejects a %s structured image before dispatch or persistence",
    async () => {
      const fixture = await createMediaFixture("offloaded");
      fixture.params.config = { ...fixture.params.config, tools: { fs: { workspaceOnly: true } } };
      const imagePath = path.join(await fs.realpath(tempDir), "unavailable.png");
      await fs.writeFile(imagePath, createSolidPngBuffer(1, 1, { r: 0, g: 0, b: 255 }));
      fixture.options.media = [{ path: imagePath, contentType: "image/png" }];
      fixture.options.imageOrder = ["offloaded"];
      fixture.message["__openclaw"] = { media: fixture.options.media };
      fixture.options.userTurnTranscriptRecorder = fixture.recorder;
      const harness = createStartedThreadHarness();
      await withActiveMediaTurn(fixture, harness, async () => {
        const accepted = vi.fn();
        expect(
          queueAgentHarnessMessage(fixture.params.sessionId, "inspect this", {
            ...fixture.options,
            onQueueAccepted: accepted,
          }),
        ).toBe(true);
        await vi.waitFor(() => expect(accepted).toHaveBeenCalledExactlyOnceWith(false), fastWait);
        expect(harness.requests.filter((entry) => entry.method === "turn/steer")).toEqual([]);
        expect(fixture.recorder.persistApproved).not.toHaveBeenCalled();
        expect(await fixture.readSteeredMessages()).toEqual([]);
      });
    },
  );

  it("rejects hydrated media after its captured host authority closes", async () => {
    const fixture = await createMediaFixture("resolved");
    const closeHost = await bindProductionHarnessHostCapabilitiesForTest(fixture.params);
    const prepared = createDeferred<UserMessage>();
    fixture.recorder.resolveMessage.mockImplementation(() => prepared.promise);
    const harness = createStartedThreadHarness();
    await withActiveMediaTurn(fixture, harness, async () => {
      const accepted = vi.fn();
      try {
        expect(
          queueAgentHarnessMessage(fixture.params.sessionId, "delayed image", {
            ...fixture.options,
            onQueueAccepted: accepted,
          }),
        ).toBe(true);
        await vi.waitFor(
          () => expect(fixture.recorder.resolveMessage).toHaveBeenCalledOnce(),
          fastWait,
        );
        expect(accepted).not.toHaveBeenCalled();
        closeHost();
        prepared.resolve(fixture.message);
        // Host closure does not settle the queue itself: rejection here comes
        // from the authority check after the real hydrator returns.
        await vi.waitFor(() => expect(accepted).toHaveBeenCalledExactlyOnceWith(false), fastWait);
        expect(harness.requests.filter((entry) => entry.method === "turn/steer")).toEqual([]);
        expect(fixture.recorder.persistApproved).not.toHaveBeenCalled();
        expect(await fixture.readSteeredMessages()).toEqual([]);
      } finally {
        closeHost();
        prepared.resolve(fixture.message);
      }
    });
  });

  it("keeps later text behind the reserved image preparation slot", async () => {
    const fixture = await createMediaFixture("resolved");
    const prepared = createDeferred<UserMessage>();
    fixture.recorder.resolveMessage.mockImplementation(() => prepared.promise);
    const harness = createStartedThreadHarness();
    await withActiveMediaTurn(fixture, harness, async () => {
      const firstAccepted = vi.fn();
      const secondAccepted = vi.fn();
      try {
        expect(
          queueAgentHarnessMessage(fixture.params.sessionId, "first image", {
            ...fixture.options,
            onQueueAccepted: firstAccepted,
          }),
        ).toBe(true);
        await vi.waitFor(
          () => expect(fixture.recorder.resolveMessage).toHaveBeenCalledOnce(),
          fastWait,
        );
        expect(
          queueAgentHarnessMessage(fixture.params.sessionId, "later text", {
            debounceMs: 0,
            onQueueAccepted: secondAccepted,
          }),
        ).toBe(true);
        expect(harness.requests.filter((entry) => entry.method === "turn/steer")).toEqual([]);
        prepared.resolve(fixture.message);
        await vi.waitFor(
          () => expect(secondAccepted).toHaveBeenCalledExactlyOnceWith(true),
          fastWait,
        );
        expect(firstAccepted).toHaveBeenCalledExactlyOnceWith(true);
        const steers = harness.requests
          .filter((entry) => entry.method === "turn/steer")
          .map((entry) => entry.params as SteerRequest);
        expect(steers.map((entry) => entry.input)).toEqual([
          [{ type: "text", text: "first image", text_elements: [] }, ...fixture.expectedImages],
          [{ type: "text", text: "later text", text_elements: [] }],
        ]);
        expect(fixture.recorder.persistApproved).toHaveBeenCalledOnce();
        for (const steer of steers) {
          await notifyConsumed(harness, steer.clientUserMessageId);
        }
        expect(fixture.recorder.persistApproved).toHaveBeenCalledOnce();
      } finally {
        prepared.resolve(fixture.message);
      }
    });
  });

  it("leaves rejected steering intact for a caller-owned fallback consumer", async () => {
    const fixture = await createMediaFixture("mixed");
    const harness = createStartedThreadHarness(async (method) => {
      if (method === "turn/steer") {
        throw new Error("no active turn to steer");
      }
    });
    await withActiveMediaTurn(fixture, harness, async () => {
      const originalText = "  preserve this caption\n";
      const originalOptions = { ...fixture.options, userTurnTranscriptRecorder: fixture.recorder };
      const expectedPayload = {
        text: originalText,
        images: structuredClone(originalOptions.images),
        imageOrder: structuredClone(originalOptions.imageOrder),
        media: structuredClone(originalOptions.media),
      };
      // The SDK exposes eligibility plus acceptance, not the Gateway fallback dispatcher.
      // Consume the actual retained inputs after rejection; do not compare an object to itself.
      const fallback = vi.fn(async (text: string, options: QueueOptions) => ({
        payload: structuredClone({
          text,
          images: options.images,
          imageOrder: options.imageOrder,
          media: options.media,
        }),
        recorder: options.userTurnTranscriptRecorder,
        hydrated: await detectAndLoadAgentHarnessPromptImages({
          prompt: text,
          existingImages: options.images,
          imageOrder: options.imageOrder,
          media: options.media,
          workspaceDir: fixture.params.workspaceDir,
          model: fixture.params.model,
          workspaceOnly: true,
        }),
      }));
      let fallbackResult: ReturnType<typeof fallback> | undefined;
      const accepted = vi.fn((value: boolean) => {
        if (!value) {
          fallbackResult = fallback(originalText, originalOptions);
        }
      });
      expect(
        queueAgentHarnessMessage(fixture.params.sessionId, originalText, {
          ...originalOptions,
          onQueueAccepted: accepted,
        }),
      ).toBe(true);
      await vi.waitFor(() => expect(accepted).toHaveBeenCalledExactlyOnceWith(false), fastWait);
      const result = await fallbackResult;
      expect(result?.payload).toEqual(expectedPayload);
      expect(result?.recorder).toBe(fixture.recorder);
      expect(
        result?.hydrated.images.map((image) => ({
          type: image.type,
          url: `data:${image.mimeType};base64,${image.data}`,
        })),
      ).toEqual(fixture.expectedImages);
      expect(result?.hydrated.loadedCount).toBe(2);
      expect(fallback).toHaveBeenCalledOnce();
      const steer = harness.requests.find((entry) => entry.method === "turn/steer")
        ?.params as SteerRequest;
      await notifyConsumed(harness, steer.clientUserMessageId);
      expect(fixture.recorder.persistApproved).toHaveBeenCalledOnce();
      expect(await fixture.readSteeredMessages()).toEqual([fixture.message]);
      await result?.recorder?.persistApproved();
      expect(await fixture.readSteeredMessages()).toEqual([fixture.message]);
    });
  });

  it("does not consume an offloaded image caption as a pending text-only answer", async () => {
    const fixture = await createMediaFixture("offloaded");
    fixture.params.onBlockReply = vi.fn();
    const harness = createStartedThreadHarness();
    await withActiveMediaTurn(fixture, harness, async () => {
      const response = harness.handleServerRequest({
        id: "request-image-answer",
        method: "item/tool/requestUserInput",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "ask-image-answer",
          isBlocking: true,
          questions: [
            {
              id: "answer",
              header: "Answer",
              question: "Enter an answer",
              isSecret: true,
              isOther: false,
              options: null,
            },
          ],
        },
      });
      await vi.waitFor(() => expect(fixture.params.onBlockReply).toHaveBeenCalledOnce(), fastWait);
      const accepted = vi.fn();
      expect(
        queueAgentHarnessMessage(fixture.params.sessionId, "image caption", {
          ...fixture.options,
          onQueueAccepted: accepted,
        }),
      ).toBe(true);
      await vi.waitFor(() => expect(accepted).toHaveBeenCalledExactlyOnceWith(true), fastWait);
      await expect(response).resolves.toEqual({ answers: {} });
      const steer = harness.requests.find((entry) => entry.method === "turn/steer")
        ?.params as SteerRequest;
      expect(steer?.input).toEqual([
        { type: "text", text: "image caption", text_elements: [] },
        ...fixture.expectedImages,
      ]);
      await notifyConsumed(harness, steer.clientUserMessageId);
    });
  });
});
