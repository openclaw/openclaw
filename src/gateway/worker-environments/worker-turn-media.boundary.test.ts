import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createNoisyPngBuffer,
  createSolidPngBuffer,
} from "../../../test/helpers/image-fixtures.js";
import { buildPromptImageFailureNotice } from "../../agents/embedded-agent-runner/run/images.js";
import type { AgentMessage } from "../../agents/runtime/index.js";
import { listDirectoryTreeStrict } from "../../infra/directory-walk.js";
import type { MediaFact } from "../../media/media-facts.js";
import { saveMediaBuffer } from "../../media/store.js";
import { buildPersistedUserTurnMessage } from "../../sessions/user-turn-transcript.message.js";
import { getSessionRepositoryWorkspaceStore } from "../../state/session-repository-workspaces.js";
import type { WorkerSessionWorkspace } from "./session-workspace.js";
import type { WorkerTunnelHandle } from "./tunnel-contract.js";
import {
  cleanupWorkerTurnLauncherTest,
  root,
  sessionTarget,
  setupWorkerTurnLauncherTest,
  turn,
} from "./worker-turn-launcher.test-support.js";
import { prepareWorkerTurnMedia } from "./worker-turn-media.js";

beforeEach(setupWorkerTurnLauncherTest);
afterEach(cleanupWorkerTurnLauncherTest);

async function mediaFixture(kind: WorkerSessionWorkspace["kind"], workspaceOnly = true) {
  const gatewayWorkspace = path.join(root, "gateway-agent-workspace");
  const localWorkspace = path.join(root, "session-workspace");
  await Promise.all([fs.mkdir(gatewayWorkspace), fs.mkdir(localWorkspace)]);
  const workspace: WorkerSessionWorkspace =
    kind === "local"
      ? { kind, path: localWorkspace }
      : kind === "device-folder"
        ? { kind, deviceId: "device-1", path: "/srv/project" }
        : {
            kind,
            repository: await getSessionRepositoryWorkspaceStore().create({
              agentId: sessionTarget.agentId,
              sessionKey: sessionTarget.sessionKey,
              url: "https://github.com/example/repository.git",
              assertCurrent: () => {},
            }),
          };
  const staged: Buffer[] = [];
  const stageAttachments = vi.fn<NonNullable<WorkerTunnelHandle["stageAttachments"]>>(
    async (request) => {
      expect(request.isAuthorized()).toBe(true);
      for (const { relativePath: name } of await listDirectoryTreeStrict(request.localPath)) {
        const source = path.join(request.localPath, name);
        if (path.basename(name) !== ".gitignore" && (await fs.stat(source)).isFile()) {
          staged.push(await fs.readFile(source));
        }
      }
    },
  );
  const input = turn("media-policy");
  const prepare = (
    media: MediaFact[],
    history: AgentMessage[] = [],
    modelHasVision = true,
    prompt = input.prompt,
  ) =>
    prepareWorkerTurnMedia({
      turn: {
        ...input,
        prompt,
        media,
        modelHasVision,
        config:
          kind === "device-folder" && workspaceOnly
            ? input.config
            : {
                tools: { fs: { workspaceOnly } },
                agents: { defaults: { workspace: gatewayWorkspace } },
              },
      },
      workspace,
      remoteWorkspaceDir: kind === "device-folder" ? "/srv/project" : gatewayWorkspace,
      history,
      tunnel: {
        environmentId: "media-policy-environment",
        ownerEpoch: 1,
        stageAttachments,
        syncWorkspace: vi.fn(),
        reconcileWorkspace: vi.fn(),
        quiesceWorkspace: vi.fn(),
        runWorkspaceCommand: vi.fn(),
        stop: vi.fn(),
      },
      signal: new AbortController().signal,
      isAuthorized: () => true,
    });
  return { gatewayWorkspace, localWorkspace, stageAttachments, staged, prepare };
}

it("keeps current and replayed native recordings out of worker transfers and attachment notes", async () => {
  const f = await mediaFixture("local");
  const saved = await saveMediaBuffer(Buffer.from("recording"), "audio/wav", "inbound");
  const clip: MediaFact = {
    path: saved.path,
    url: `media://inbound/${saved.id}`,
    contentType: "audio/wav",
    nativeAudio: true,
  };
  await expect(f.prepare([clip])).rejects.toThrow(/recording.*Gateway/i);
  await expect(f.prepare([clip], [], false, "")).rejects.toThrow(/recording.*Gateway/i);
  expect(f.stageAttachments).not.toHaveBeenCalled();
  const history = buildPersistedUserTurnMessage({ text: "Listen", media: [clip] });
  const data = Buffer.from("ordinary document");
  const document = await saveMediaBuffer(data, "text/plain", "inbound");
  const next = await f.prepare([{ path: document.path, contentType: "text/plain" }], [history]);
  expect(f.staged).toEqual([data]);
  expect(next.prompt).toContain("[media attached:");
  expect(next.history[0]).toHaveProperty(["content", 0, "text"], "Listen");
});

it.each(
  (["local", "repository"] as const).flatMap((kind) =>
    [true, false].flatMap((workspaceOnly) => [
      { kind, workspaceOnly, contentType: "image/png", name: "image.png" },
      { kind, workspaceOnly, contentType: "text/plain", name: "document.txt" },
    ]),
  ),
)(
  "$kind applies workspaceOnly=$workspaceOnly to Gateway $contentType sources",
  async ({ kind, workspaceOnly, contentType, name }) => {
    const f = await mediaFixture(kind, workspaceOnly);
    const data =
      contentType === "image/png"
        ? createSolidPngBuffer(2, 2, { r: 255, g: 0, b: 0 })
        : Buffer.from("Gateway agent file outside this session workspace");
    const source = path.join(f.gatewayWorkspace, name);
    await fs.writeFile(source, data);
    const preparation = f.prepare([{ path: source, contentType }]);
    if (workspaceOnly) {
      await expect(preparation).rejects.toThrow(
        contentType === "image/png" ? "could not load 1 image" : "not under an allowed directory",
      );
      expect(f.stageAttachments).not.toHaveBeenCalled();
    } else {
      await preparation;
      expect(f.staged).toEqual([data]);
    }
  },
);

it.each(["local", "repository"] as const)(
  "%s keeps managed originals readable under workspace-only policy",
  async (kind) => {
    const f = await mediaFixture(kind);
    const image = createSolidPngBuffer(2, 2, { r: 0, g: 255, b: 0 });
    const document = Buffer.from("Managed incoming document");
    const savedImage = await saveMediaBuffer(image, "image/png", "inbound");
    const savedDocument = await saveMediaBuffer(document, "text/plain", "inbound");
    const media: MediaFact[] = [
      { url: `media://inbound/${savedImage.id}`, contentType: "image/png" },
      { path: savedDocument.path, contentType: "text/plain" },
    ];
    const expected = [image, document];
    if (kind === "local") {
      const local = Buffer.from("Owned local session file");
      const source = path.join(f.localWorkspace, "owned.txt");
      await fs.writeFile(source, local);
      media.push({ path: source, contentType: "text/plain" });
      expected.push(local);
    }
    const prepared = await f.prepare(media);
    expect(prepared.images).toHaveLength(1);
    expect(f.stageAttachments).toHaveBeenCalledOnce();
    expect(f.staged).toHaveLength(expected.length);
    expect(f.staged).toEqual(expect.arrayContaining(expected));
  },
);

it("sends device-folder images inline and refuses attachments that would need a staged file", async () => {
  const image = createSolidPngBuffer(2, 2, { r: 0, g: 0, b: 255 });
  const savedImage = await saveMediaBuffer(image, "image/png", "inbound");
  const imageFact: MediaFact = {
    url: `media://inbound/${savedImage.id}`,
    contentType: "image/png",
  };
  const saved = await saveMediaBuffer(Buffer.from("Refused note"), "text/plain", "inbound");
  const fact: MediaFact = { path: saved.path, contentType: "text/plain" };
  const { prepare, stageAttachments } = await mediaFixture("device-folder");

  const prepared = await prepare([imageFact]);
  expect(prepared.images).toHaveLength(1);
  expect(prepared.prompt).toEqual([
    { type: "text", text: "Inspect this workspace" },
    expect.objectContaining({ type: "image" }),
  ]);

  await expect(prepare([fact])).rejects.toThrow("accept only images");
  await expect(prepare([imageFact, fact])).rejects.toThrow("accept only images");
  await expect(prepare([imageFact], [], false)).rejects.toThrow("accept only images");
  const userTurn = (text: string, timestamp: number, media: MediaFact) =>
    ({
      role: "user",
      content: [{ type: "text", text }],
      timestamp,
      __openclaw: { media: [media] },
    }) as AgentMessage;
  const history = [userTurn("Read the note", 1, fact), userTurn("Look at this", 2, imageFact)];
  const followUp = await prepare([], history);
  expect(followUp.history[1]).toHaveProperty("content", [
    { type: "text", text: "Look at this" },
    expect.objectContaining({ type: "image" }),
  ]);
  expect(stageAttachments).not.toHaveBeenCalled();
});

it("leaves image paths in a device-folder prompt to the device", async () => {
  const f = await mediaFixture("device-folder", false);
  const source = path.join(f.gatewayWorkspace, "gateway-only.png");
  await fs.writeFile(source, createSolidPngBuffer(2, 2, { r: 255, g: 255, b: 0 }));
  const prompt = `Describe ${source}`;

  const prepared = await f.prepare([], [], true, prompt);

  expect(prepared.images).toEqual([]);
  expect(prepared.prompt).toBe(prompt);
  expect(f.stageAttachments).not.toHaveBeenCalled();
});

async function decodeFixture() {
  const png = createNoisyPngBuffer(64, 64);
  const fact = async (data: Buffer): Promise<MediaFact> => ({
    url: `media://inbound/${(await saveMediaBuffer(data, "image/png", "inbound")).id}`,
    contentType: "image/png",
  });
  return {
    good: () => fact(png),
    corrupt: () => fact(png.subarray(0, Math.floor(png.length / 2))),
    goodData: png.toString("base64"),
  };
}

const imageData = (parts: unknown) =>
  (Array.isArray(parts) ? parts : []).flatMap((part) =>
    part && typeof part === "object" && "type" in part && part.type === "image" && "data" in part
      ? [part.data]
      : [],
  );
const notices = (parts: unknown) =>
  (Array.isArray(parts) ? parts : []).filter(
    (part) =>
      part &&
      typeof part === "object" &&
      "text" in part &&
      typeof part.text === "string" &&
      part.text.startsWith("System note:"),
  );

it.each([
  { layout: ["good", "corrupt"], indexes: [0] },
  { layout: ["corrupt", "good"], indexes: [1] },
  { layout: ["good", "corrupt", "good"], indexes: [0, 2] },
  { layout: ["corrupt", "corrupt"], indexes: [] },
] as const)(
  "device folder keeps decodable images in order and reports undecodable ones ($layout)",
  async ({ layout, indexes }) => {
    const images = await decodeFixture();
    const media = await Promise.all(layout.map((kind) => images[kind]()));
    const { prepare, stageAttachments } = await mediaFixture("device-folder");

    const prepared = await prepare(media);

    const failed = layout.filter((kind) => kind === "corrupt").length;
    expect(prepared.imageFactIndexes).toEqual(indexes);
    expect(imageData(prepared.prompt)).toEqual(indexes.map(() => images.goodData));
    expect(notices(prepared.prompt)).toEqual([
      { type: "text", text: buildPromptImageFailureNotice(failed) },
    ]);
    expect(stageAttachments).not.toHaveBeenCalled();
  },
);

it("still fails a turn whose image source is unavailable alongside an undecodable one", async () => {
  const images = await decodeFixture();
  const { prepare } = await mediaFixture("device-folder");
  const missing: MediaFact = { url: "media://inbound/missing", contentType: "image/png" };

  await expect(prepare([await images.corrupt(), missing])).rejects.toThrow(
    "could not load 2 image",
  );
  await expect(prepare([await images.good(), missing])).rejects.toThrow("could not load 1 image");
});

it("replays the decodable image without repeating the failure notice", async () => {
  const images = await decodeFixture();
  const { prepare } = await mediaFixture("device-folder");
  const failedTurn = {
    role: "user",
    content: [{ type: "text", text: "Read both images" }],
    timestamp: 1,
    __openclaw: { media: [await images.good(), await images.corrupt()] },
  } as AgentMessage;
  const notice = { type: "text", text: buildPromptImageFailureNotice(1) };
  const recordedWithNotice = {
    ...failedTurn,
    timestamp: 2,
    content: [{ type: "text", text: "Read both images" }, notice],
  } as AgentMessage;

  const followUp = await prepare([], [failedTurn, recordedWithNotice]);

  const [plain, noted] = followUp.history.map((message) =>
    message.role === "user" ? message.content : undefined,
  );
  expect(imageData(plain)).toEqual([images.goodData]);
  expect(notices(plain)).toEqual([]);
  expect(imageData(noted)).toEqual([images.goodData]);
  expect(notices(noted)).toEqual([notice]);
  expect(failedTurn).toHaveProperty("content", [{ type: "text", text: "Read both images" }]);
});

it.each(["local", "repository"] as const)(
  "%s managed worker answers decodable images and reports undecodable ones",
  async (kind) => {
    const images = await decodeFixture();
    const f = await mediaFixture(kind);

    const prepared = await f.prepare([await images.good(), await images.corrupt()]);

    expect(prepared.imageFactIndexes).toEqual([0]);
    expect(imageData(prepared.prompt)).toEqual([images.goodData]);
    expect(notices(prepared.prompt)).toEqual([
      { type: "text", text: buildPromptImageFailureNotice(1) },
    ]);
  },
);
