/* @vitest-environment jsdom */
import type { UsersMentionableResult } from "@openclaw/gateway-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { showMentionInviteDialog } from "../../components/openclaw-id/mention-invite-dialog.tsx";
import {
  composerFixture,
  mention,
  people,
  resetMentionComposerFixture,
} from "./chat-composer-mentions.test-support.ts";
import { findPrimaryButton } from "./chat-composer.test-support.ts";

afterEach(resetMentionComposerFixture);

// This suite covers how the composer inserts the person the invite dialog resolves.
// mock-isolation: the real dialog signs with an owner key held in IndexedDB.
vi.mock("../../components/openclaw-id/mention-invite-dialog.tsx", () => ({
  showMentionInviteDialog: vi.fn(
    async (params: {
      email: string;
      resolvePerson: (email: string, profileId: string) => Promise<unknown>;
    }) => params.resolvePerson("dana@example.test", "placeholder-dana"),
  ),
}));

const peter = { profileId: "profile-peter", displayName: "Peter Steinberger", online: true };
function expectSearch(view: ReturnType<typeof composerFixture>, query: string) {
  expect(view.request).toHaveBeenLastCalledWith(
    "users.mentionable",
    { agentId: "main", query },
    { timeoutMs: 15_000 },
  );
}

it.each([
  { input: "keyboard", history: "loading", action: "ordinary" },
  { input: "keyboard", history: "ready", action: "command" },
  { input: "keyboard", history: "loading", action: "held" },
  { input: "button", history: "loading", action: "message" },
])("handles appended commands via $input with history $history", ({ input, history, action }) => {
  const recipient = mention("profile-alex-online", 7, 12);
  const draft = action === "ordinary" ? "Review @Alex" : "Review @Alex /dashboard release health";
  const view = composerFixture(
    "chat",
    "Review @Alex",
    [recipient],
    history === "loading" ? "Loading conversation…" : undefined,
  );

  view.edit(draft);
  if (action === "ordinary") {
    view.key("Escape");
  }
  if (input === "keyboard") {
    view.key("Enter");
  } else {
    findPrimaryButton(view.container).click();
  }

  expect(view.slashCommand.mock.calls).toEqual(
    action === "command" ? [["/dashboard release health"]] : [],
  );
  expect(view.send.mock.calls).toEqual(
    action === "message" || action === "ordinary" ? [[{ draft, mentions: [recipient] }]] : [],
  );
  view.expectValue(action === "command" ? "Review @Alex " : draft, [recipient]);
});

describe.each(["chat", "new-session"] as const)("%s human mentions", (kind) => {
  it("navigates and selects an offline same-name profile with Tab before sending", async () => {
    const view = composerFixture(kind);
    await view.search("@");
    for (const [key, selectedIndex] of [
      ["End", 1],
      ["ArrowDown", 0],
      ["ArrowUp", 1],
      ["Home", 0],
    ] as const) {
      expect(view.key(key).defaultPrevented).toBe(true);
      const options = view.options();
      const selected = view.query('[role="option"][aria-selected="true"]');
      expect(selected).toBe(options[selectedIndex]);
      expect(view.query("textarea")?.getAttribute("aria-activedescendant")).toBe(selected?.id);
    }
    for (const key of ["ArrowUp", "ArrowDown", "Home", "End"]) {
      for (const modifier of ["shiftKey", "altKey", "ctrlKey", "metaKey"]) {
        expect(view.key(key, { [modifier]: true }).defaultPrevented).toBe(false);
        expect(view.query('[role="option"][aria-selected="true"]')).toBe(view.options()[0]);
      }
    }
    expect(view.container.textContent).not.toContain("Offline");
    view.key("ArrowDown");
    expect(view.key("Tab").defaultPrevented).toBe(true);
    view.expectValue("@Alex ", [mention("profile-alex-offline")]);
    expect(view.send).not.toHaveBeenCalled();
    expect(view.query<HTMLTextAreaElement>("textarea")!.value).toContain("@Alex");
    view.key("Enter");
    expect(view.send).toHaveBeenCalledWith(view.value());
  });

  if (kind === "new-session") {
    it("retains the selected person through consecutive edits, reordered results, and cached queries", async () => {
      const view = composerFixture(kind);
      const roster: UsersMentionableResult = {
        users: [
          { profileId: "anna", displayName: "Anna", online: true },
          { profileId: "annie", displayName: "Annie", online: false },
          { profileId: "anne", displayName: "Anne", online: false },
        ],
        truncated: false,
      };
      view.request.mockResolvedValueOnce(roster);
      await view.search("@");
      view.key("ArrowDown");
      const response = view.defer();
      view.edit("@a");
      await vi.advanceTimersByTimeAsync(50);
      await view.search("@an");
      expect(view.query('[role="option"]')).toBeNull();
      await response({
        users: [roster.users[2]!, roster.users[0]!, roster.users[1]!],
        truncated: false,
      });
      const selectedName = () => view.query('[role="option"][aria-selected="true"]')?.textContent;
      expect(selectedName()).toContain("Annie");
      view.edit("@");
      expect(selectedName()).toContain("Annie");
      expect(view.request).toHaveBeenCalledTimes(2);
      view.request.mockResolvedValueOnce({ users: [roster.users[2]!], truncated: false });
      await view.search("@anne");
      expect(selectedName()).toContain("Anne");
      view.key("Enter");
      view.expectValue("@Anne ", [mention("anne")]);
      expect(view.send).not.toHaveBeenCalled();
    });
    it("retries a failed query without sending and handles selection before its result", async () => {
      const view = composerFixture(kind);
      view.request.mockRejectedValueOnce(
        new GatewayRequestError({ code: "UNAVAILABLE", message: "Directory unavailable" }),
      );
      await view.search("@Al");
      expect(view.key("Enter").defaultPrevented).toBe(true);
      expect(view.send).not.toHaveBeenCalled();
      const retry = Array.from(view.container.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Retry",
      );
      expect(retry).toBeDefined();
      const response = view.defer();
      retry!.click();
      await vi.advanceTimersByTimeAsync(150);
      expect(view.request).toHaveBeenCalledTimes(2);
      expectSearch(view, "Al");
      await response(people);
      expect(view.options()).toHaveLength(2);
      view.key("Enter");
      expect(view.value().mentions).toEqual([mention("profile-alex-online")]);
      expect(view.send).not.toHaveBeenCalled();
    });
    it("ends an in-flight bare @ search on space and keeps subsequent prose as text", async () => {
      const prefix = "Please review the proposal and keep the literal symbol ";
      const suffix = " in the final explanation without notifying anyone";
      const view = composerFixture(kind, `${prefix}${suffix}`);
      const response = createDeferred<UsersMentionableResult>();
      view.request.mockReturnValue(response.promise);
      view.edit(`${prefix}@${suffix}`, {
        start: prefix.length,
        caret: prefix.length + 1,
        data: "@",
      });
      expect(view.query(".mention-menu")).not.toBeNull();
      await vi.advanceTimersByTimeAsync(150);
      view.edit(`${prefix}@ ${suffix}`, {
        start: prefix.length + 1,
        caret: prefix.length + 2,
        data: " ",
      });
      expect(view.query(".mention-menu")).toBeNull();
      response.resolve(people);
      const draft = `${prefix}@ as plain text${suffix}`;
      view.edit(draft, {
        start: prefix.length + 2,
        caret: prefix.length + "@ as plain text".length,
        data: "as plain text",
      });
      await vi.advanceTimersByTimeAsync(150);
      expect(view.query(".mention-menu")).toBeNull();
      expect(view.request).toHaveBeenCalledTimes(1);
      view.key("Enter");
      expect(view.send).toHaveBeenCalledExactlyOnceWith({ draft, mentions: [] });
    });
  }

  it("closes the picker after keyup moves beyond the active mention", async () => {
    const prefix = "Please review ";
    const suffix = "the written instructions and leave the rest unchanged";
    const view = composerFixture(kind, `${prefix}${suffix}`);
    const draft = `${prefix}@${suffix}`;
    view.edit(draft, { start: prefix.length, caret: prefix.length + 1, data: "@" });
    const textarea = view.query<HTMLTextAreaElement>("textarea")!;
    textarea.setSelectionRange(draft.length, draft.length, "forward");
    textarea.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "End" }));
    await vi.advanceTimersByTimeAsync(150);
    expect(view.query(".mention-menu")).toBeNull();
    expect(view.request).not.toHaveBeenCalled();
    view.key("Enter");
    expect(view.send).toHaveBeenCalledExactlyOnceWith({ draft, mentions: [] });
  });

  it.each(kind === "chat" ? ["original end"] : ["original end", "edited name part", "typed name"])(
    "selects a full-name target from %s",
    async (position) => {
      const view = composerFixture(kind);
      view.request.mockResolvedValue({ users: [peter], truncated: false });
      if (position === "typed name") {
        for (const [input, data] of [
          ["@", "@"],
          ["@Peter", "Peter"],
          ["@Peter ", " "],
          ["@Peter Steinberger", "Steinberger"],
        ] as const) {
          await view.search(input, { data });
          expect(view.options()).toHaveLength(1);
          expect(view.value().mentions).toEqual([]);
        }
        expectSearch(view, "Peter Steinberger");
      } else {
        await view.search("@Peter Steinberger");
        const textarea = view.query<HTMLTextAreaElement>("textarea")!;
        for (const caret of position === "original end" ? [6, 18] : [6]) {
          textarea.setSelectionRange(caret, caret);
          textarea.dispatchEvent(new Event("pointerup", { bubbles: true }));
          await vi.advanceTimersByTimeAsync(150);
          expect(view.query(".mention-menu")).not.toBeNull();
        }
        if (position === "edited name part") {
          await view.search("@Peterx Steinberger", { start: 6, caret: 7, data: "x" });
        }
      }
      expect(view.key(position === "typed name" ? "Tab" : "Enter").defaultPrevented).toBe(true);
      view.expectValue("@Peter Steinberger ", [mention(peter.profileId, 0, 18)]);
      expect(view.send).not.toHaveBeenCalled();
      if (position !== "typed name") {
        return;
      }
      expect(view.query<HTMLTextAreaElement>("textarea")!.value).toContain("@Peter Steinberger");
      view.edit("Peter Steinberger ", {
        start: 0,
        end: 1,
        caret: 0,
        inputType: "deleteContentForward",
        data: null,
      });
      view.expectValue("Peter Steinberger ", []);
      view.key("Enter");
      expect(view.send).toHaveBeenCalledWith(view.value());
    },
  );

  if (kind === "new-session") {
    it("preserves case-sensitive Gateway query identities", async () => {
      const queries = ["I", "i"];
      const results = [
        { users: [{ profileId: "isik", displayName: "Işık", online: true }], truncated: true },
        { users: [{ profileId: "ipek", displayName: "İpek", online: true }], truncated: false },
      ];
      const view = composerFixture(kind);
      view.request.mockResolvedValueOnce(results[0]).mockResolvedValueOnce(results[1]);
      for (const [index, requests] of [
        [0, 1],
        [1, 2],
        [0, 2],
        [1, 2],
      ] as const) {
        await view.search(`@${queries[index]}`);
        expect(view.request).toHaveBeenCalledTimes(requests);
        expect(view.options()).toHaveLength(1);
        expect(view.container.textContent).toContain(results[index]!.users[0]!.displayName);
        expect(view.container.textContent).not.toContain(results[1 - index]!.users[0]!.displayName);
        expect(view.value().mentions).toEqual([]);
      }
      expectSearch(view, queries[1]!);
      view.key("Enter");
      const person = results[1]!.users[0]!;
      view.expectValue(`@${person.displayName} `, [
        mention(person.profileId, 0, person.displayName.length + 1),
      ]);
      expect(view.send).not.toHaveBeenCalled();
    });

    it("fences late searches when restoring a cached query and clears snapshots on owner change", async () => {
      const view = composerFixture(kind);
      await view.search("@A");
      const response = view.defer();
      await view.search("@B");
      view.edit("@A");
      await response({ users: [], truncated: false });
      expect(view.options()).toHaveLength(2);
      expect(view.request).toHaveBeenCalledTimes(2);
      view.replaceOwner();
      await view.search("@A");
      expect(view.request).toHaveBeenCalledTimes(3);
    });
  }

  it.each(kind === "new-session" ? ["first identical label", "edited token"] : ["edited token"])(
    "reconciles recipients after deleting %s",
    (target) => {
      const first = target === "first identical label";
      const view = composerFixture(
        kind,
        first ? "@Alex @Alex" : "@Alex",
        first ? [mention("first-alex"), mention("second-alex", 6, 11)] : [mention("alex")],
      );
      const expected = first ? [mention("second-alex")] : [];
      view.edit(first ? "@Alex" : "@Alx", {
        start: first ? 0 : 3,
        end: first ? 6 : 4,
        inputType: first ? "deleteContentBackward" : "deleteContentForward",
        data: null,
      });
      expect(view.value().mentions).toEqual(expected);
      if (expected.length === 0) {
        expect(view.container.textContent).not.toContain("Will notify");
        view.edit("@Alex", { start: 0, end: 4, inputType: "insertFromPaste" });
        expect(view.request).not.toHaveBeenCalled();
      }
      view.key("Enter");
      expect(view.send).toHaveBeenCalledWith({ draft: "@Alex", mentions: expected });
    },
  );

  if (kind === "new-session") {
    it.each([
      "`@Peter Steinberger",
      "```\n@Peter Steinberger",
      "~~~ts\n@Peter Steinberger",
      "    @Peter Steinberger",
      "> @Peter Steinberger",
      "/command @Peter Steinberger",
    ])("keeps %j as plain text", async (text) => {
      const view = composerFixture(kind);
      await view.search(text);
      expect(view.request).not.toHaveBeenCalled();
      expect(view.value().mentions).toEqual([]);
    });

    it("keeps a mention inside a closed multi-backtick code span as text", async () => {
      const view = composerFixture(kind);
      const text = "Example ``code @Peter Steinberger``";
      await view.search(text, { caret: text.length - 2 });
      expect(view.request).not.toHaveBeenCalled();
      expect(view.value().mentions).toEqual([]);
    });

    it("sends a full name without recipients when no person was selected", async () => {
      const draft = "@Peter Steinberger";
      const view = composerFixture(kind);
      await view.search("@Peter", { data: "@Peter" });
      await view.search(draft, { data: draft.slice("@Peter".length) });
      view.key("Enter", { isComposing: true });
      expect(view.value().mentions).toEqual([]);
      view.key("Escape");
      expect(view.query('[role="listbox"]')).toBeNull();
      expect(view.send).not.toHaveBeenCalled();
      expect(view.abort).not.toHaveBeenCalled();
      view.key("Enter");
      expect(view.send).toHaveBeenCalledWith({ draft, mentions: [] });
    });
  }
});

it.each(["𐐀ri", "Àri", "Ari"])(
  "replaces the remaining name %s on Tab and keeps the caret after the mention",
  async (word) => {
    const view = composerFixture("chat", `🌱 ${word}🌿 later`);
    const person = { profileId: "profile-iri", displayName: "𐐀ri", online: true };
    view.request.mockResolvedValue({ users: [person], truncated: false });

    await view.search(`🌱 @${word}🌿 later`, { start: 3, caret: 4, data: "@" });
    expect(view.key("Tab").defaultPrevented).toBe(true);
    await vi.advanceTimersByTimeAsync(0);

    view.expectValue("🌱 @𐐀ri 🌿 later", [mention(person.profileId, 3, 8)]);
    expect(view.query("textarea")).toMatchObject({ selectionStart: 9, selectionEnd: 9 });
  },
);

it("blocks unsupported sends until editing removes the selected mention binding", () => {
  const view = composerFixture("chat", "@Alex", [mention("alex")]);
  view.setUnsupported();
  view.key("Enter");
  expect(view.send).not.toHaveBeenCalled();
  expect(view.container.textContent).toContain("Human mentions are not available in this mode");
  view.edit("Alex", { start: 0, end: 1, caret: 0, inputType: "deleteContentForward", data: null });
  view.key("Enter");
  expect(view.send).toHaveBeenCalledWith({ draft: "Alex", mentions: [] });
});

it.each(["chat", "new-session"] as const)(
  "%s defaults ceiling invitations to read and preserves a selected level",
  async (kind) => {
    const view = composerFixture(kind, "", [], undefined, true);
    view.request.mockResolvedValue({
      users: [{ ...peter, inviteAccessOptions: ["read", "suggest"] }],
      truncated: false,
    });
    await view.search("@Peter");
    view.key("Enter");
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    expect(view.value().mentions).toEqual([
      { profileId: peter.profileId, start: 0, end: 18, access: "read" },
    ]);
    expect(view.container.textContent).toContain("Invite Peter Steinberger");
    view.query<HTMLButtonElement>(".chat-invite-access button")!.click();
    await vi.dynamicImportSettled();
    const options = Array.from(
      view.container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    );
    expect(options.map((option) => option.textContent?.trim())).toEqual([
      "Can read",
      "Can suggest",
    ]);
    options[1]!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(view.value().mentions[0]?.access).toBe("suggest");
    await view.search("@Peter Steinberger @Peter");
    view.key("Enter");
    expect(view.value().mentions.map((entry) => entry.access)).toEqual(["suggest", "suggest"]);
    view.key("Enter");
    expect(view.send).toHaveBeenCalledWith(view.value());
  },
);

it.each(["new-session"] as const)(
  "%s keeps recovered invitation grants visible and permits lowering without stale options",
  async (kind) => {
    const view = composerFixture(
      kind,
      "@Peter Steinberger ",
      [{ profileId: peter.profileId, start: 0, end: 18, access: "suggest" }],
      undefined,
      true,
    );
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    expect(view.container.textContent).toContain("Can suggest");
    view.replaceOwner();
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    expect(view.container.textContent).toContain("Can suggest");
    view.query<HTMLButtonElement>(".chat-invite-access button")!.click();
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    const options = Array.from(
      view.container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    );
    expect(options.map((option) => option.textContent?.trim())).toEqual([
      "Can read",
      "Can suggest",
    ]);
    options[0]!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(view.value().mentions[0]?.access).toBe("read");
  },
);

it.each([
  { advertised: true, user: peter },
  { advertised: false, user: { ...peter, inviteAccessOptions: ["read", "suggest"] } },
])(
  "keeps ordinary mentions unextended with advertisement=$advertised",
  async ({ advertised, user }) => {
    const view = composerFixture("chat", "", [], undefined, advertised);
    view.request.mockResolvedValue({ users: [user], truncated: false });
    await view.search("@Peter");
    view.key("Enter");
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    expect(view.query(".chat-invite-access")).toBeNull();
    expect(view.value().mentions).toEqual([{ profileId: peter.profileId, start: 0, end: 18 }]);
    view.key("Enter");
    expect(view.send).toHaveBeenCalledWith(view.value());
  },
);

it.each([true, false, undefined])(
  "offers an invitation only for a non-member (member evidence: %s)",
  async (member) => {
    const view = composerFixture("chat", "", [], undefined, true);
    view.setMembers(
      member === undefined ? undefined : member ? [{ identityId: peter.profileId }] : [],
    );
    view.request.mockResolvedValue({
      users: [{ ...peter, inviteAccessOptions: ["read", "suggest"] }],
      truncated: false,
    });
    await view.search("@Peter");
    view.key("Enter");
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    expect(Boolean(view.query(".chat-invite-access"))).toBe(member !== true);
    expect(view.value().mentions).toEqual([
      {
        profileId: peter.profileId,
        start: 0,
        end: 18,
        ...(member === true ? {} : { access: "read" }),
      },
    ]);
  },
);

it("normalizes a recovered invitation before an unchanged draft is submitted", async () => {
  const view = composerFixture(
    "chat",
    "@Peter Steinberger ",
    [{ profileId: peter.profileId, start: 0, end: 18, access: "send" }],
    undefined,
    true,
  );
  view.setMembers([{ identityId: peter.profileId }]);
  view.key("Enter");
  expect(view.send).toHaveBeenCalledWith({
    draft: "@Peter Steinberger ",
    mentions: [{ profileId: peter.profileId, start: 0, end: 18 }],
  });
});

it("invites a typed email from the picker and mentions their placeholder with send access", async () => {
  const view = composerFixture("chat", "", [], undefined, true, true);
  const dana = {
    profileId: "placeholder-dana",
    displayName: "dana@example.test",
    online: false,
    invitePending: true as const,
    inviteAccessOptions: ["read", "suggest", "send"] as const,
  };
  view.request.mockImplementation(async (_method: string, params?: unknown) =>
    (params as { query?: string } | undefined)?.query === "dana@example.test"
      ? {
          users: [{ ...dana, inviteAccessOptions: [...dana.inviteAccessOptions] }],
          truncated: false,
        }
      : people,
  );
  await view.search("Ask @dana@example.test");
  const options = Array.from(view.options(), (option) => option.textContent?.trim());
  expect(options).toHaveLength(2);
  expect(options.at(-1)).toBe("Invite someone new…");
  view.key("ArrowDown");
  view.key("Enter");
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.mocked(showMentionInviteDialog).mock.lastCall?.[0].email).toBe("dana@example.test");
  view.expectValue("Ask @dana@example.test ", [
    { profileId: "placeholder-dana", start: 4, end: 22, access: "send" },
  ]);
  view.edit("Ask @dana@example.test @", { data: "@" });
  await view.search("Ask @dana@example.test @Pe", { data: "Pe" });
  expect(view.request).toHaveBeenLastCalledWith(
    "users.mentionable",
    expect.objectContaining({ query: "Pe" }),
    { timeoutMs: 15_000 },
  );
});
