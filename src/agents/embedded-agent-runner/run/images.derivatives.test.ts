import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createNoisyPngBuffer } from "../../../../test/helpers/image-fixtures.js";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import type { ImageContent } from "../../../llm/types.js";
import { deleteMediaBuffer } from "../../../media/store.js";
import { captureEnv, setTestEnvValue } from "../../../test-utils/env.js";
import type { AgentMessage } from "../../runtime/index.js";
import { convertToLlm } from "../../sessions/messages.js";
import { hydratePromptMediaMessages, materializeProviderContext } from "./images.js";
import { promptImageSessionKey } from "./prompt-image-decisions.js";

const imageWork = vi.hoisted(() => ({ resizes: 0, decodeChecks: 0 }));
vi.mock("../../../media/image-ops.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../media/image-ops.js")>();
  return {
    ...actual,
    resizeToJpeg: (params: Parameters<typeof actual.resizeToJpeg>[0]) => {
      // A 1 px encode is the sanitizer's full-decode check; anything else is a resize.
      if (params.maxSide === 1) {
        imageWork.decodeChecks++;
      } else {
        imageWork.resizes++;
      }
      return actual.resizeToJpeg(params);
    },
  };
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let envSnapshot: ReturnType<typeof captureEnv>;
let stateDir: string;
beforeEach(() => {
  envSnapshot = captureEnv(["OPENCLAW_STATE_DIR"]);
  stateDir = tempDirs.make("openclaw-image-derivatives-");
  setTestEnvValue("OPENCLAW_STATE_DIR", stateDir);
  imageWork.resizes = 0;
  imageWork.decodeChecks = 0;
});
afterEach(() => envSnapshot.restore());

/** Wider than the 1200 px limit, so every original needs a resize. Distinct bytes per width. */
const oversizedPng = (index: number) => createNoisyPngBuffer(1250 + index, 8);
const images = (messages: readonly { content: unknown }[]) =>
  messages.flatMap((message) =>
    Array.isArray(message.content)
      ? (message.content as ImageContent[]).filter((block) => block.type === "image")
      : [],
  );

/** One model request as the embedded runner builds it: context hydration, then the provider handoff. */
async function modelRequest(messages: AgentMessage[]) {
  const imageSessionKey = promptImageSessionKey({ sessionId: "s", workspaceDir: stateDir });
  const hydrated = await hydratePromptMediaMessages(messages, {
    workspaceDir: stateDir,
    model: { input: ["text", "image"] },
    imageSessionKey,
  });
  const provider = await materializeProviderContext({
    context: { messages: convertToLlm(hydrated) },
    workspaceDir: stateDir,
    imageSessionKey,
  });
  return images(provider.messages);
}

it("resizes each managed history image once and sends its stored copy on every later request", async () => {
  const inboundDir = path.join(stateDir, "media", "inbound");
  await fs.mkdir(inboundDir, { recursive: true });
  const history: AgentMessage[] = [];
  for (let index = 0; index < 120; index++) {
    await fs.writeFile(path.join(inboundDir, `shot-${index}.png`), oversizedPng(index));
    history.push({
      role: "user",
      content: [{ type: "text", text: `screenshot ${index}` }],
      timestamp: 1_000 + index,
      __openclaw: {
        media: [{ url: `media://inbound/shot-${index}.png`, contentType: "image/png" }],
      },
    } as unknown as AgentMessage);
  }

  // An attachment first resized late in its retention window.
  const aged = new Date(Date.now() - 23 * 60 * 60_000);
  await fs.utimes(path.join(inboundDir, "shot-1.png"), aged, aged);

  const sent: ImageContent[][] = [];
  for (let request = 0; request < 5; request++) {
    sent.push(
      await modelRequest([
        ...history,
        { role: "user", content: `request ${request}`, timestamp: 9_000 + request },
      ]),
    );
  }

  expect(imageWork).toEqual({ resizes: 120, decodeChecks: 0 });
  expect(sent[0]).toHaveLength(120);
  expect(sent[0]!.every((image) => image.mimeType === "image/jpeg")).toBe(true);
  // The provider prompt cache needs the same bytes for an image on every request.
  for (const later of sent.slice(1)) {
    expect(later).toEqual(sent[0]);
  }

  // The media TTL prune expires by mtime: the copy must not outlive its original.
  const derivatives = path.join(stateDir, "media", "image-derivatives", "inbound");
  const [original, copy] = await Promise.all([
    fs.stat(path.join(inboundDir, "shot-1.png")),
    fs.stat(path.join(derivatives, "shot-1.png", "1200x5242880.jpg")),
  ]);
  expect(copy.mtimeMs).toBeLessThanOrEqual(original.mtimeMs);
  expect(copy.mtimeMs).toBeGreaterThan(original.mtimeMs - 1_000);

  await deleteMediaBuffer("shot-0.png");
  await expect(fs.readdir(path.join(derivatives, "shot-0.png"))).resolves.toEqual([]);
});

it("still sanitizes an inline image that has no stored copy", async () => {
  const inline = {
    type: "image" as const,
    // Bytes no other test resizes, so the in-memory verified-image cache cannot answer for it.
    data: oversizedPng(500).toString("base64"),
    mimeType: "image/png",
  };
  const message = {
    role: "user",
    content: [{ type: "text", text: "pasted" }, inline],
    timestamp: 1,
    __openclaw: { media: [{ kind: "image" }] },
  } as unknown as AgentMessage;

  // The provider handoff alone, as for a block that never passed context hydration.
  const provider = await materializeProviderContext({
    context: { messages: convertToLlm([message]) },
    workspaceDir: stateDir,
  });

  expect(imageWork.resizes).toBe(1);
  expect(images(provider.messages)).toEqual([expect.objectContaining({ mimeType: "image/jpeg" })]);
});
