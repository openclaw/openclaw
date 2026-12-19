import { describe, expect, it } from "vitest";
import { listReadOnlyCoreToolIds } from "./core-tool-facts.js";

describe("listReadOnlyCoreToolIds", () => {
  it("lists read tools and leaves out tools that change files or state", () => {
    const ids = listReadOnlyCoreToolIds();
    expect(ids).toEqual(expect.arrayContaining(["read", "ls", "sessions_history"]));
    for (const mutating of ["write", "edit", "apply_patch", "exec", "process", "sessions_send"]) {
      expect(ids).not.toContain(mutating);
    }
  });
});
