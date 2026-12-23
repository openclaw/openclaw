import { expect, it } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import type { GatewayOperatorRoleDefinition } from "../../config/types.gateway.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { roleChangeLosesAccess } from "../operator-role-policy.js";

const role = (
  sessions: GatewayOperatorRoleDefinition["sessions"],
  scopes: GatewayOperatorRoleDefinition["scopes"] = ["operator.read", "operator.write"],
): GatewayOperatorRoleDefinition => ({ agents: ["main"], scopes, sessions });

const cfg: OpenClawConfig = {
  gateway: {
    roles: {
      default: "viewer",
      assignments: { byGithubLogin: { carol: "writer" } },
      definitions: {
        none: role({ others: "none" }),
        viewer: role({ others: "view" }),
        writer: role({ others: "write" }),
        invitedSend: role({ others: "invited", maxInvitedAccess: "send" }),
        invitedRead: role({ others: "invited", maxInvitedAccess: "read" }),
        invitedUncapped: role({ others: "invited" }),
        invitedSendExec: role({
          others: "invited",
          maxInvitedAccess: "send",
          invitedTools: ["read", "exec"],
        }),
        reader: role({ others: "view" }, ["operator.read"]),
        viewerSend: role({ others: "view", maxInvitedAccess: "send" }),
        viewerRead: role({ others: "view", maxInvitedAccess: "read" }),
        sandboxedReader: { ...role({ others: "view" }, ["operator.read"]), sandbox: "required" },
        limitedReader: {
          ...role({ others: "view" }, ["operator.read"]),
          modelPolicy: { allow: ["small"] },
        },
      },
    },
  },
};
const loses = (previousRole: string | null, newRole: string | null, githubLogin?: string) =>
  roleChangeLosesAccess(
    cfg,
    { profileId: "carol-profile", previousRole, role: newRole },
    { githubLogin: githubLogin ?? null },
  );

it.each([
  ["none", "viewer", false],
  ["viewer", "writer", false],
  ["invitedRead", "invitedSend", false],
  ["invitedSend", "writer", false],
  ["invitedSend", "invitedSendExec", false],
  ["invitedSend", "invitedUncapped", false],
  ["invitedUncapped", "invitedRead", true],
  ["invitedUncapped", "invitedSend", true],
  ["viewer", "viewer", false],
  ["viewer", "none", true],
  ["invitedSend", "invitedRead", true],
  ["invitedSend", "viewer", true],
  ["viewer", "reader", true],
  ["invitedSend", "viewerSend", false],
  ["viewerSend", "writer", false],
  ["viewerSend", "viewer", true],
  ["viewerSend", "invitedSend", true],
  ["viewerSend", "viewerRead", true],
  ["viewer", "viewerSend", true],
])("%s -> %s loses access: %s", (previousRole, newRole, expected) => {
  expect(loses(previousRole, newRole)).toBe(expected);
});

it("compares a running automation's own access instead of the person's old role", () => {
  const losesStarted = (scopes: string[], policy: GatewayOperatorRoleDefinition, newRole: string) =>
    roleChangeLosesAccess(
      cfg,
      { profileId: "carol-profile", previousRole: "writer", role: newRole },
      undefined,
      undefined,
      createTestOperatorAuthority({
        profileId: "carol-profile",
        scopes,
        readCurrentRoleFacts: () => ({ assignedRole: "writer", policy }),
      }),
    );
  const viewer = role({ others: "view" });
  expect(losesStarted(["operator.read"], viewer, "reader")).toBe(false);
  expect(losesStarted(["operator.write"], viewer, "reader")).toBe(true);
  expect(losesStarted(["operator.read"], role({ others: "write" }), "reader")).toBe(true);
  expect(losesStarted(["operator.read"], { ...viewer, agents: "*" }, "reader")).toBe(true);
  expect(losesStarted(["operator.read"], viewer, "sandboxedReader")).toBe(true);
  expect(losesStarted(["operator.read"], viewer, "limitedReader")).toBe(true);
  expect(
    losesStarted(["operator.read"], { ...viewer, sandbox: "required" }, "sandboxedReader"),
  ).toBe(false);
});

it("compares the effective role, including a GitHub-login assignment", () => {
  expect(loses(null, "viewer", "carol")).toBe(true);
  expect(loses("writer", null, "carol")).toBe(false);
});

it("compares both sides of membership enforcement, including unchanged assignments", () => {
  const catalog = {
    gateway: {
      roles: {
        definitions: {
          reader: role({ others: "view" }, ["operator.read"]),
          admin: { scopes: ["operator.admin"], agents: "*", sessions: { others: "write" } },
        },
      },
    },
  } satisfies OpenClawConfig;
  const transition = (previousRole: string | null, nextRole: string, before = false) =>
    roleChangeLosesAccess(
      catalog,
      { profileId: "member", previousRole, role: nextRole },
      undefined,
      { before, after: true },
    );
  expect(transition(null, "reader")).toBe(true);
  expect(transition("reader", "reader")).toBe(true);
  expect(transition("reader", "reader", true)).toBe(false);
  expect(transition(null, "admin")).toBe(false);
  expect(transition("missing", "admin", true)).toBe(false);
});
