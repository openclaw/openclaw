import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  isApprovedDocsShellCommand,
  resolveExecApprovalFloor,
} from "./bash-tools.exec-approval-floor.js";

describe("resolveExecApprovalFloor", () => {
  it("clamps security and ask to the approval store floor", async () => {
    const floor = await resolveExecApprovalFloor({
      agentId: "main",
      host: "gateway",
      security: "full",
      ask: "off",
      execApprovals: {
        version: 1,
        agents: { main: { security: "allowlist", ask: "on-miss" } },
      },
    });
    expect(floor).toMatchObject({ security: "allowlist", hostAsk: "on-miss", ask: "on-miss" });
    expect(floor.bypassApprovals).toBe(false);
  });

  it("skips the store for explicit Full access and unplaced sandbox", async () => {
    const execApprovals = { version: 1, defaults: { security: "deny" } } as const;
    const full = await resolveExecApprovalFloor({
      host: "gateway",
      security: "full",
      ask: "off",
      bypassHostApprovalFloors: true,
      execApprovals,
    });
    expect(full).toMatchObject({ security: "full", ask: "off", bypassApprovals: true });
    expect(full.approvalPolicy).toBeUndefined();
    const sandbox = await resolveExecApprovalFloor({
      host: "sandbox",
      security: "allowlist",
      ask: "off",
      execApprovals,
    });
    expect(sandbox).toMatchObject({ security: "allowlist", ask: "off" });
    expect(sandbox.approvalPolicy).toBeUndefined();
  });

  it("only bypasses elevated execution when both policies allow full access", async () => {
    const allowed = await resolveExecApprovalFloor({
      host: "gateway",
      security: "full",
      ask: "off",
      elevatedFull: true,
      execApprovals: { version: 1 },
    });
    expect(allowed.bypassApprovals).toBe(true);
    const floored = await resolveExecApprovalFloor({
      host: "gateway",
      security: "full",
      ask: "off",
      elevatedFull: true,
      execApprovals: { version: 1, defaults: { ask: "always" } },
    });
    expect(floored).toMatchObject({ hostAsk: "always", ask: "always", bypassApprovals: false });
  });
});

describe("isApprovedDocsShellCommand", () => {
  it("matches an approved docs lookup and misses other commands", async () => {
    const docsPath = "/opt/openclaw/docs";
    await expect(
      isApprovedDocsShellCommand({ allowlist: [{ pattern: "cat" }], docsPath, cwd: "/workspace" }),
    ).resolves.toBe(true);
    await expect(
      isApprovedDocsShellCommand({ allowlist: [{ pattern: "ls" }], docsPath, cwd: "/workspace" }),
    ).resolves.toBe(false);
    await expect(
      isApprovedDocsShellCommand({ allowlist: [], docsPath, cwd: "/workspace" }),
    ).resolves.toBe(false);
  });

  it("does not promote an exact approval for only the marker or one page", async () => {
    const docsPath = "/opt/openclaw/docs";
    const exact = (commandText: string) => [
      {
        pattern: `=command:${createHash("sha256").update(commandText).digest("hex").slice(0, 16)}`,
        source: "allow-always" as const,
      },
    ];
    await expect(
      isApprovedDocsShellCommand({
        allowlist: exact(`cat '${docsPath}/docs.json'`),
        docsPath,
        cwd: "/workspace",
      }),
    ).resolves.toBe(false);
    await expect(
      isApprovedDocsShellCommand({
        allowlist: exact(`cat '${docsPath}/gateway/configuration.md'`),
        docsPath,
        cwd: "/workspace",
      }),
    ).resolves.toBe(false);
  });
});
