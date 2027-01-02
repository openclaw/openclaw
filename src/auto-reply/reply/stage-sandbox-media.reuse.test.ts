import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it as baseTest, vi } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { detectAndLoadPromptImages } from "../../agents/embedded-agent-runner/run/images.js";
import * as workerAuthority from "../../infra/worker-mutation-authority.js";
import type { MediaFact } from "../../media/media-facts.js";
import { getMediaDir } from "../../media/store.js";
import { withGroupThreadTurn } from "../group-thread-context.js";
import {
  createSandboxMediaContexts,
  withSandboxMediaTempHome,
} from "../stage-sandbox-media.test-harness.js";
import type { RuntimeMsgContext as MsgContext } from "../templating.js";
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
  const stage = async (
    media: MediaFact[],
    message: Partial<MsgContext> = {},
    abortSignal?: AbortSignal,
  ) => {
    const { ctx, sessionCtx } = createSandboxMediaContexts("");
    Object.assign(ctx, { MessageSid: "100", ...message, media });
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
  const deliver = async (message?: Partial<MsgContext>, name?: string, bytes = CLIP) =>
    (await stage([await receive(bytes, name)], message)).paths[0]!;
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
      paths.add(await workspace.deliver({}, name));
    }
    expect([...paths].map((file) => path.basename(file))).toEqual([
      name ? "input-clip.mp4" : "input-attachment.mp4",
    ]);
    expect(await workspace.copies()).toHaveLength(1);
    expect(await read([...paths][0]!)).toBe(CLIP);
  },
);

it.for<Partial<MsgContext>>([
  { MessageSid: "101" },
  { MessageSidFull: "full-100" },
  { To: "+3000" },
  { AccountId: "second" },
  { MessageThreadId: 7 },
  { SenderId: "other-group-member" },
])("keeps an edit out of another message with the same bytes: %j", async (other, { workspace }) => {
  const first = await workspace.deliver();
  const second = await workspace.deliver(other);
  expect(second).not.toBe(first);
  await fs.writeFile(second, "edited in the second turn");
  expect(await read(first)).toBe(CLIP);
  expect(await workspace.deliver()).toBe(first);
});

it("reuses an upload only within its group thread round", async ({ workspace }) => {
  const media = [await workspace.receive(CLIP)];
  const stageRound = (round: number) => {
    const messageId = round === 1 ? "100" : `group-thread:100:main:${round}`;
    const message = { MessageSid: messageId, MessageSidFull: "100" };
    return withGroupThreadTurn(
      { turn: { agentId: "main", name: "Main", round, messageId }, recordReply: vi.fn() },
      async () => (await workspace.stage(media, message)).paths[0]!,
    );
  };
  const first = await stageRound(1);
  const second = await stageRound(2);
  expect(second).not.toBe(first);
  expect(await stageRound(2)).toBe(second);
  await fs.writeFile(second, "edited in round two");
  expect(await read(first)).toBe(CLIP);
  expect(await stageRound(1)).toBe(first);
});

it("copies every delivery of a message without an id", async ({ workspace }) => {
  const message = { MessageSid: "" };
  const paths = new Set<string>();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    paths.add(await workspace.deliver(message));
  }
  expect(paths.size).toBe(3);
  expect(await workspace.copies()).toHaveLength(3);
});

it("replaces the copy when a redelivered message carries other bytes", async ({ workspace }) => {
  const first = await workspace.deliver();
  const changed = await workspace.deliver({}, "clip", "other bytes");
  expect(changed).not.toBe(first);
  expect(await read(first)).toBe(CLIP);
  expect(await read(changed)).toBe("other bytes");
  expect(await workspace.deliver({}, "clip", "other bytes")).toBe(changed);
  expect(await workspace.copies()).toHaveLength(2);
});

it("keeps both copies when one message repeats an upload", async ({ workspace }) => {
  const photo = createSolidPngBuffer(1, 1, { r: 0, g: 0, b: 255 });
  const redeliver = async () => {
    const file = path.join(getMediaDir(), "inbound", `photo---${randomUUID()}.png`);
    await fs.writeFile(file, photo);
    const fact: MediaFact = { path: file, contentType: "image/png", kind: "image" };
    return await workspace.stage([fact, fact]);
  };
  const { paths, media } = await redeliver();
  expect(new Set(paths).size).toBe(2);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    expect((await redeliver()).paths).toEqual(paths);
  }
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

it.for(["edited", "truncated", "deleted", "linked", "unmarked", "unowned"] as const)(
  "settles on one replacement for a copy that is no longer the upload: %s",
  async (change, { workspace, skip }) => {
    const media = [await workspace.receive(CLIP)];
    const [original] = (await workspace.stage(media)).paths;
    const marker = path.join(path.dirname(original!), ".gitignore");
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
    } else if (change === "unmarked") {
      await fs.rm(marker);
    } else {
      await fs.writeFile(marker, "notes\n");
    }

    const [replacement] = (await workspace.stage(media)).paths;
    const settled = (await workspace.copies()).length;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect((await workspace.stage(media)).paths).toEqual([replacement]);
      expect(await workspace.deliver()).toBe(replacement);
    }

    expect(await workspace.copies()).toHaveLength(settled);
    expect(await read(replacement!)).toBe(CLIP);
    expect((await fs.lstat(replacement!)).isFile()).toBe(true);
    if (change === "deleted") {
      expect(replacement).toBe(original);
    } else {
      expect(replacement).not.toBe(original);
    }
    if (change === "edited") {
      expect(await read(original!)).toBe(edited);
    }
  },
);

it("finds the intact copy after an earlier edited one is deleted", async ({ workspace }) => {
  const original = await workspace.deliver();
  await fs.writeFile(original, "edited");
  const replacement = await workspace.deliver();
  await fs.rm(original);
  expect(await workspace.deliver()).toBe(replacement);
  await fs.rm(path.dirname(original), { recursive: true });
  expect(await workspace.deliver()).toBe(replacement);
  expect(await workspace.copies()).toEqual([replacement]);
});

it("never hands out another file the agent keeps beside the copy", async ({ workspace }) => {
  const original = await workspace.deliver();
  const backup = path.join(path.dirname(original), "backup.mp4");
  await fs.rename(original, backup);
  const redelivered = await workspace.deliver();
  expect(redelivered).toBe(original);
  await fs.writeFile(redelivered, "edited");
  expect(await read(backup)).toBe(CLIP);
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0).for([0o500, 0o300, 0o100, 0])(
  "keeps delivering when the staged directory loses access: %o",
  async (mode, { workspace }) => {
    const original = await workspace.deliver();
    const directory = path.dirname(original);
    await fs.rm(original);
    await fs.chmod(directory, mode);
    try {
      const replacement = await workspace.deliver();
      expect(replacement).not.toBe(original);
      expect(await read(replacement)).toBe(CLIP);
      expect(await workspace.deliver()).toBe(replacement);
    } finally {
      await fs.chmod(directory, 0o700);
    }
    expect(await workspace.copies()).toHaveLength(1);
  },
);

it.skipIf(process.platform === "win32" || process.getuid?.() === 0).for([
  { file: 0o400, directory: 0o500 },
  { file: 0o400, directory: 0o700 },
  { file: 0o600, directory: 0o500 },
])(
  "gives a redelivery an editable copy when the first one is read-only: %j",
  async (mode, { workspace }) => {
    const original = await workspace.deliver();
    const directory = path.dirname(original);
    await fs.chmod(original, mode.file);
    await fs.chmod(directory, mode.directory);
    try {
      const replacement = await workspace.deliver();
      expect(replacement).not.toBe(original);
      await fs.appendFile(replacement, "");
      expect(await workspace.deliver()).toBe(replacement);
      expect(await read(original)).toBe(CLIP);
    } finally {
      await fs.chmod(directory, 0o700);
    }
    expect(await workspace.copies()).toHaveLength(2);
  },
);

it("never overwrites edited copies once every reusable directory holds one", async ({
  workspace,
}) => {
  const media = [await workspace.receive(CLIP)];
  const edited: string[] = [];
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const [staged] = (await workspace.stage(media)).paths;
    expect(await read(staged!)).toBe(CLIP);
    await fs.writeFile(staged!, `edit ${attempt}`);
    edited.push(staged!);
  }
  expect(new Set(edited).size).toBe(6);
  for (const [attempt, file] of edited.entries()) {
    expect(await read(file)).toBe(`edit ${attempt}`);
  }
});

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
    const pending = workspace.stage(media, {}, controller.signal);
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
