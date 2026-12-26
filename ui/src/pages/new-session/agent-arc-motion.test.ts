import { expect, it, vi } from "vitest";
import { useMockCleanup } from "../../test-helpers/mock-cleanup.ts";
import { createAgentArcMotion } from "./agent-arc-motion.ts";

useMockCleanup({ realTimers: true });

function withArc<T>(
  count: number,
  reducedMotion: boolean,
  run: (faces: HTMLButtonElement[], hover: (x: number) => void) => T,
  touch = false,
) {
  const root = document.body.appendChild(document.createElement("div"));
  const faces = Array.from({ length: count }, () => {
    const face = root.appendChild(document.createElement("button"));
    face.className = "agent-arc__face";
    return face;
  });
  const motion = createAgentArcMotion({
    root,
    tip: document.createElement("span"),
    picker: () => undefined,
    nameElement: () => undefined,
    touch,
    reducedMotion,
    disabled: () => false,
    name: String,
    labels: String,
    pick: (index) => motion.setCurrent(index),
  });
  try {
    motion.setFaces(faces, 0);
    vi.runAllTimers();
    return run(faces, (clientX) => {
      root.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX }));
    });
  } finally {
    motion.dispose();
    root.remove();
  }
}

it("bounds animation frames and face writes on reveal and the next keyboard choice", () => {
  vi.useFakeTimers();
  const frame = vi.spyOn(window, "requestAnimationFrame");
  const transform = vi.spyOn(CSSStyleProperties.prototype, "transform", "set");
  function settle() {
    vi.runAllTimers();
    const work = { frames: frame.mock.calls.length, writes: transform.mock.calls.length };
    frame.mockClear();
    transform.mockClear();
    return work;
  }
  function measure(count: number) {
    return withArc(count, false, (faces, hover) => {
      frame.mockClear();
      transform.mockClear();
      hover(0);
      const reveal = settle();
      expect(faces.filter((face) => face.style.visibility !== "hidden")).toHaveLength(5);
      const next = faces[1]!;
      next.focus();
      next.click(); // Keyboard activation dispatches click with detail 0.
      const select = settle();
      expect(next.dataset.off).toBe("0");
      expect(faces.filter((face) => face.style.visibility !== "hidden")).toEqual([next]);
      expect(document.activeElement).toBe(next);
      const distant = faces[Math.floor(count / 2)]!;
      distant.click();
      vi.runAllTimers();
      expect(distant.dataset.off).toBe("0");
      expect(distant.style.visibility).not.toBe("hidden");
      expect(distant.tabIndex).toBe(0);
      return { reveal, select };
    });
  }
  const small = measure(8);
  expect(measure(100)).toEqual(small);
});

it.each([
  [8, false],
  [40, true],
] as const)(
  "preserves reduced-motion hover at the exact settling boundary with %i agents",
  (count, lights) => {
    vi.useFakeTimers();
    withArc(count, true, (faces, hover) => {
      hover(32);
      vi.advanceTimersByTime(240);
      const next = faces[1]!;
      expect(Number(next.style.opacity)).toBe(0.58);
      vi.runAllTimers();
      if (lights) {
        expect(Number(next.style.opacity)).toBeGreaterThan(0.58);
      } else {
        expect(Number(next.style.opacity)).toBe(0.58);
      }
    });
  },
);

it("keeps hidden touch avatars out of the animation frames", () => {
  vi.useFakeTimers();
  const frame = vi.spyOn(window, "requestAnimationFrame");
  const transform = vi.spyOn(CSSStyleProperties.prototype, "transform", "set");
  function measure(count: number) {
    return withArc(
      count,
      false,
      (faces) => {
        frame.mockClear();
        transform.mockClear();
        const target = faces[3]!;
        target.click();
        vi.runAllTimers();
        expect(target.dataset.off).toBe("0");
        expect(target.style.visibility).not.toBe("hidden");
        const hidden = faces.filter((face) => Math.abs(Number(face.dataset.off)) > 1);
        expect(hidden).toHaveLength(count - 3);
        expect(hidden.every((face) => face.style.visibility === "hidden")).toBe(true);
        // Only the three old and three new neighbours may carry animation state; the
        // faces that stayed hidden across the turn must never be animated.
        const stayedHidden = hidden.filter(
          (face) =>
            face !== faces[0] &&
            face !== faces[1] &&
            face !== faces[count - 1] &&
            face !== faces[2] &&
            face !== faces[3] &&
            face !== faces[4],
        );
        expect(stayedHidden).toHaveLength(count - 6);
        for (const face of stayedHidden) {
          expect(face.style.transform).toBe("");
        }
        return { frames: frame.mock.calls.length, writes: transform.mock.calls.length };
      },
      true,
    );
  }
  const small = measure(8);
  expect(measure(100)).toEqual(small);
});
