import { expect, it } from "vitest";
import { appendTranscriptText } from "./realtime-transcript-text.js";

it("keeps both fragments when their overlap ends inside a lowercase expansion", () => {
  const seed = 0x190196;
  let state = seed;
  function pick<T>(choices: readonly T[]): T {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return choices[Math.floor((state / 0x1_0000_0000) * choices.length)]!;
  }

  // The first fragment ends in plain i; the matching İ in the second folds to i + a dot.
  // Short words cover the short-fragment threshold; longer phrases also allow wider overlaps.
  const words = [
    ["ked", "LER"],
    ["ver", "LER"],
    ["öner", "LER"],
    ["safar", "YE DEVAM EDELİM"],
    ["makaron", "DEN BAHSET"],
    ["teknoloj", "YE BAKALIM"],
  ] as const;

  for (let sample = 0; sample < 4; sample += 1) {
    for (const [stem, remainder] of words) {
      const shared = `${sample === 0 ? "" : pick(["", "bu ", "son ", "tam o "])}${stem}`;
      const base = `${pick(["Not aldım:", "Bugünkü konu:", "Sırada şu var:"])} ${shared}i`;
      const fragment = `${shared.toUpperCase()}İ${remainder}`;
      expect(
        appendTranscriptText(base, fragment),
        `seed=0x${seed.toString(16)}, sample=${sample}, fragments=${JSON.stringify([base, fragment])}`,
      ).toBe(`${base} ${fragment}`);
    }
  }
});
