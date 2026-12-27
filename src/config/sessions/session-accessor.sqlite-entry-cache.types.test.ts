import { expect, it, vi } from "vitest";
import { resolveSessionWorkStartError } from "./lifecycle.js";
import {
  readSessionEntryCreationDatabaseIdentity,
  withSessionEntryCreationPublication,
} from "./session-accessor.sqlite-entry-cache-publication.js";
import {
  projectSessionSharingEntry,
  sessionSharingEntriesEqual,
} from "./session-accessor.sqlite-entry-cache.types.js";
import type { InternalSessionEntry } from "./types.js";

const sessionId = "sharing-lifecycle";
const providerReview = {
  id: "review-1",
  sessionId,
  runId: "refused-run",
  provider: "openai",
  model: "test-model",
  runtimeId: "codex",
};
const workspacePending = "workspace is not ready";
const cases: [string, Partial<InternalSessionEntry>, string?][] = [
  ["allowed session", {}],
  ["provider pause", { providerReview }, "paused as a precaution"],
  ["pending initialization", { initializationPending: true }, "still initializing"],
  ["incognito age despite recent activity", { incognito: true, createdAt: 1 }, "expired"],
  ["pending project", { pendingProjectGitUrl: "https://example.org/repo.git" }, workspacePending],
  ["pending worktree", { pendingWorktree: { titleSource: "New checkout" } }, workspacePending],
];

it.each(cases)(
  "preserves %s work-start behavior in retained sharing facts",
  (_name, changes, message) => {
    const entry: InternalSessionEntry = { sessionId, updatedAt: Date.now(), ...changes };
    const key = entry.incognito ? "agent:main:dashboard:incognito-lifecycle" : "agent:main:main";
    const expected = resolveSessionWorkStartError(key, entry);
    if (message) {
      expect(expected).toContain(message);
    } else {
      expect(expected).toBeUndefined();
    }
    expect(resolveSessionWorkStartError(key, projectSessionSharingEntry(entry))).toBe(expected);
  },
);

it("detaches scalar sharing facts without deep-copying an already fresh record", () => {
  const entry = { sessionId, updatedAt: 1, archivedAt: 2, visibility: "shared" as const };
  using clone = vi.spyOn(globalThis, "structuredClone");
  const retained = projectSessionSharingEntry(entry);
  expect(clone).not.toHaveBeenCalled();
  expect(sessionSharingEntriesEqual(entry, retained)).toBe(true);
  retained.archivedAt = 3;
  expect(entry.archivedAt).toBe(2);
  expect(sessionSharingEntriesEqual(entry, retained, "session-access")).toBe(false);
});

it("retains independent nested lifecycle records after the source entry changes", () => {
  const review = {
    ...providerReview,
    review: {
      explanation: "Inspect the selected operation.",
      continuation: { message: "Continue only within the selected project." },
      errorType: "misalignment_policy_violation",
    },
  } satisfies NonNullable<InternalSessionEntry["providerReview"]>;
  const pendingWorktree = {
    titleSource: "New checkout",
    source: { kind: "project", id: "original-project" },
  } satisfies NonNullable<InternalSessionEntry["pendingWorktree"]>;
  const entry: InternalSessionEntry = {
    sessionId,
    updatedAt: 1,
    providerReview: review,
    pendingWorktree,
    templateInitialization: {
      source: { packageName: "synthetic-template", version: "1.0.0" },
      agentConfig: { name: "Original" },
      workspaceIdentity: "synthetic-workspace",
    },
    owner: { actor: { type: "system" }, assignedBy: { type: "system", label: "Original" } },
  };
  const expected = structuredClone(entry);
  const retained = projectSessionSharingEntry(entry);

  review.review.continuation.message = "Changed continuation";
  pendingWorktree.source.id = "replacement-project";
  entry.templateInitialization!.agentConfig.name = "Changed";
  entry.owner!.assignedBy!.label = "Changed";

  for (const key of [
    "providerReview",
    "pendingWorktree",
    "templateInitialization",
    "owner",
  ] as const) {
    expect(retained[key]).toEqual(expected[key]);
  }
  expect(sessionSharingEntriesEqual(entry, retained)).toBe(false);
  retained.templateInitialization!.source.version = "2.0.0";
  retained.owner!.actor.label = "Retained";
  expect(entry.templateInitialization!.source.version).toBe("1.0.0");
  expect(entry.owner!.actor.label).toBeUndefined();
});

it("captures inherited tool policy once and keeps both sides independently mutable", () => {
  const entry: InternalSessionEntry = {
    sessionId,
    updatedAt: 1,
    inheritedToolAllow: ["read", "write"],
    inheritedToolDeny: ["exec"],
  };
  using allowCopies = vi.spyOn(entry.inheritedToolAllow!, Symbol.iterator);
  using denyCopies = vi.spyOn(entry.inheritedToolDeny!, Symbol.iterator);
  const retained = projectSessionSharingEntry(entry);
  expect(sessionSharingEntriesEqual(entry, retained)).toBe(true);
  expect(allowCopies).not.toHaveBeenCalled();
  expect(denyCopies).not.toHaveBeenCalled();

  entry.inheritedToolAllow!.push("edit");
  entry.inheritedToolDeny![0] = "browser";
  expect(retained.inheritedToolAllow).toEqual(["read", "write"]);
  expect(retained.inheritedToolDeny).toEqual(["exec"]);
  expect(sessionSharingEntriesEqual(entry, retained)).toBe(false);

  retained.inheritedToolAllow![0] = "search";
  retained.inheritedToolDeny!.push("process");
  expect(entry.inheritedToolAllow).toEqual(["read", "write", "edit"]);
  expect(entry.inheritedToolDeny).toEqual(["browser"]);
});

it.each(["file", "actor"] as const)(
  "uses only the matching active %s creation for database identity",
  async (kind) => {
    const target = { agentId: "main", sessionKey: "agent:main:dashboard:creating" };
    const file = {
      kind,
      path: "/fixture/session.sqlite",
      agentId: target.agentId,
      databaseIdentity: "admitted",
      assertCurrent() {},
    };
    const completed = await withSessionEntryCreationPublication(
      { ...target, file },
      async (operation) => {
        expect(readSessionEntryCreationDatabaseIdentity(operation, target)).toBe("admitted");
        expect(
          readSessionEntryCreationDatabaseIdentity(operation, { ...target, agentId: "other" }),
        ).toBeUndefined();
        expect(
          readSessionEntryCreationDatabaseIdentity(operation, {
            ...target,
            sessionKey: "agent:main:other",
          }),
        ).toBeUndefined();
        await withSessionEntryCreationPublication({ ...target, file }, async () => {
          expect(readSessionEntryCreationDatabaseIdentity(operation, target)).toBeUndefined();
        });
        return operation;
      },
    );
    expect(readSessionEntryCreationDatabaseIdentity(completed, target)).toBeUndefined();
  },
);

it("normalizes absent delivery only for retained session-access comparisons", () => {
  const absent: InternalSessionEntry = { sessionId, updatedAt: 1 };
  const none: InternalSessionEntry = { ...absent, delivery: { kind: "none" } };
  expect(sessionSharingEntriesEqual(absent, none, "session-access")).toBe(true);
  expect(sessionSharingEntriesEqual(none, absent, "session-access")).toBe(true);
  expect(sessionSharingEntriesEqual(absent, none, "sharing")).toBe(false);
  expect(
    sessionSharingEntriesEqual(
      absent,
      { ...none, delivery: { kind: "internal" } },
      "session-access",
    ),
  ).toBe(false);
});

it("retains channel provenance and invalidates sharing when its route changes", () => {
  const entry: InternalSessionEntry = {
    sessionId,
    updatedAt: 1,
    createdVia: "channel",
    delivery: {
      kind: "external",
      route: { channel: "telegram", accountId: "default", target: { to: "telegram:-123" } },
      context: {},
      origin: { provider: "telegram", chatType: "group", nativeChannelId: "-123" },
    },
  };
  const retained = projectSessionSharingEntry(entry);
  expect(retained.createdVia).toBe("channel");
  expect(retained.delivery).toEqual(entry.delivery);
  expect(sessionSharingEntriesEqual(entry, retained, "session-access")).toBe(true);
  expect(
    sessionSharingEntriesEqual({ ...entry, delivery: undefined }, retained, "session-access"),
  ).toBe(false);
  if (entry.delivery?.kind !== "external") {
    throw new Error("expected external route");
  }
  entry.delivery.origin.label = "A renamed topic";
  entry.delivery.context.to = "telegram:-123";
  expect(sessionSharingEntriesEqual(entry, retained, "session-access")).toBe(true);
  entry.delivery.route.accountId = "other";
  expect(sessionSharingEntriesEqual(entry, retained, "session-access")).toBe(false);
  expect(retained.delivery?.kind === "external" && retained.delivery.route.accountId).toBe(
    "default",
  );
});
