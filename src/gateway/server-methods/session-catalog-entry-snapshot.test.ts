import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions.js";
import * as userProfileList from "../../state/user-profile-list.js";
import { createSessionRowProjectionFixture } from "../session-row-projection.test-support.js";
import { createSessionCatalogRequestEntrySnapshot } from "./session-catalog-entry-snapshot.js";
import { readAuthorizedSessionCatalog } from "./session-catalog-read.js";
import {
  catalogHost,
  catalogProvider,
  catalogSession,
} from "./session-catalog.fixtures.test-support.js";

let projection: ReturnType<typeof createSessionRowProjectionFixture>;

const snapshot = () =>
  createSessionCatalogRequestEntrySnapshot({ cfg: {}, fallbackAgentId: "main", projection });

function setEntries(entries: Record<string, Partial<SessionEntry>>) {
  for (const [sessionKey, entry] of Object.entries(entries)) {
    projection.setEntry(sessionKey, { sessionId: sessionKey, updatedAt: 1, ...entry });
  }
}

describe("session catalog entry snapshots", () => {
  afterEach(() => {
    projection.dispose();
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    vi.spyOn(userProfileList, "hasMultipleResidentSessionSharingIdentities").mockReturnValue(false);
    projection = createSessionRowProjectionFixture({ cfg: {}, store: {} });
  });

  it("resolves catalog senders against current profiles without attributing unknown turns", async () => {
    vi.spyOn(userProfileList, "getResidentUserProfileDisplay").mockImplementation((id) => {
      if (id !== "merged-profile") {
        throw new Error("unknown profile");
      }
      return { id: "current-profile", displayName: "Taylor", avatarRevision: "2", hasAvatar: true };
    });
    const message = (text: string, id?: string, label?: string) => ({
      type: "userMessage" as const,
      text,
      ...(id
        ? { sender: { identity: { type: "profile" as const, id }, ...(label ? { label } : {}) } }
        : {}),
    });
    const items = [
      message("Unknown author"),
      message("Known author", "merged-profile", "Stale"),
      message("Deleted author", "deleted-profile"),
    ];
    const catalog = catalogProvider("external", {
      read: async ({ hostId, threadId }) => ({ hostId, threadId, items, nextCursor: "older" }),
    });
    const result = await readAuthorizedSessionCatalog({
      request: { catalogId: "external", hostId: "gateway", threadId: "shared" },
      provider: catalog,
      agentId: "main",
      allowProcessHomeFallback: false,
      client: null,
      context: { getRuntimeConfig: () => ({}) },
      isCurrent: () => true,
    });
    expect(result).toEqual({
      ok: true,
      page: {
        hostId: "gateway",
        threadId: "shared",
        nextCursor: "older",
        items: [
          items[0],
          {
            ...items[1],
            sender: {
              identity: { type: "profile", id: "current-profile" },
              label: "Taylor",
              avatarUrl: "/api/users/current-profile/avatar?v=2",
            },
          },
          items[2],
        ],
      },
    });
  });

  it.each([true, false])(
    "rechecks an unbound read after scope refresh (still visible: %s)",
    async (stillVisible) => {
      let current = true;
      const page = { hostId: "gateway", threadId: "shared", items: [] };
      const read = vi.fn(async () => {
        current = false;
        return page;
      });
      const refreshUnboundRead = vi.fn(async () => {
        expect(current).toBe(false);
        current = stillVisible;
      });
      const result = await readAuthorizedSessionCatalog({
        request: { catalogId: "external", hostId: page.hostId, threadId: page.threadId },
        provider: catalogProvider("external", { read }),
        agentId: "main",
        allowProcessHomeFallback: false,
        client: null,
        context: { getRuntimeConfig: () => ({}) },
        isCurrent: () => current,
        refreshUnboundRead,
      });

      expect(read).toHaveBeenCalledTimes(1);
      expect(refreshUnboundRead).toHaveBeenCalledTimes(1);
      expect(result).toEqual(
        stillVisible
          ? { ok: true, page }
          : { ok: false, error: expect.objectContaining({ code: "FORBIDDEN" }) },
      );
    },
  );

  it.each([
    [" BLUE ", "blue"],
    ["invalid", undefined],
    [undefined, undefined],
  ])("projects provider color %s to its canonical wire value", (color, expected) => {
    const host = snapshot().projectHostSessions(
      catalogHost({ sessions: [catalogSession("color-fixture", { color })] }),
      new Map(),
    );
    expect(host.sessions[0]?.color).toBe(expected);
  });

  it("reuses frozen planning entries until rows or configuration change", async () => {
    const key = "agent:main:lazy";
    setEntries({ [key]: { label: "Before" } });
    let cfg = {};
    let fallbackAgentId = "main";
    const capture = (config = cfg) => {
      const value = createSessionCatalogRequestEntrySnapshot({
        cfg: config,
        fallbackAgentId,
        projection,
      });
      value.freeze();
      return value;
    };
    const first = capture();
    const catalog = first.sessionEntries.entriesForCatalog!();
    expect(first.entryForSession(key)?.label).toBe("Before");
    const second = capture();
    expect(second.sessionEntries.entriesForCatalog!()).toBe(catalog);
    expect(first.sessionEntries.revision).toBeDefined();
    expect(second.sessionEntries.revision).toBe(first.sessionEntries.revision);

    await Promise.resolve();
    setEntries({ [key]: { label: "After" } });
    const entries = first.sessionEntries.entriesForAgent("MAIN");
    expect(entries).toEqual([
      { sessionKey: key, entry: expect.objectContaining({ label: "Before" }) },
    ]);
    expect(second.sessionEntries.entriesForAgent("main")).toBe(entries);
    for (const value of [entries, entries[0], catalog, catalog[0]]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
    expect(first.sessionEntries.entriesForAgent("unknown")).toEqual([]);
    const current = capture();
    expect(current.entryForSession(key)?.label).toBe("After");
    expect(current.sessionEntries.revision).not.toBe(first.sessionEntries.revision);
    expect(capture().sessionEntries.revision).toBe(current.sessionEntries.revision);
    cfg = {};
    const reconfigured = capture();
    expect(reconfigured.sessionEntries.revision).not.toBe(current.sessionEntries.revision);
    expect(reconfigured.entryForSession(key)?.label).toBe("After");
    let seed = 707;
    for (let index = 0; index < 120; index++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const target = `agent:main:mixed-${seed % 7}`;
      if (seed % 5 === 0) {
        projection.setEntry(target, undefined);
      } else {
        setEntries({
          [target]: {
            updatedAt: index,
            label: `Title ${seed % 3}`,
            inputTokens: seed % 100,
            outputTokens: seed % 31,
            pluginOwnerId: seed % 2 ? "fixture" : "other",
            initializationPending: seed % 3 === 0 ? (true as const) : undefined,
          },
        });
      }
      if (index % 11 === 0) {
        cfg = {};
      }
      if (index % 13 === 0) {
        fallbackAgentId = fallbackAgentId === "main" ? "other" : "main";
      }
      const cached = capture();
      const rebuilt = capture({ ...cfg });
      expect(cached.sessionEntries.entriesForCatalog!()).toEqual(
        rebuilt.sessionEntries.entriesForCatalog!(),
      );
      expect(capture().sessionEntries.revision).toBe(cached.sessionEntries.revision);
    }
  });
});
