/**
 * Regression test for #206018: Control UI board page shows no cards while
 * owner-scope CLI list returns them all.
 *
 * Root cause: WorkboardCard had no top-level boardId on the wire, so the
 * browser's workboardCardBoardId() fell back to "default" for every card,
 * making cards on named boards invisible under that board's tab.
 */
import { describe, expect, it } from "vitest";
import { matchesBoardFilter, workboardCardBoardId } from "./board-filter.ts";
import { normalizeCardsPayload } from "./normalization.ts";

describe("#206018 client-side card loss", () => {
  it("uses the server-provided boardId from the wire", () => {
    const wire = {
      id: "12ba9c8d",
      title: "Beelink worker",
      status: "backlog",
      priority: "normal",
      labels: [],
      position: 0,
      createdAt: 0,
      updatedAt: 0,
      boardId: "pychrono-simulation-service",
    };
    const { cards } = normalizeCardsPayload({ cards: [wire] });
    expect(cards[0]?.boardId).toBe("pychrono-simulation-service");
    expect(workboardCardBoardId(cards[0]!)).toBe("pychrono-simulation-service");
    expect(matchesBoardFilter(cards[0]!, "pychrono-simulation-service")).toBe(true);
  });

  it("still falls back to automation metadata for older servers", () => {
    const legacy = {
      id: "aaaa1111",
      title: "Legacy card",
      status: "todo",
      priority: "normal",
      labels: [],
      position: 0,
      createdAt: 0,
      updatedAt: 0,
      metadata: { automation: { boardId: "zoo" } },
    };
    const { cards } = normalizeCardsPayload({ cards: [legacy] });
    expect(workboardCardBoardId(cards[0]!)).toBe("zoo");
    expect(matchesBoardFilter(cards[0]!, "zoo")).toBe(true);
    expect(matchesBoardFilter(cards[0]!, "other")).toBe(false);
  });

  it("normalises missing board metadata to the default board", () => {
    const plain = {
      id: "bbbb2222",
      title: "Plain card",
      status: "todo",
      priority: "normal",
      labels: [],
      position: 0,
      createdAt: 0,
      updatedAt: 0,
    };
    const { cards } = normalizeCardsPayload({ cards: [plain] });
    expect(workboardCardBoardId(cards[0]!)).toBe("default");
    expect(matchesBoardFilter(cards[0]!, "__all__")).toBe(true);
  });
});
