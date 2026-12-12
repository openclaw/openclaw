/* @vitest-environment jsdom */
import { createSignal, flush } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionParticipant } from "../../../../../packages/gateway-protocol/src/schema/session-participant.js";
import { i18n } from "../../../i18n/index.ts";
import { cleanupSolid, mountSolid } from "../../../test-helpers/mount-solid.ts";
import { stubTargetRetainingObserver } from "../../../test-helpers/resize-observer.ts";
import { ChatDetailsPeople } from "./chat-details-people-list.tsx";
import { ChatDetailsPeopleSummary } from "./chat-details-people.tsx";
import { projectChatSessionToolGrants } from "./chat-session-tool-grants-data.ts";
import "../../../styles.css";

beforeEach(async () => {
  await i18n.setLocale("en");
  // JSDOM has no geometry. Overflow/resize behavior belongs to the browser test.
  stubTargetRetainingObserver("ResizeObserver");
});
afterEach(() => {
  cleanupSolid();
  vi.unstubAllGlobals();
});

it("keeps same-name identities distinct, marks only the owner and retains focused activity links on updates", () => {
  const owner: SessionParticipant = { identity: { type: "profile", id: "alex" }, label: "Alex" };
  const remote: SessionParticipant = {
    identity: { type: "remote", pluginId: "chat", domain: "team", idKind: "user", id: "alex" },
    label: "Alex",
  };
  const [people, setPeople] = createSignal([owner, remote, owner]);
  const navigate = vi.fn();
  const view = mountSolid(() => (
    <>
      <ChatDetailsPeopleSummary people={people()} expanded={false} />
      <ChatDetailsPeople
        people={people()}
        ownerIdentity={owner.identity}
        personActivity={{ basePath: "", navigate }}
      />
    </>
  ));
  expect(view.getByText("People: 2.")).toBeDefined();
  expect(view.queryByText("2 participants")).toBeNull();
  expect(view.getAllByRole("listitem")).toHaveLength(2);
  expect(view.getAllByText("Owner")).toHaveLength(1);
  const link = view.getByRole("link", { name: "Alex Owner" });
  link.focus();
  setPeople([{ ...owner, label: "Alex Rivera" }, remote]);
  flush();
  expect(document.activeElement).toBe(link);
  expect(view.getByRole("link", { name: "Alex Rivera Owner" })).toBe(link);
  link.click();
  expect(navigate).toHaveBeenCalledExactlyOnceWith("alex", "Alex Rivera");
  expect(view.container.querySelector("[data-viewer-id]")).toBeNull();
});

it("shows the collapsed total only when people exceed the three preview slots", () => {
  const people: SessionParticipant[] = Array.from({ length: 8 }, (_, index) => ({
    identity: { type: "profile", id: `person-${index}` },
    label: `Person ${index}`,
  }));
  const [expanded, setExpanded] = createSignal(false);
  const [available, setAvailable] = createSignal(people);
  const view = mountSolid(() => (
    <ChatDetailsPeopleSummary people={available()} expanded={expanded()} />
  ));
  expect(view.getByText("People: 8.")).toBeDefined();
  expect(view.getByText("8")).toBeDefined();
  expect(view.getByText("+6")).toBeDefined();
  expect(view.container.querySelectorAll(".chat-details-people__preview-avatar")).toHaveLength(2);
  expect(view.container.querySelector("a, button")).toBeNull();
  setExpanded(true);
  flush();
  expect(view.queryByText("8")).toBeNull();
  expect(view.queryByText("+6")).toBeNull();
  setAvailable(people.slice(0, 3));
  flush();
  expect(view.queryByText("3")).toBeNull();
  setExpanded(false);
  flush();
  expect(view.container.querySelector(".chat-details-people__overflow")).toBeNull();
  expect(view.container.querySelector(".chat-details-people__count")).toBeNull();
  expect(view.container.querySelectorAll(".chat-details-people__preview-avatar")).toHaveLength(3);
});

it("omits count metadata for a partial People list", () => {
  const people: SessionParticipant[] = Array.from({ length: 4 }, (_, index) => ({
    identity: { type: "profile", id: `person-${index}` },
    label: `Person ${index}`,
  }));
  const [partial, setPartial] = createSignal(true);
  const view = mountSolid(() => (
    <ChatDetailsPeopleSummary people={people} expanded={false} partial={partial()} />
  ));
  expect(view.queryByText("People: 4.")).toBeNull();
  expect(view.container.querySelector(".chat-details-people__count")).toBeNull();
  setPartial(false);
  flush();
  expect(view.getByText("4")).toBeDefined();
  expect(view.getByText("People: 4.")).toBeDefined();
});

it("lists each participant's session grants with their grantor and a Revoke action", () => {
  const owner: SessionParticipant = { identity: { type: "profile", id: "alex" }, label: "Alex" };
  const carol: SessionParticipant = { identity: { type: "profile", id: "carol" }, label: "Carol" };
  const grants = projectChatSessionToolGrants({
    sessionKey: "agent:main:shared",
    owner: { type: "human", id: "alex", label: "Alex" },
    members: [{ identityId: "carol", addedAt: 1, access: "send" }],
    identities: [{ type: "human", id: "carol", label: "Carol" }],
    role: "owner",
    allowedVisibilities: ["shared"],
    toolGrants: [
      { identityId: "carol", tool: "write", grantedBy: "alex", grantedAt: 2, actions: ["revoke"] },
      { identityId: "carol", tool: "exec", grantedBy: "alex", grantedAt: 3, actions: [] },
    ],
  });
  const revoke = vi.fn();
  const [disabledReason, setDisabledReason] = createSignal<string | undefined>();
  const view = mountSolid(() => (
    <ChatDetailsPeople
      people={[owner, carol]}
      ownerIdentity={owner.identity}
      toolGrants={grants}
      revokeToolGrantDisabledReason={disabledReason()}
      onRevokeToolGrant={revoke}
    />
  ));
  expect(view.getAllByText("Allowed for this session")).toHaveLength(1);
  const rows = [...view.container.querySelectorAll(".chat-session-tool-grants__grant")];
  expect(rows.map((row) => row.textContent)).toEqual([
    "execallowed by Alex",
    "writeallowed by AlexRevoke",
  ]);
  view.getByRole("button", { name: "Revoke write for Carol" }).click();
  expect(revoke).toHaveBeenCalledExactlyOnceWith("carol", "write");
  setDisabledReason("Reconnect to change access.");
  flush();
  expect(
    view.getByRole<HTMLButtonElement>("button", { name: "Revoke write for Carol" }).disabled,
  ).toBe(true);
});

it("shows no grant section or Revoke action without grants or a revoke owner", () => {
  const carol: SessionParticipant = { identity: { type: "profile", id: "carol" }, label: "Carol" };
  const view = mountSolid(() => (
    <ChatDetailsPeople
      people={[carol]}
      toolGrants={
        new Map([
          [
            "carol",
            [{ tool: "write", grantedBy: "Alex", grantedAt: 1, revocable: true, permanent: true }],
          ],
        ])
      }
    />
  ));
  expect(view.getByText("Allowed for this session")).toBeDefined();
  expect(view.queryByRole("button")).toBeNull();
  cleanupSolid();
  const empty = mountSolid(() => <ChatDetailsPeople people={[carol]} toolGrants={new Map()} />);
  expect(empty.queryByText("Allowed for this session")).toBeNull();
});

it("offers making a participant's grants permanent only for grants that allow it", () => {
  const carol: SessionParticipant = { identity: { type: "profile", id: "carol" }, label: "Carol" };
  const result = (actions: ("revoke" | "makePermanent")[]) =>
    projectChatSessionToolGrants({
      sessionKey: "agent:main:shared",
      members: [{ identityId: "carol", addedAt: 1, access: "send" }],
      identities: [{ type: "human", id: "carol", label: "Carol" }],
      role: "owner",
      allowedVisibilities: ["shared"],
      toolGrants: [
        { identityId: "carol", tool: "write", grantedBy: "alex", grantedAt: 2, actions },
        { identityId: "carol", tool: "exec", grantedBy: "alex", grantedAt: 3, actions },
      ],
    });
  const clear = vi.fn(async () => true);
  const [grants, setGrants] = createSignal(result(["revoke"]));
  const [canClear, setCanClear] = createSignal(true);
  const view = mountSolid(() => (
    <ChatDetailsPeople
      people={[carol]}
      toolGrants={grants()}
      onClearToolGrants={canClear() ? clear : undefined}
    />
  ));
  const label = "Make Carol’s session tools permanent with a role";
  expect(view.queryByRole("button", { name: label })).toBeNull();
  setGrants(result(["revoke", "makePermanent"]));
  flush();
  expect(view.getByRole("button", { name: label })).toBeDefined();
  setCanClear(false);
  flush();
  expect(view.queryByRole("button", { name: label })).toBeNull();
  expect(clear).not.toHaveBeenCalled();
});
