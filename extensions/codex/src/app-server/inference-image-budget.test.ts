import { describe, expect, it } from "vitest";
import {
  CODEX_INFERENCE_IMAGE_BUDGET,
  fitCodexInferenceImageBudget,
  type CodexInferenceImageBudget,
} from "./inference-image-budget.js";
import type { JsonObject } from "./protocol.js";

// Small synthetic budget: 8,000-byte watermark gap, keep the 2 most recent images.
const budget: CodexInferenceImageBudget = {
  highWatermarkBytes: 20_000,
  lowWatermarkBytes: 12_000,
  keepRecentImages: 2,
};

const image = (label: string, size = 4_000) => ({
  type: "input_image",
  image_url: `data:image/png;base64,${label}${"A".repeat(size - label.length)}`,
  detail: "original",
});
const user = (text: string, ...images: JsonObject[]) => ({
  type: "message",
  role: "user",
  content: [{ type: "input_text", text }, ...images],
});
const viewImage = (callId: string, path: string, label: string) => [
  {
    type: "function_call",
    name: "view_image",
    call_id: callId,
    arguments: JSON.stringify({ path }),
  },
  { type: "function_call_output", call_id: callId, output: [image(label)] },
];

function request(input: unknown[], extra: JsonObject = {}): JsonObject {
  return { model: "synthetic", input: input as JsonObject[], ...extra };
}
const size = (body: JsonObject) => Buffer.byteLength(JSON.stringify(body));
const inlineImages = (body: JsonObject) =>
  [...JSON.stringify(body).matchAll(/data:image\/png;base64,(img\d+)/gu)].map((match) => match[1]);
const stubs = (body: JsonObject) =>
  [...JSON.stringify(body).matchAll(/\[image omitted to fit request size: [^\]]*\]/gu)].map(
    (match) => match[0],
  );

function history(count: number, current: unknown[] = [user("current turn")]) {
  const items: unknown[] = [user("start")];
  for (let index = 0; index < count; index++) {
    items.push(...viewImage(`call-${index}`, `/work/render-${index}.png`, `img${index}`));
  }
  return request([...items, ...current]);
}

describe("Codex inference image budget", () => {
  it("uses 28 MiB / 20 MiB watermarks and keeps four recent images by default", () => {
    expect(CODEX_INFERENCE_IMAGE_BUDGET).toEqual({
      highWatermarkBytes: 28 * 1024 * 1024,
      lowWatermarkBytes: 20 * 1024 * 1024,
      keepRecentImages: 4,
    });
  });

  it("keeps the stub on one line when a tool path contains control or bracket characters", () => {
    const body = request([
      user("start"),
      ...viewImage("call-x", "/work/odd\n[name];.png", "img1"),
      ...viewImage("call-a", "/work/a.png", "img2"),
      ...viewImage("call-b", "/work/b.png", "img3"),
      user("current turn"),
    ]);
    const fitted = fitCodexInferenceImageBudget(body, 30_000, budget);
    expect(stubs(fitted!.body)).toEqual([
      `[image omitted to fit request size: ${image("img1").image_url.length} bytes; view_image path /work/odd name .png; view it again if needed]`,
    ]);
  });

  it("leaves a request at or under the high watermark untouched", () => {
    const body = history(3);
    expect(size(body)).toBeLessThanOrEqual(budget.highWatermarkBytes);
    expect(fitCodexInferenceImageBudget(body, size(body), budget)).toBeUndefined();
  });

  it("retires the oldest history images first and keeps the most recent ones", () => {
    const body = history(8);
    const before = JSON.stringify(body);
    const fitted = fitCodexInferenceImageBudget(body, size(body), budget);
    expect(fitted).toBeDefined();
    // The caller's (saved) request is never mutated.
    expect(JSON.stringify(body)).toBe(before);
    expect(size(fitted!.body)).toBeLessThanOrEqual(budget.highWatermarkBytes);
    const kept = inlineImages(fitted!.body);
    expect(kept).toEqual(
      ["img0", "img1", "img2", "img3", "img4", "img5", "img6", "img7"].slice(8 - kept.length),
    );
    expect(kept).toEqual(expect.arrayContaining(["img6", "img7"]));
    expect(stubs(fitted!.body)[0]).toBe(
      `[image omitted to fit request size: ${image("img0").image_url.length} bytes; view_image path /work/render-0.png; view it again if needed]`,
    );
    // Tool call/result pairs stay intact; only the image content is replaced.
    const output = (fitted!.body.input as JsonObject[]).find(
      (item) => item.type === "function_call_output" && item.call_id === "call-0",
    );
    expect(output?.output).toEqual([{ type: "input_text", text: stubs(fitted!.body)[0] }]);
    expect(fitted!.retiredImages).toBe(8 - kept.length);
  });

  it("never retires images in the current turn, even when that leaves the request over budget", () => {
    const current = [
      user("current turn", image("img100")),
      ...viewImage("call-now", "/work/now.png", "img101"),
    ];
    const body = history(3, current);
    const fitted = fitCodexInferenceImageBudget(body, size(body), {
      ...budget,
      keepRecentImages: 0,
    });
    expect(fitted).toBeDefined();
    expect(inlineImages(fitted!.body)).toEqual(["img100", "img101"]);
    expect(stubs(fitted!.body)).toHaveLength(3);
  });

  it("returns undefined when only current-turn and recent images exist", () => {
    const body = request([
      user("start"),
      ...viewImage("call-a", "/work/a.png", "img1"),
      ...viewImage("call-b", "/work/b.png", "img2"),
      user("current turn", image("img3", 16_000)),
    ]);
    expect(size(body)).toBeGreaterThan(budget.highWatermarkBytes);
    expect(fitCodexInferenceImageBudget(body, size(body), budget)).toBeUndefined();
  });

  it("describes images from earlier user messages and unknown tools", () => {
    const body = request([
      user("start", image("img1")),
      { type: "custom_tool_call", name: "render", call_id: "c1", input: "free-form" },
      { type: "custom_tool_call_output", call_id: "c1", output: [image("img2")] },
      { type: "function_call_output", call_id: "missing", output: [image("img3")] },
      ...viewImage("call-a", "/work/a.png", "img4"),
      ...viewImage("call-b", "/work/b.png", "img5"),
      user("current turn"),
    ]);
    const fitted = fitCodexInferenceImageBudget(body, 30_000, budget);
    const bytes = image("img1").image_url.length;
    expect(stubs(fitted!.body)).toEqual([
      `[image omitted to fit request size: ${bytes} bytes; from an earlier user message; view it again if needed]`,
      `[image omitted to fit request size: ${bytes} bytes; output of render; view it again if needed]`,
      `[image omitted to fit request size: ${bytes} bytes; view it again if needed]`,
    ]);
  });

  it("replaces older native image generation results with an assistant note", () => {
    const generated = (id: string, label: string) => ({
      type: "image_generation_call",
      id,
      status: "completed",
      result: label + "A".repeat(4_000 - label.length),
    });
    const body = request([
      user("start"),
      generated("ig_1", "img1"),
      generated("ig_2", "img2"),
      generated("ig_3", "img3"),
      generated("ig_4", "img4"),
      user("current turn"),
      generated("ig_5", "img5"),
    ]);
    const fitted = fitCodexInferenceImageBudget(body, 30_000, budget);
    const input = fitted!.body.input as JsonObject[];
    expect(input[1]).toEqual({
      type: "message",
      role: "assistant",
      content: [
        {
          type: "output_text",
          text: "[image omitted to fit request size: 4000 bytes; generated by image_generation; view it again if needed]",
        },
      ],
    });
    // The two most recent earlier results and the current turn's result are kept.
    expect(input.slice(3).map((item) => item.id)).toEqual(["ig_3", "ig_4", undefined, "ig_5"]);
    expect((input[3] as JsonObject).result).toBe((body.input as JsonObject[])[3]!.result);
  });

  it("leaves incremental WebSocket deltas and requests without a user turn unchanged", () => {
    const body = history(8);
    expect(
      fitCodexInferenceImageBudget({ ...body, previous_response_id: "resp_1" }, 30_000, budget),
    ).toBeUndefined();
    const noUser = request((body.input as JsonObject[]).slice(1, -1));
    expect(fitCodexInferenceImageBudget(noUser, 30_000, budget)).toBeUndefined();
  });

  it("keeps the retired prefix byte-stable until the request crosses another step", () => {
    // Each history image adds ~4.2 KB, so one more image per turn grows the request.
    const prefixes: string[] = [];
    const sizes: number[] = [];
    for (let count = 3; count <= 10; count++) {
      const body = history(count);
      const fitted = fitCodexInferenceImageBudget(body, size(body), budget);
      const outgoing = JSON.stringify(fitted?.body ?? body);
      sizes.push(size(body));
      prefixes.push(outgoing);
    }
    const step = budget.highWatermarkBytes - budget.lowWatermarkBytes;
    const crossing = (bytes: number) =>
      bytes <= budget.highWatermarkBytes
        ? 0
        : Math.ceil((bytes - budget.highWatermarkBytes) / step);
    let compared = 0;
    for (let index = 1; index < prefixes.length; index++) {
      if (crossing(sizes[index]!) > 0 && crossing(sizes[index]!) === crossing(sizes[index - 1]!)) {
        compared++;
        // Same step: the earlier outgoing request is an exact prefix up to its tail.
        const earlier = prefixes[index - 1]!;
        const common = earlier.slice(0, earlier.lastIndexOf('{"type":"message","role":"user"'));
        expect(prefixes[index]!.startsWith(common)).toBe(true);
      }
    }
    expect(compared).toBeGreaterThan(0);
    expect(new Set(sizes.map(crossing)).size).toBeGreaterThan(2);
  });
});
