import { describe, expect, it } from "vitest";
import { planProofVideoRender, type ProofVideoCue } from "../../scripts/lib/proof-video-render.ts";

const render = (cues: ProofVideoCue[]) =>
  planProofVideoRender(
    {
      version: 1,
      video: "raw.webm",
      viewport: { width: 1280, height: 800 },
      scale: 2,
      captionHeight: 120,
      cues,
    },
    { durationSeconds: 12, fps: 25 },
  );
const caption = { kind: "caption", start: 3, end: 9, text: "A caption", image: "c.png" } as const;
const zoom = {
  kind: "zoom",
  start: 2,
  end: 10,
  factor: 2,
  ease: 2,
  rect: { x: 1100, y: 680, width: 100, height: 80 },
} as const;

describe("planProofVideoRender", () => {
  it("keeps annotations attached through zoom and speed changes while captions stay in the viewport", () => {
    const plan = render([
      caption,
      zoom,
      { kind: "speed", start: 4, end: 8, factor: 4 },
      {
        kind: "annotation",
        start: 3,
        end: 9,
        image: "annotations/0.png",
        annotations: [{ kind: "outline", rect: zoom.rect }],
      },
    ]);
    expect(plan.inputs).toEqual(["annotations/0.png", "c.png"]);
    expect(plan.filterComplex).toContain(
      "[timed][1:v]overlay=x=0:y=0:enable='gte(t,3)*lt(t,6)'[annotation1]",
    );
    expect(plan.filterComplex).toContain("[annotation1]zoompan");
    expect(plan.filterComplex).toContain(
      "[zoomed][2:v]overlay=x=0:y=680:enable='gte(t,3)*lt(t,6)'[caption2]",
    );
    expect(plan.filterComplex).toContain("trim=start=4:end=8,setpts=(PTS-STARTPTS)/4");
    expect(plan.filterComplex).toContain("concat=n=3:v=1:a=0,fps=25");
    expect(plan.durationSeconds).toBe(9);
  });

  it.each(["zoom", "speed"] as const)(
    "rejects overlapping %s cues but accepts adjacent ones",
    (kind) => {
      const first = kind === "zoom" ? zoom : { kind, start: 2, end: 10, factor: 2 };
      expect(() => render([first, { ...first, start: 9, end: 11 }])).toThrow(
        `${kind} cues must not overlap`,
      );
      expect(() => render([first, { ...first, start: 10, end: 11 }])).not.toThrow();
    },
  );

  it.each([
    { ...caption, image: "../outside.png" },
    { ...caption, end: 13 },
    { ...zoom, factor: Number.NaN },
    { ...zoom, rect: { x: 1270, y: 0, width: 20, height: 10 } },
  ])("rejects invalid authored cues: %j", (cue) => {
    expect(() => render([cue])).toThrow("Invalid proof-video cues:");
  });
});
