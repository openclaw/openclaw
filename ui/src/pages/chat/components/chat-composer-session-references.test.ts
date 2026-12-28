import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewaySessionRow } from "../../../api/types.ts";
import {
  createSessionReferences,
  findSessionTarget,
  sessionPickEnd,
  type SessionReferenceSource,
} from "./chat-composer-session-references.ts";

const row = (
  id: string,
  label: string,
  extra: Partial<GatewaySessionRow> = {},
): GatewaySessionRow => ({
  key: `agent:main:dashboard:${id}`,
  label,
  kind: "direct",
  updatedAt: 0,
  ...extra,
});

type SessionList = SessionReferenceSource["application"]["sessions"]["list"];

function setup(loaded: GatewaySessionRow[], list = vi.fn<SessionList>()) {
  const publish = vi.fn();
  const application = {
    basePath: "/ui",
    sessions: { state: { result: { sessions: loaded } }, list },
  };
  const currentKey = () => "agent:main:dashboard:current";
  return {
    list,
    publish,
    references: createSessionReferences(() => ({ application, currentKey }), publish),
  };
}

describe("findSessionTarget", () => {
  it.each([
    ["#", ""],
    ["see #rel", "rel"],
    ["(#release check", "release check"],
  ])("opens for %j", (value, query) => {
    expect(findSessionTarget(value, value.length)).toMatchObject({
      start: value.indexOf("#"),
      end: value.length,
      query,
    });
  });

  it.each([
    "#123",
    "#12 foo",
    "is it #123?",
    "(see #release)",
    "see #release ",
    "see #release. Then",
    "# Heading",
    "C#",
    "\\#rel",
    "https://example.com/#rel",
    "/new #rel",
    "```\n#rel",
    "Use `text #rel",
    "Use ``a ` b #rel",
    "[#rel](/chat?session=a)",
  ])("stays closed for %j", (value) => {
    expect(findSessionTarget(value, value.length)).toBeNull();
  });

  it("stays closed in front of a number", () => {
    expect(findSessionTarget("fix #123", 5)).toBeNull();
  });

  it.each(["compare #rel| and why", "compare #rel|and why", "compare #rel|\nand why"])(
    "opens at the cursor in %j",
    (marked) => {
      const caret = marked.indexOf("|");
      expect(findSessionTarget(marked.replace("|", ""), caret)).toMatchObject({
        start: 8,
        end: caret,
        query: "rel",
      });
    },
  );
});

describe("sessionPickEnd", () => {
  it.each([
    ["see #rele|ase now", " now"],
    ["see #release|-checklist", ""],
    ["compare #rel|and why", "and why"],
    ["compare #|release", "release"],
  ])("replaces only what continues the title in %j", (marked, rest) => {
    const end = marked.indexOf("|");
    const value = marked.replace("|", "");
    const query = value.slice(value.indexOf("#") + 1, end);
    expect(value.slice(sessionPickEnd(value, end, query, "Release checklist"))).toBe(rest);
  });
});

describe("createSessionReferences", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("lists loaded sessions at once and inserts the sidebar drag link", () => {
    const { references, list } = setup([
      row("current", "Release now"),
      row("a", "Release checklist"),
      row("b", "Garden notes"),
      row("c", "Release archive", { archived: true }),
      { ...row("d", "Release job"), key: "agent:main:cron:d" },
    ]);
    expect(references.suggest("")).toHaveLength(2);
    expect(list).not.toHaveBeenCalled();
    expect(references.suggest("release")).toEqual([
      {
        id: "agent:main:dashboard:a",
        name: "Release checklist",
        icon: "#",
        replacement: "[Release checklist](/ui/chat?session=agent:main:dashboard:a) ",
      },
    ]);
  });

  it("adds Gateway title matches once typing pauses and keeps them for the next letter", async () => {
    const list = vi.fn(async () => ({ sessions: [row("far", "Release 2024")] }));
    const { references, publish } = setup([], list);
    references.suggest("re");
    references.suggest("rel");
    await vi.runAllTimersAsync();
    expect(list).toHaveBeenCalledOnce();
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({ search: "rel", searchTitlesOnly: true, excludeCron: true }),
    );
    expect(publish.mock.lastCall?.[0]).toMatchObject([{ name: "Release 2024" }]);
    expect(references.suggest("rele")).toMatchObject([{ name: "Release 2024" }]);
  });

  it("ranks a late exact title above loaded partial matches", async () => {
    const list = vi.fn(async () => ({ sessions: [row("far", "Release", { updatedAt: 1 })] }));
    const loaded = Array.from({ length: 13 }, (_, i) =>
      row(`${i}`, `Release ${i}`, { updatedAt: i + 10 }),
    );
    const { references, publish } = setup(loaded, list);
    expect(references.suggest("release")).toHaveLength(12);
    await vi.runAllTimersAsync();
    const names = publish.mock.lastCall?.[0].map((item: { name: string }) => item.name);
    expect(names).toHaveLength(12);
    expect(names.slice(0, 3)).toEqual(["Release", "Release 12", "Release 11"]);
  });

  it("replaces earlier search rows with the new answer", async () => {
    const list = vi
      .fn<SessionList>()
      .mockResolvedValueOnce({ sessions: [row("a", "Release old"), row("b", "Release gone")] })
      .mockResolvedValueOnce({ sessions: [row("a", "Release new")] });
    const { references, publish } = setup([], list);
    references.suggest("rel");
    await vi.runAllTimersAsync();
    expect(references.suggest("rele")).toHaveLength(2);
    await vi.runAllTimersAsync();
    expect(publish.mock.lastCall?.[0]).toMatchObject([{ name: "Release new" }]);
  });

  it("asks for the rest when a cut-off answer lacks the exact title", async () => {
    const all = Array.from({ length: 25 }, (_, i) => row(`${i}`, `Release ${i}`, { updatedAt: 9 }));
    all.push(row("old", "Release"));
    const list = vi.fn<SessionList>(async ({ limit }) => ({
      sessions: all.slice(0, limit),
      totalCount: all.length,
    }));
    const { references, publish } = setup([], list);
    references.suggest("release");
    await vi.runAllTimersAsync();
    expect(list.mock.calls.map(([options]) => options.limit)).toEqual([25, 26]);
    expect(publish.mock.lastCall?.[0][0]).toMatchObject({ name: "Release" });
  });

  it("drops an answer that arrives after the list closed", async () => {
    const answer = Promise.withResolvers<{ sessions: GatewaySessionRow[] }>();
    const list = vi.fn(() => answer.promise);
    const { references, publish } = setup([], list);
    references.suggest("rel");
    await vi.advanceTimersByTimeAsync(200);
    references.reset();
    answer.resolve({ sessions: [row("late", "Release late")] });
    await vi.runAllTimersAsync();
    expect(publish).not.toHaveBeenCalled();
  });
});
