import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import type { AgentMessage } from "../../agents/runtime/index.js";
import { listDirectoryTreeStrict } from "../../infra/directory-walk.js";
import type { MediaFact } from "../../media/media-facts.js";
import { saveMediaBuffer } from "../../media/store.js";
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
  const prepare = (media: MediaFact[], history: AgentMessage[] = [], modelHasVision = true) =>
    prepareWorkerTurnMedia({
      turn: {
        ...input,
        media,
        modelHasVision,
        config:
          kind === "device-folder"
            ? input.config
            : {
                tools: { fs: { workspaceOnly } },
                agents: { defaults: { workspace: gatewayWorkspace } },
              },
      },
      workspace,
      // Remote cwd metadata must not grant access to the Gateway directory.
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
