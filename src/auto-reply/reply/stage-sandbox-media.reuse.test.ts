import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it as baseTest, vi } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { detectAndLoadPromptImages } from "../../agents/embedded-agent-runner/run/images.js";
import * as workerAuthority from "../../infra/worker-mutation-authority.js";
import type { MediaFact } from "../../media/media-facts.js";
import { getMediaDir } from "../../media/store.js";
import {
  createSandboxMediaContexts,
  withSandboxMediaTempHome,
} from "../stage-sandbox-media.test-harness.js";
import { stageSandboxMedia } from "./stage-sandbox-media.js";

const CLIP = "same video bytes on every delivery";

async function createWorkspace(home: string) {
  const workspaceDir = path.join(home, "workspace");
  const stagedRoot = path.join(workspaceDir, "media", "inbound");
  const inbound = path.join(getMediaDir(), "inbound");
  await fs.mkdir(inbound, { recursive: true });
  const receive = async (bytes: string, name = "clip"): Promise<MediaFact> => {
    const source = path.join(inbound, `${name ? `${name}---` : ""}${randomUUID()}.mp4`);
    await fs.writeFile(source, bytes);
    return { path: source, contentType: "video/mp4", kind: "video" };
  };
  const stage = async (media: MediaFact[], abortSignal?: AbortSignal) => {
    const { ctx, sessionCtx } = createSandboxMediaContexts("");
    ctx.media = media;
    const { staged } = await stageSandboxMedia({
      ctx,
      sessionCtx,
      cfg: { agents: { defaults: { workspace: workspaceDir, sandbox: { mode: "off" } } } },
      sessionKey: "agent:main:main",
      workspaceDir,
      requireWorkspaceOnly: true,
      abortSignal,
    });
    return { paths: media.map((_, index) => staged.get(index)!), media: ctx.media };
  };
  const deliver = async (bytes = CLIP, name?: string) =>
    (await stage([await receive(bytes, name)])).paths[0]!;
  const copies = async () => {
    const directories = await fs.readdir(stagedRoot);
    const files = await Promise.all(
      directories.map(async (directory) =>
        (await fs.readdir(path.join(stagedRoot, directory))).map((name) =>
          path.join(stagedRoot, directory, name),
        ),
      ),
    );
    return files.flat().filter((file) => file.endsWith(".mp4"));
  };
  return { workspaceDir, receive, stage, deliver, copies };
}

const it = baseTest.extend<{ workspace: Awaited<ReturnType<typeof createWorkspace>> }>({
  workspace: async ({ task }, use) => {
    await withSandboxMediaTempHome(`staged-reuse-${task.id}-`, async (home) => {
      await use(await createWorkspace(home));
    });
  },
});

const read = (file: string) => fs.readFile(file, "utf8");

it.for(["clip", ""])(
  "keeps one workspace copy when a delivery is retried: %j",
  async (name, { workspace }) => {
    const paths = new Set<string>();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      paths.add(await workspace.deliver(CLIP, name));
    }
    expect(paths.size).toBe(1);
    expect(await workspace.copies()).toHaveLength(1);
    expect(await read([...paths][0]!)).toBe(CLIP);
  },
);

it("keeps the name of each upload when their bytes are equal", async ({ workspace }) => {
  const media = [await workspace.receive(CLIP, "first"), await workspace.receive(CLIP, "second")];
  const [first, second] = (await workspace.stage(media)).paths;
  expect(path.basename(first!)).toMatch(/^input-first---/);
  expect(path.basename(second!)).toMatch(/^input-second---/);
  expect(await workspace.deliver(CLIP, "second")).toBe(second);
  expect(await workspace.deliver("other bytes", "second")).not.toBe(second);
  expect(await workspace.copies()).toHaveLength(3);
});

it("shows the model every image when one message repeats a photo", async ({ workspace }) => {
  const source = path.join(getMediaDir(), "inbound", "photo");
  const photo = createSolidPngBuffer(1, 1, { r: 0, g: 0, b: 255 });
  const uploads = [`${source}---${randomUUID()}.png`, `${source}---${randomUUID()}.png`];
  await Promise.all(uploads.map((file) => fs.writeFile(file, photo)));
  const { paths, media } = await workspace.stage(
    uploads.map((file) => ({ path: file, contentType: "image/png", kind: "image" })),
  );
  expect(new Set(paths).size).toBe(1);
  const prompt = await detectAndLoadPromptImages({
    prompt: "Compare these",
    media,
    workspaceDir: workspace.workspaceDir,
    workspaceOnly: true,
    model: { input: ["text", "image"] },
  });
  expect(prompt.failedMediaCount).toBe(0);
  expect(prompt.images).toHaveLength(2);
});

it.for(["edited", "truncated", "deleted", "linked", "unowned"] as const)(
  "replaces a staged copy that is no longer the upload: %s",
  async (change, { workspace, skip }) => {
    const media = [await workspace.receive(CLIP)];
    const [original] = (await workspace.stage(media)).paths;
    const edited = CLIP.toUpperCase();
    const outside = path.join(workspace.workspaceDir, "outside.txt");
    if (change === "edited") {
      await fs.writeFile(original!, edited);
    } else if (change === "truncated") {
      await fs.truncate(original!, 4);
    } else if (change === "deleted") {
      await fs.rm(original!);
    } else if (change === "linked") {
      await fs.writeFile(outside, CLIP);
      await fs.rm(original!);
      try {
        await fs.symlink(outside, original!, "file");
      } catch (error) {
        skip(`File links are unavailable: ${String(error)}`);
      }
    } else {
      await fs.writeFile(path.join(path.dirname(original!), ".gitignore"), "notes\n");
    }

    const [sameSource] = (await workspace.stage(media)).paths;
    const redelivered = await workspace.deliver();

    expect(await read(sameSource!)).toBe(CLIP);
    expect(await read(redelivered)).toBe(CLIP);
    expect((await fs.lstat(redelivered)).isFile()).toBe(true);
    if (change === "deleted") {
      expect(sameSource).toBe(original);
    } else {
      expect(sameSource).not.toBe(original);
      expect(redelivered).not.toBe(original);
    }
    if (change === "edited") {
      expect(await read(original!)).toBe(edited);
      expect(await workspace.deliver()).toBe(redelivered);
    }
  },
);

it("stages the same upload for concurrent turns", async ({ workspace }) => {
  const media = [await workspace.receive(CLIP)];
  const staged = await Promise.all([
    workspace.stage(media),
    workspace.stage(media),
    workspace.stage([await workspace.receive(CLIP)]),
  ]);
  for (const { paths } of staged) {
    expect(await read(paths[0]!)).toBe(CLIP);
  }
  const settled = (await workspace.copies()).length;
  await workspace.deliver();
  expect(await workspace.copies()).toHaveLength(settled);
});

it("never reuses the remains of a cancelled copy", async ({ workspace }) => {
  const createAuthority = workerAuthority.createWorkerMutationAuthority;
  const stopped = new Error("turn stopped");
  let cancelled = 0;
  for (let cancelAt = 1; ; cancelAt += 1) {
    const controller = new AbortController();
    let requests = 0;
    using _ = vi
      .spyOn(workerAuthority, "createWorkerMutationAuthority")
      .mockImplementation((assertCurrent, signal) => {
        const authority = createAuthority(assertCurrent, signal);
        return {
          ...authority,
          onNotification: () => {
            requests += 1;
            if (requests === cancelAt) {
              controller.abort(stopped);
            }
            return authority.onNotification();
          },
        };
      });
    const media = [await workspace.receive(CLIP)];
    const pending = workspace.stage(media, controller.signal);
    const [result] = await Promise.allSettled([pending]);
    if (requests < cancelAt) {
      expect(await read((await pending).paths[0]!)).toBe(CLIP);
      break;
    }
    expect(result).toEqual({ status: "rejected", reason: stopped });
    cancelled += 1;
  }
  expect(cancelled).toBeGreaterThan(1);
  for (const file of await workspace.copies()) {
    expect(await read(file)).toBe(CLIP);
  }
});
