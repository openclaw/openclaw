import { expect, it } from "vitest";
import { createIconElement } from "./markdown-icon.ts";

it("keeps the hand icon palm stroke inside the icon viewport", () => {
  const hand = createIconElement("hand", document);
  document.body.append(hand);
  try {
    const bounds = hand.getBBox();
    const halfStroke = Number(hand.getAttribute("stroke-width")) / 2;
    expect(bounds.y + bounds.height + halfStroke).toBeLessThanOrEqual(hand.viewBox.baseVal.height);
  } finally {
    hand.remove();
  }
});
