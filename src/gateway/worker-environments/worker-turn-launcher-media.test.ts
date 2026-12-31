import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import {
  installSessionPlacementAdmissionProvider,
  withSessionPlacementTurnAdmission,
} from "../../agents/session-placement-admission.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
  rotateAgentRunRegistryLifecycleGeneration,
} from "../../infra/agent-run-registry.js";
import { MediaReferenceError } from "../../media/inbound-media-uri.js";
import { readPersistedMediaFacts } from "../../media/media-facts.js";
import { saveMediaBuffer } from "../../media/store.js";
import { waitForSessionRunEnd } from "../../sessions/session-controller.run-end.test-support.js";
import type {
  PersistedUserTurnMessage,
  UserTurnInput,
} from "../../sessions/user-turn-input.types.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { projectPlacementTurnClaim } from "./placement-record.js";
import type { WorkerTunnelHandle } from "./tunnel-contract.js";
import {
  environmentForTunnel,
  expectUncalled,
  runIdentity,
} from "./worker-turn-launcher-flow.test-support.js";
import {
  SESSION_ID,
  attachedEnvironment,
  cleanupWorkerTurnLauncherTest,
  createRemoteExecTunnel,
  createWorkerSessionTurnPlacementProvider,
  openSessionManager,
  placements,
  root,
  runWorkspaceCommandIn,
  seedActivePlacement,
  sessionTarget,
  setupWorkerTurnLauncherTest,
  turn,
} from "./worker-turn-launcher.test-support.js";
import { WORKER_ATTACHMENT_DIRECTORY_PREFIX } from "./workspace-path-exclusions.js";

afterAll(closeStateDatabaseForTest);

type Input = UserTurnInput;
type Command = Parameters<WorkerTunnelHandle["runWorkspaceCommand"]>[0];

function recordInput(input: Input) {
  return createUserTurnTranscriptRecorder({
    target: { ...sessionTarget, sessionEntry: undefined },
    input,
  });
}

const save = (bytes: Buffer, type = "image/png", name?: string) =>
  saveMediaBuffer(bytes, type, "inbound", bytes.length, name);
const ref = ({ id }: { id: string }, contentType = "image/png") => ({
  url: `media://inbound/${id}`,
  contentType,
});
const attachmentOperation = (command: Command) =>
  command.argv[4]?.startsWith(WORKER_ATTACHMENT_DIRECTORY_PREFIX) ? command.argv[5] : undefined;
const stagedName = (index: number, { id }: { id: string }) => {
  const parsed = path.parse(id);
  return `${index}-${parsed.name}${parsed.ext}`;
};
const users = async () =>
  (await openSessionManager())
    .getBranch()
    .flatMap((entry) =>
      entry.type === "message" && entry.message.role === "user" ? [entry.message] : [],
    );

async function harness() {
  const remote = path.join(await fs.realpath(root), "remote");
  await fs.mkdir(remote);
  await seedActivePlacement("remote-exec", remote);
  const environment = attachedEnvironment();
  const run = runWorkspaceCommandIn(remote);
  const intercept = vi.fn(async (_command: Command) => {});
  const tunnel = createRemoteExecTunnel({
    runWorkspaceCommand: vi.fn(async (command: Command) => {
      await intercept(command);
      return await run(command);
    }),
  });
  const provider = createWorkerSessionTurnPlacementProvider({
    placements,
    environments: environmentForTunnel({
      get: () => environment,
      startTunnel: async () => tunnel,
      destroy: async () => environment,
    }),
  });
  onTestFinished(installSessionPlacementAdmissionProvider(provider));
  const observed: Array<{
    prompt: string;
    transcriptPrompt?: string;
    files: Map<string, Buffer>;
    transcriptMessage?: PersistedUserTurnMessage;
  }> = [];
  const readStaged = async (prompt: string) => {
    const files = new Map<string, Buffer>();
    const match = /"(openclaw-inbound-[^"/]+)\/"/u.exec(prompt);
    if (!match) {
      return files;
    }
    const directory = path.join(remote, match[1]!);
    for (const name of (await fs.readdir(directory)).toSorted()) {
      files.set(name, await fs.readFile(path.join(directory, name)));
    }
    return files;
  };
  const execute = async (input: Parameters<typeof provider.executeTurn>[1]) => {
    const runLocal = vi.fn(async () => {
      const transcriptMessage = await input.userTurnTranscriptRecorder?.resolveMessage();
      observed.push({
        prompt: input.prompt,
        transcriptPrompt: input.transcriptPrompt,
        files: await readStaged(input.prompt),
        ...(transcriptMessage ? { transcriptMessage } : {}),
      });
      return { payloads: [{ text: "attachments received" }], meta: { durationMs: 1 } };
    });
    try {
      if (!input.admittedRunContext && input.preparedRunAdmission) {
        input.admittedRunContext = await input.preparedRunAdmission.admit("embedded");
      }
      return {
        result: await withSessionPlacementTurnAdmission(runIdentity(input.runId), input, runLocal),
        runLocal,
      };
    } catch (error) {
      return { error, runLocal };
    }
  };
  const stagedDirectories = async () =>
    (await fs.readdir(remote)).filter((entry) =>
      entry.startsWith(WORKER_ATTACHMENT_DIRECTORY_PREFIX),
    );
  return { remote, environment, tunnel, intercept, execute, observed, stagedDirectories };
}

describe("remote-exec turn media boundary", () => {
  beforeEach(async () => {
    await setupWorkerTurnLauncherTest();
    const bin = path.join(root, "bin");
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupWorkerTurnLauncherTest({ reuseReadWorkers: true });
    vi.unstubAllEnvs();
  });

  it("stages each turn's managed originals for its local run and restores the canonical prompt", async () => {
    const rig = await harness();
    const png = createSolidPngBuffer(2, 2, { r: 255, g: 0, b: 0 });
    const image = await save(png, "image/png", "photo.png");
    const document = await save(Buffer.from("first document"), "text/plain", "notes.txt");
    const media = [ref(image), ref(document, "text/plain")];
    const first = turn("media-first");
    const firstInput = {
      ...first,
      prompt: "compare these",
      userTurnTranscriptRecorder: recordInput({ text: "compare these", media }),
    };
    const firstRun = await rig.execute(firstInput);
    expect(firstRun.error).toBeUndefined();
    expect(firstRun.result).toMatchObject({ payloads: [{ text: "attachments received" }] });
    expect(rig.observed[0]?.prompt).toMatch(
      /^compare these\n\nCurrent attachment originals are available in this execution workspace at "openclaw-inbound-[^"]+\/"/u,
    );
    expect(rig.observed[0]?.transcriptPrompt).toBe("compare these");
    expect([...rig.observed[0]!.files.values()]).toEqual([png, Buffer.from("first document")]);
    expect([...rig.observed[0]!.files.keys()]).toEqual([
      stagedName(1, image),
      stagedName(2, document),
    ]);
    expect(firstInput.prompt).toBe("compare these");
    expect(Reflect.get(firstInput, "transcriptPrompt")).toBeUndefined();

    const followup = await save(Buffer.from("second document"), "text/plain", "next.txt");
    const second = turn("media-second");
    const secondRun = await rig.execute({
      ...second,
      prompt: "read the next file",
      userTurnTranscriptRecorder: recordInput({
        text: "read the next file",
        media: [ref(followup, "text/plain")],
      }),
    });
    expect(secondRun.error).toBeUndefined();
    expect([...rig.observed[1]!.files.values()]).toEqual([Buffer.from("second document")]);
    expect(rig.observed[1]!.prompt).not.toContain(
      /"(openclaw-inbound-[^"/]+)\/"/u.exec(rig.observed[0]!.prompt)![1]!,
    );

    const plain = turn("media-none");
    const plainRun = await rig.execute(plain);
    expect(plainRun.error).toBeUndefined();
    expect(rig.observed[2]).toEqual({
      prompt: plain.prompt,
      transcriptPrompt: undefined,
      files: new Map(),
    });

    await waitForSessionRunEnd(SESSION_ID, null);
    expect(await users()).toEqual([]);
    const runnerMessages = rig.observed.slice(0, 2).map(({ transcriptMessage }) => {
      expect(transcriptMessage).toBeDefined();
      return transcriptMessage!;
    });
    expect(readPersistedMediaFacts(runnerMessages[0]!)).toMatchObject(media);
    expect(readPersistedMediaFacts(runnerMessages[1]!)).toMatchObject([
      ref(followup, "text/plain"),
    ]);
    expect(JSON.stringify(runnerMessages)).not.toContain("openclaw-inbound-");
    await expect(fs.readFile(image.path)).resolves.toEqual(png);
    expect(placements.get(SESSION_ID)).toMatchObject({ state: "active", turnClaim: null });
    for (const input of [first, second, plain]) {
      input.preparedRunAdmission.close();
    }
  });

  it.each([
    {
      label: "an original outside managed storage",
      fact: { path: "/unmanaged/missing.png", contentType: "image/png" },
      error: expect.objectContaining({
        message: expect.stringContaining("unavailable in managed media storage"),
      }),
    },
    {
      label: "a missing managed original",
      fact: { url: "media://inbound/missing-document.txt", contentType: "text/plain" },
      error: expect.any(MediaReferenceError),
    },
  ])("rejects $label before the local run", async ({ fact, error: expected }) => {
    const rig = await harness();
    const input = { ...turn("missing-current"), media: [fact] };
    try {
      const { error, runLocal } = await rig.execute(input);
      expect(error).toEqual(expected);
      expectUncalled(runLocal);
    } finally {
      input.preparedRunAdmission.close();
    }
    expect(rig.intercept.mock.calls.map(([command]) => attachmentOperation(command))).not.toContain(
      "init",
    );
    expect(await rig.stagedDirectories()).toEqual([]);
    expect(placements.get(SESSION_ID)).toMatchObject({ state: "active", turnClaim: null });
    expect(await placements.listPendingWorkspaceResultsAsync()).toEqual([]);
  });

  it.each(["caller", "admission", "replacement", "lifecycle", "claim", "unrelated"] as const)(
    "cancels in-flight attachment staging on %s closure without starting the local run",
    async (closure) => {
      const rig = await harness();
      const input = turn("in-flight-media");
      const controller = new AbortController();
      const saved = await save(Buffer.from("document"), "text/plain", "document.txt");
      let closedAtBoundary: boolean | undefined;
      let closureError: unknown;
      const close = async () => {
        if (closure === "caller") {
          controller.abort(new Error("caller cancelled"));
        } else if (closure === "admission") {
          input.preparedRunAdmission.close();
        } else if (closure === "replacement" || closure === "unrelated") {
          const other = claimAgentRunDelegatedAuthority({
            instanceId: "another-instance",
            runId: closure === "replacement" ? input.runId : "unrelated-run",
          });
          releaseAgentRunDelegatedAuthority(other);
        } else if (closure === "lifecycle") {
          rotateAgentRunRegistryLifecycleGeneration();
        } else {
          const placement = await placements.getAsync(SESSION_ID);
          const claim =
            placement?.state === "active" ? projectPlacementTurnClaim(placement) : undefined;
          if (!claim) {
            throw new Error("missing active claim");
          }
          await placements.releaseTurn(claim);
        }
      };
      rig.intercept.mockImplementation(async (command) => {
        if (attachmentOperation(command) !== "write" || closedAtBoundary !== undefined) {
          return;
        }
        try {
          await close();
        } catch (error) {
          closureError = error;
          throw error;
        }
        let closed = false;
        try {
          command.assertCurrent?.();
          command.signal?.throwIfAborted();
        } catch {
          closed = true;
        }
        closedAtBoundary = closed;
      });
      const { error, runLocal } = await rig.execute({
        ...input,
        abortSignal: controller.signal,
        media: [ref(saved, "text/plain")],
      });
      if (closure === "unrelated") {
        expect(error).toBeUndefined();
        expect(runLocal).toHaveBeenCalledOnce();
        expect(rig.observed[0]?.files).toEqual(
          new Map([[stagedName(1, saved), Buffer.from("document")]]),
        );
        await waitForSessionRunEnd(SESSION_ID, null);
        input.preparedRunAdmission.close();
      } else {
        expect(error).toBeInstanceOf(Error);
        expectUncalled(runLocal);
        if (closure !== "claim") {
          expect(await rig.stagedDirectories()).toEqual([]);
        }
        input.preparedRunAdmission.close();
      }
      expect(closureError).toBeUndefined();
      expect(closedAtBoundary).toBe(closure !== "unrelated");
      expect(
        rig.intercept.mock.calls.filter(([command]) => attachmentOperation(command) === "write"),
      ).toHaveLength(1);
    },
  );
});
