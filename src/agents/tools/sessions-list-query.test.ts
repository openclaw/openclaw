import "./sessions-list.mocks.test-support.js";
import { Value } from "typebox/value";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionsListTool } from "./sessions-list-tool.js";

const { mocks } = await import("./sessions-list.mocks.test-support.js");

function mockSessionPages(pages: Array<Array<Record<string, unknown>>>, initialOffset = 0) {
  let pageIndex = 0;
  let nextOffset = initialOffset;
  mocks.gatewayCall.mockImplementation(async (opts: unknown) => {
    const request = opts as { params?: { limit?: number; offset?: number } };
    expect(request.params).toEqual(expect.objectContaining({ limit: 200, offset: nextOffset }));
    const sessions = pages[pageIndex] ?? [];
    pageIndex += 1;
    nextOffset += sessions.length;
    return {
      path: "/tmp/sessions.json",
      sessions,
      hasMore: pageIndex < pages.length,
      nextOffset: pageIndex < pages.length ? nextOffset : null,
    };
  });
}

import { VALID_CONFIG, getSessionsListDetails, sessionRow } from "./sessions-list.test-support.js";

const createTool = () => createSessionsListTool({ config: VALID_CONFIG });
const dashboard = (name: string, agentId = "main", extra: Record<string, unknown> = {}) => ({
  ...sessionRow(`agent:${agentId}:dashboard:${name}`, "dashboard", agentId),
  ...extra,
});
async function page(params: Record<string, unknown>, tool = createTool()) {
  return getSessionsListDetails(await tool.execute("inventory", params));
}
const sessionKeys = (details: ReturnType<typeof getSessionsListDetails>) =>
  details.sessions?.map((row) => row.key);
function expectExhausted(details: ReturnType<typeof getSessionsListDetails>, count: number) {
  expect(details).toMatchObject({ count, hasMore: false });
  expect(details).not.toHaveProperty("nextOffset");
  expect(details).not.toHaveProperty("truncationReason");
}

describe("sessions-list inventory queries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSessionStateVersions.mockReturnValue({});
  });

  it("preserves dashboard presence and active safety metadata across visible inventory pages", async () => {
    const withoutBoard = dashboard("without-board", "main", {
      hasBoard: false,
      status: "running",
      updatedAt: 100,
    });
    const withBoard = dashboard("with-board", "main", {
      hasBoard: true,
      status: "queued",
      updatedAt: 90,
    });
    const unknownBoard = dashboard("unknown-board", "main", { status: "done", updatedAt: 80 });
    mockSessionPages([
      [dashboard("hidden-board", "other", { hasBoard: true }), withoutBoard],
      [dashboard("incognito-private", "main", { hasBoard: false }), withBoard, unknownBoard],
    ]);
    const tool = createTool();

    const first = await page({ limit: 2 }, tool);

    expect(first).toMatchObject({ count: 2, hasMore: true, nextOffset: 4 });
    expect(first.sessions).toEqual([
      expect.objectContaining({
        key: withoutBoard.key,
        hasBoard: false,
        status: "running",
        updatedAt: 100,
      }),
      expect.objectContaining({
        key: withBoard.key,
        hasBoard: true,
        status: "queued",
        updatedAt: 90,
      }),
    ]);
    expect(Value.Check(tool.outputSchema!, first)).toBe(true);
    expect(mocks.gatewayCall).toHaveBeenCalledTimes(2);
    mockSessionPages([[unknownBoard]], 4);

    const resumed = await page({ offset: first.nextOffset, limit: 2 }, tool);

    expectExhausted(resumed, 1);
    expect(resumed.sessions?.[0]).toMatchObject({ key: unknownBoard.key, status: "done" });
    expect(resumed.sessions?.[0]).not.toHaveProperty("hasBoard");
    expect(Value.Check(tool.outputSchema!, resumed)).toBe(true);
  });

  it("forwards exact inventory filters without turning explicit actor IDs into identity", async () => {
    mocks.gatewayCall.mockResolvedValue({ sessions: [] });
    const params = {
      group: "P1 issues",
      pinned: true,
      hasBoard: false,
      activeOnly: true,
      excludeSubagents: true,
      ownerId: "profile-owner",
      creatorId: "profile-creator",
      projectId: "project-inventory",
      workspaceDir: "/work/inventory",
      agentId: "main",
      label: "inventory",
      search: "needle",
      activeMinutes: 30,
      archived: "all",
      offset: 7,
      limit: 2,
      includeDerivedTitles: true,
      includeLastMessage: true,
    };
    const tool = createTool();

    const input = { ...params, kinds: ["other"] };
    expect(Value.Check(tool.parameters, input)).toBe(true);
    await tool.execute("filtered-inventory", input);

    expect(mocks.gatewayCall).toHaveBeenCalledExactlyOnceWith({
      method: "sessions.list",
      params: {
        ...params,
        profileRelation: undefined,
        limit: 200,
        includeDerivedTitles: false,
        includeLastMessage: false,
        includeGlobal: true,
        includeUnknown: true,
        spawnedBy: undefined,
      },
    });
  });

  it("binds relationships to the trusted profile while leaving actor intersections to the Gateway", async () => {
    const relationship = "involving";
    const ownerId = "profile-other";
    const creatorId = "profile-third";
    mocks.gatewayCall.mockResolvedValue({ sessions: [] });
    const tool = createSessionsListTool({
      config: VALID_CONFIG,
      requesterProfileId: "profile-trusted",
    });
    await tool.execute("related-inventory", {
      relationship,
      ownerId,
      creatorId,
      requesterProfileId: "profile-forged",
    });
    expect(mocks.gatewayCall).toHaveBeenCalledExactlyOnceWith({
      method: "sessions.list",
      params: expect.objectContaining({
        ownerId,
        creatorId,
        profileRelation: { profileId: "profile-trusted", relationship },
      }),
    });
  });

  it("rejects relationships without trusted identity even with explicit actor filters", async () => {
    const tool = createTool();

    await expect(
      tool.execute("untrusted-relationship", {
        relationship: "involving",
        requesterProfileId: "profile-forged",
        ownerId: "profile-forged",
        creatorId: "profile-forged",
      }),
    ).rejects.toThrow("relationship requires an authenticated requesting user");
    expect(mocks.gatewayCall).not.toHaveBeenCalled();
  });

  it("keeps a sandboxed main session clamped to spawned rows", async () => {
    mocks.gatewayCall.mockImplementation(async (request: unknown) => {
      expect(request).toEqual(
        expect.objectContaining({
          params: expect.objectContaining({ spawnedBy: "agent:main:main" }),
        }),
      );
      return { sessions: [sessionRow("agent:main:slack:channel:unspawned", "channel")] };
    });

    const result = await createSessionsListTool({
      agentSessionKey: "agent:main:main",
      sandboxed: true,
      config: { ...VALID_CONFIG, tools: { sessions: { visibility: "all" } } },
    }).execute("sandbox-main", {});

    expect(getSessionsListDetails(result).sessions).toEqual([]);
  });

  it("fills the requested output limit past hidden and global rows", async () => {
    mockSessionPages([
      [
        { key: "global", kind: "global", classification: "global", agentId: "main" },
        dashboard("hidden", "other"),
      ],
      [sessionRow("agent:main:main", "main")],
    ]);
    const result = await createTool().execute("paged-list", { limit: 1 });

    expect(sessionKeys(getSessionsListDetails(result))).toEqual(["agent:main:main"]);
    expect(mocks.gatewayCall).toHaveBeenCalledTimes(2);
  });

  it("reports exhaustion after scanning several sparse Gateway pages", async () => {
    const firstRow = dashboard("first");
    const lastRow = dashboard("last");
    mockSessionPages(
      [
        [sessionRow("agent:other:main", "main", "other")],
        [firstRow],
        [dashboard("incognito-private"), lastRow],
      ],
      30,
    );
    const details = await page({ offset: 30, limit: 5 });

    expectExhausted(details, 2);
    expect(details.limitApplied).toBe(5);
    expect(sessionKeys(details)).toEqual([firstRow.key, lastRow.key]);
    expect(mocks.gatewayCall).toHaveBeenCalledTimes(3);
  });

  it("deduplicates rows when a changing Gateway page overlaps the prior page", async () => {
    const first = dashboard("first");
    const overlap = dashboard("overlap");
    const finalRow = { ...first, key: "agent:main:dashboard:final" };
    mockSessionPages([
      [first, overlap],
      [overlap, finalRow],
    ]);

    expect(sessionKeys(await page({ limit: 3 }))).toEqual([first.key, overlap.key, finalRow.key]);
  });
  it("bounds a legacy larger request and resumes at the next unread Gateway row", async () => {
    const inventory = Array.from({ length: 201 }, (_, index) => dashboard("row-" + index));
    mocks.gatewayCall.mockImplementation(
      async ({ params }: { params: { offset: number; limit: number } }) => {
        expect(params.limit).toBe(200);
        const sessions = inventory.slice(params.offset, params.offset + params.limit);
        const nextOffset = params.offset + sessions.length;
        return { sessions, hasMore: nextOffset < inventory.length, nextOffset };
      },
    );
    const tool = createTool();

    expect(Value.Check(tool.parameters, { limit: 200, offset: 0 })).toBe(true);
    expect(Value.Check(tool.parameters, { limit: 201 })).toBe(true);
    expect(Value.Check(tool.parameters, { offset: -1 })).toBe(false);
    const first = await page({ limit: 201 }, tool);

    expect(first).toMatchObject({
      count: 200,
      limitApplied: 200,
      hasMore: true,
      nextOffset: 200,
    });
    expect(sessionKeys(first)).toEqual(inventory.slice(0, 200).map((row) => row.key));
    expect(first).not.toHaveProperty("truncationReason");
    expect(mocks.gatewayCall).toHaveBeenCalledTimes(1);

    const second = await page({ offset: first.nextOffset, limit: 201 }, tool);

    expectExhausted(second, 1);
    expect(second.limitApplied).toBe(200);
    expect(sessionKeys(second)).toEqual(inventory.slice(200).map((row) => row.key));
  });

  it("returns a resumable five-page scan limit with partial visible rows", async () => {
    const visibleRow = dashboard("visible");
    const pages = Array.from({ length: 6 }, (_pageValue, pageIndex) =>
      Array.from({ length: 200 }, (_, index) =>
        pageIndex === 0 && index === 199
          ? visibleRow
          : dashboard(`hidden-${pageIndex}-${index}`, "other"),
      ),
    );
    mockSessionPages(pages, 10);
    const tool = createTool();

    const details = await page({ offset: 10, limit: 2 }, tool);

    expect(details).toMatchObject({
      count: 1,
      hasMore: true,
      nextOffset: 1010,
      limitApplied: 2,
      truncationReason: "scan-limit",
    });
    expect(sessionKeys(details)).toEqual([visibleRow.key]);
    expect(mocks.gatewayCall).toHaveBeenCalledTimes(5);
    expect(Value.Check(tool.outputSchema!, details)).toBe(true);
    const finalRow = dashboard("after-cap");
    mockSessionPages([[finalRow]], 1010);

    const resumed = await page({ offset: details.nextOffset, limit: 2 }, tool);

    expectExhausted(resumed, 1);
    expect(sessionKeys(resumed)).toEqual([finalRow.key]);
  });

  it("keeps pretty JSON within 64 KiB and resumes at the first byte-omitted row", async () => {
    const firstRow = dashboard("first", "main", { label: "界".repeat(12_000) });
    const omittedRow = dashboard("omitted", "main", { label: "界".repeat(12_000) });
    const finalRow = dashboard("final");
    mockSessionPages(
      [
        [
          dashboard("hidden", "other"),
          firstRow,
          sessionRow("agent:main:main", "main"),
          omittedRow,
          finalRow,
        ],
      ],
      20,
    );
    const tool = createTool();

    const result = await tool.execute("byte-cap", { offset: 20, limit: 3, kinds: ["other"] });
    const details = getSessionsListDetails(result);
    const text = result.content
      .flatMap((block) => (block.type === "text" ? [block.text] : []))
      .join("");

    expect(details).toMatchObject({
      count: 1,
      hasMore: true,
      nextOffset: 23,
      limitApplied: 3,
      truncationReason: "byte-limit",
    });
    expect(sessionKeys(details)).toEqual([firstRow.key]);
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(64 * 1024);
    expect(text).toBe(JSON.stringify(result.details));
    expect(Value.Check(tool.outputSchema!, details)).toBe(true);
    mockSessionPages([[omittedRow, finalRow]], 23);

    const resumed = await page({ offset: details.nextOffset, limit: 3, kinds: ["other"] }, tool);

    expect(sessionKeys(resumed)).toEqual([omittedRow.key, finalRow.key]);
    expectExhausted(resumed, 2);
  });

  it("advertises the effective preview limit per session", async () => {
    const tool = createTool();
    mocks.gatewayCall.mockImplementation(async ({ method }: { method: string }) =>
      method === "sessions.list"
        ? { sessions: [sessionRow("agent:main:main", "main")] }
        : { messages: [] },
    );
    await tool.execute("preview-limit", { messageLimit: 21 });
    expect(mocks.gatewayCall).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "chat.history",
        params: expect.objectContaining({ limit: 20 }),
      }),
    );
    expect(tool.description).toContain("messageLimit (up to 20 per session)");
  });

  it("returns metadata instead of failing an oversized inline-preview request", async () => {
    const entry = {
      ...sessionRow("agent:main:main", "main"),
      derivedTitle: "title",
      lastMessagePreview: "preview",
    };
    mocks.gatewayCall.mockImplementation(async ({ method }: { method: string }) =>
      method === "sessions.list"
        ? { sessions: [entry] }
        : {
            messages: [
              { role: "assistant", content: [{ type: "text", text: "界".repeat(30_000) }] },
            ],
          },
    );
    const tool = createTool();
    const result = await tool.execute("oversized-preview", { messageLimit: 1 });
    expect(result.details).toMatchObject({ count: 1, hasMore: false, enrichmentOmitted: true });
    const rows = getSessionsListDetails(result).sessions;
    expect(rows?.[0]?.key).toBe(entry.key);
    expect(rows?.[0]).not.toHaveProperty("messages");
    expect(rows?.[0]).not.toHaveProperty("derivedTitle");
    expect(rows?.[0]).not.toHaveProperty("lastMessagePreview");
    expect(Value.Check(tool.outputSchema!, result.details)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result.details, null, 2), "utf8")).toBeLessThanOrEqual(
      64 * 1024,
    );
  });

  it("fails explicitly when metadata alone cannot fit without losing associations", async () => {
    mocks.gatewayCall.mockResolvedValue({
      sessions: [{ ...sessionRow("agent:main:main", "main"), label: "界".repeat(30_000) }],
    });
    await expect(createTool().execute("oversized-metadata", {})).rejects.toThrow(
      "Session metadata exceeds the 64 KiB result budget",
    );
  });

  it("rejects invalid continuation metadata even when the output page is full", async () => {
    mocks.gatewayCall.mockResolvedValue({
      sessions: [sessionRow("agent:main:main", "main")],
      hasMore: true,
      nextOffset: 0,
    });
    await expect(createTool().execute("full-page-cursor", { limit: 1 })).rejects.toThrow(
      "sessions.list returned invalid pagination",
    );
  });

  it("does not advertise or silently ignore live-activity filtering in embedded mode", async () => {
    const tool = createSessionsListTool({ config: VALID_CONFIG, gatewayBacked: false });
    expect(tool.parameters).not.toHaveProperty("properties.activeOnly");
    expect(tool.parameters).not.toHaveProperty("properties.pinned");
    await expect(tool.execute("embedded-activity", { activeOnly: true })).rejects.toThrow(
      "activeOnly requires a Gateway-backed inventory",
    );
    expect(mocks.gatewayCall).not.toHaveBeenCalled();
  });

  it("does not broaden an empty explicit workspaceDir filter", async () => {
    const tool = createSessionsListTool({
      config: VALID_CONFIG,
      requesterProfileId: "profile-ada",
    });
    await expect(tool.execute("blank-filter", { workspaceDir: "  " })).rejects.toThrow("required");
    expect(mocks.gatewayCall).not.toHaveBeenCalled();
  });
});
