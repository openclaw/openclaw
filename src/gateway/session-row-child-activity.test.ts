import { expect, it } from "vitest";
import { createSessionRowChildActivity } from "./session-row-child-activity.js";
import {
  buildSessionListRowMetadataContext,
  projectSessionRowChildLinks,
} from "./session-utils-projection.js";

it("stops a presented activity search at a visible working descendant, but not a deadline search", () => {
  const now = Date.now();
  const context = buildSessionListRowMetadataContext({ now });
  const root = { key: "agent:a:main" };
  const child = (name: string, parentKey: string) =>
    projectSessionRowChildLinks([
      {
        key: `agent:a:subagent:${name}`,
        entry: { sessionId: name, updatedAt: now, parentSessionKey: parentKey },
      },
    ])![0]!;
  const branch = child("branch", root.key);
  const first = child("first", branch.key);
  const second = child("second", branch.key);
  const walked: string[] = [];
  const activity = createSessionRowChildActivity(({ key }) => {
    walked.push(key);
    return key === root.key ? [branch] : key === branch.key ? [first, second] : [];
  });
  let working: string | undefined = first.key;
  const read = (published: boolean, hidden?: string) => {
    walked.length = 0;
    return activity.readLinkedSubagentWork(
      root,
      context,
      now,
      (key) => key !== hidden,
      published ? [branch] : undefined,
      (link) => link.key === working,
      true,
    ).active;
  };
  expect(read(true)).toBe(true);
  expect(walked).not.toContain(second.key);
  expect(read(false)).toBe(true);
  expect(walked).toContain(second.key);
  expect(read(true, first.key)).toBe(false);
  working = second.key;
  expect(read(true, first.key)).toBe(true);
});
