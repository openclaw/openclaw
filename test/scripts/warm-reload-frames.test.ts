import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import photon from "@silvia-odwyer/photon-node";
import { afterEach, expect, it } from "vitest";
import {
  analyzeReloadFrames,
  type ReloadAnimationSample,
} from "../../scripts/perf/warm-reload-frames.ts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.ts";

const temporary = useAutoCleanupTempDirTracker(afterEach);

async function png(directory: string, name: string, edits: Array<[number, number]> = []) {
  const pixels = new Uint8Array(128 * 80 * 4);
  for (let offset = 3; offset < pixels.length; offset += 4) {
    pixels[offset] = 255;
  }
  for (const [pixel, value] of edits) {
    pixels[pixel * 4] = value;
  }
  const image = new photon.PhotonImage(pixels, 128, 80);
  const file = path.join(directory, name);
  try {
    await writeFile(file, image.get_bytes());
  } finally {
    image.free();
  }
  return file;
}

it("counts visible regional states and revisits while reporting changes hidden by an explicit mask", async () => {
  const directory = temporary.make("reload-pixels-");
  const caret: Array<[number, number]> = [60, 61, 62, 63, 64, 65, 66, 67].map((pixel) => [
    pixel,
    255,
  ]);
  const sidebar: Array<[number, number]> = [0, 1, 128, 129].map((pixel) => [pixel, 200]);
  const frames = [
    { file: await png(directory, "initial.png"), atMs: 0 },
    { file: await png(directory, "caret.png", caret), atMs: 10 },
    { file: await png(directory, "sidebar.png", [...sidebar, ...caret]), atMs: 20 },
    { file: await png(directory, "return.png"), atMs: 30 },
    {
      file: await png(directory, "noise.png", [
        [0, 12],
        [1, 12],
        [128, 12],
        [129, 12],
      ]),
      atMs: 40,
    },
  ];
  const report = await analyzeReloadFrames({
    frames,
    regions: [
      { name: "sidebar", x: 0, y: 0, width: 16, height: 16 },
      { name: "header", x: 50, y: 0, width: 60, height: 10 },
    ],
    masks: [{ name: "caret", x: 60, y: 0, width: 8, height: 1, reason: "Synthetic caret blink" }],
    outputDir: directory,
    minChangedPixels: 3,
    minChangedRatio: 0.01,
  });
  expect(report).toMatchObject({
    width: 128,
    height: 80,
    capturedFrames: 5,
    distinctStates: 2,
    transitionCount: 2,
    lastVisualChangeMs: 30,
    maskedPixels: 8,
    regionBounds: [
      { name: "sidebar", width: 16, height: 16 },
      { name: "header", width: 60, height: 10 },
    ],
    masks: [{ name: "caret", reason: "Synthetic caret blink" }],
    unmasked: { distinctStates: 3, transitionCount: 3, lastVisualChangeMs: 30 },
  });
  expect(report.timeline.map(({ atMs, stateId, regions }) => ({ atMs, stateId, regions }))).toEqual(
    [
      { atMs: 0, stateId: 0, regions: ["sidebar", "header"] },
      { atMs: 20, stateId: 1, regions: ["sidebar"] },
      { atMs: 30, stateId: 0, regions: ["sidebar"] },
    ],
  );
  expect(report.regions).toMatchObject({
    sidebar: { distinctStates: 2, transitionCount: 2 },
    header: { distinctStates: 1, transitionCount: 0 },
  });
  expect(report.timeline[1]).toMatchObject({ changedPixels: 4, comparedPixels: 10232 });
  const sheet = photon.PhotonImage.new_from_byteslice(
    await readFile(path.join(directory, report.contactSheets[0]!)),
  );
  try {
    expect([sheet.get_width(), sheet.get_height()]).toEqual([256, 124]);
    const pixels = sheet.get_raw_pixels();
    expect(pixels[(44 * 256 + 128) * 4]).toBe(200);
  } finally {
    sheet.free();
  }
});

it("groups shimmer while retaining content, identity, geometry and independent regions", async () => {
  const directory = temporary.make("reload-animation-");
  const changes: Array<Array<[number, number]>> = [
    [],
    [
      [0, 200],
      [1, 200],
      [128, 200],
      [129, 200],
      [50, 8],
      [51, 8],
      [178, 8],
      [179, 8],
    ],
    [
      [0, 100],
      [1, 100],
      [128, 100],
      [129, 100],
      [50, 16],
      [51, 16],
      [178, 16],
      [179, 16],
    ],
    [
      [0, 240],
      [1, 240],
      [128, 240],
      [129, 240],
      [50, 24],
      [51, 24],
      [178, 24],
      [179, 24],
    ],
    [
      [0, 20],
      [1, 20],
      [128, 20],
      [129, 20],
      [50, 32],
      [51, 32],
      [178, 32],
      [179, 32],
    ],
  ];
  const frames = await Promise.all(
    changes.map(async (edits, index) => ({
      file: await png(directory, `frame-${index}.png`, edits),
      atMs: index * 10,
    })),
  );
  const samples: ReloadAnimationSample[] = changes.map((_, index) => ({
    atMs: index * 10,
    animations: [
      {
        name: "shimmer",
        key: "same-element",
        kind: "shimmer",
        active: true,
        signature: index < 3 ? "same-content-and-layout" : "identity-changed",
        x: index === 4 ? 1 : 0,
        y: 0,
        width: 16,
        height: 16,
      },
    ],
  }));
  const report = await analyzeReloadFrames({
    frames,
    animationSamples: samples,
    masks: [],
    outputDir: directory,
    regions: [
      { name: "sidebar", x: 0, y: 0, width: 16, height: 16 },
      { name: "transcript", x: 40, y: 0, width: 16, height: 16 },
    ],
    minChangedPixels: 3,
    minChangedRatio: 0,
  });
  expect(report).toMatchObject({
    distinctStates: 5,
    transitionCount: 4,
    unmasked: { distinctStates: 5, transitionCount: 4 },
  });
  expect(report.visibleChangeCensus).toMatchObject({
    distinctStates: 4,
    transitionCount: 3,
    lastVisualChangeMs: 40,
    regions: {
      sidebar: { transitionCount: 2 },
      transcript: { transitionCount: 2 },
    },
  });
  expect(
    report.visibleChangeCensus.timeline.map(({ atMs, regions }) => ({ atMs, regions })),
  ).toEqual([
    { atMs: 0, regions: ["sidebar", "transcript"] },
    { atMs: 20, regions: ["transcript"] },
    { atMs: 30, regions: ["sidebar"] },
    { atMs: 40, regions: ["sidebar", "transcript"] },
  ]);
  expect(report.visibleChangeCensus.suppressedAnimationPairs.map(({ atMs }) => atMs)).toEqual([
    10, 20,
  ]);
  expect(report.visibleChangeCensus.contactSheets[0]).toBe("visible-contact-sheet-01.png");
});

it("counts first paint and moved pixels but not a matching fade or its completion", async () => {
  const directory = temporary.make("reload-fade-");
  const block = (x: number, red: number): [number, number][] =>
    [0, 1, 128, 129].map((pixel) => [pixel + x, red]);
  const pixels = [[], block(0, 180), block(0, 240), block(2, 180), block(2, 240)];
  const frames = await Promise.all(
    pixels.map(async (edits, i) => ({
      file: await png(directory, `fade-${i}.png`, edits),
      atMs: i * 10,
    })),
  );
  const fade = {
    name: "fade",
    key: "target",
    signature: "same DOM",
    x: 0,
    y: 0,
    width: 16,
    height: 16,
  };
  const { visibleChangeCensus } = await analyzeReloadFrames({
    frames,
    animationSamples: frames.map(({ atMs }, i) => ({
      atMs,
      animations: [{ ...fade, kind: "fade", active: i < 4 }],
    })),
    outputDir: directory,
    masks: [],
    regions: [],
    minChangedPixels: 3,
    minChangedRatio: 0,
  });
  expect(visibleChangeCensus.timeline.map(({ atMs }) => atMs)).toEqual([0, 10, 30]);
  expect(visibleChangeCensus.suppressedAnimationPairs.map(({ atMs }) => atMs)).toEqual([20, 40]);
});
