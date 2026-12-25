import { describe, expect, it } from "vitest";
import { parsePairingList } from "../../shared/node-list-parse.js";
import { renderPendingPairingRequestsTable } from "./pairing-render.js";

function render(pending: unknown[], tableWidth = 80, paired: unknown[] = []) {
  return renderPendingPairingRequestsTable({
    ...parsePairingList({ pending, paired }),
    now: 1000,
    tableWidth,
    theme: { heading: (text) => text, muted: (text) => text },
  }).table;
}

const request = (requestId: string, fields: Record<string, unknown> = {}) => ({
  requestId,
  nodeId: requestId,
  ...fields,
});

describe("cli/nodes-cli/pairing-render", () => {
  it("keeps a valid pending label after normalization", () => {
    const table = render([
      { requestId: "r1", nodeId: "n1", displayName: "Phone", remoteIp: "10.0.0.1", ts: 1 },
    ]);
    expect(table).toContain("Phone");
    expect(table).toContain("10.0.0.1");
  });

  it("shows each request's commands below the table with terminal-safe values", () => {
    const table = render([
      request("r1\u001b[2J\nnext", {
        commands: ["camera.snap", "camera.ptz.control\u001b[2J\nnext\u0007\u202e"],
      }),
      request("r2", { commands: ["system.run", null] }),
      request("empty", { commands: [] }),
    ]);
    expect(table.split("\n").slice(-2)).toEqual([
      "r1\\nnext: commands camera.snap, camera.ptz.control\\nnext",
      "r2: commands system.run",
    ]);
    expect(table).not.toContain("\u001b");
    expect(table).not.toContain("\u0007");
    expect(table).not.toContain("\u202e");
  });

  it("marks additions only when the corresponding approved list is known", () => {
    const table = render(
      [
        request("widened", { nodeId: "n1", commands: ["camera.snap", "camera.ptz.control"] }),
        request("first-command", { nodeId: "n2", commands: ["camera.snap"] }),
        request("legacy", { nodeId: "n3", commands: ["camera.snap"], caps: ["camera"] }),
        request("unpaired", { nodeId: "n4", commands: ["camera.snap"] }),
        request("pty", { commands: ["system.run"], caps: ["system", "system.run.pty.v1"] }),
      ],
      80,
      [
        { nodeId: "n1", commands: ["camera.snap"] },
        { nodeId: "n2", commands: [] },
        { nodeId: "n3" },
        { nodeId: "pty", commands: ["system.run"], caps: ["system"] },
      ],
    );
    expect(table.split("\n").slice(-6)).toEqual([
      "widened: commands camera.snap, camera.ptz.control (new)",
      "first-command: commands camera.snap (new)",
      "legacy: commands camera.snap",
      "unpaired: commands camera.snap",
      "pty: commands system.run",
      "pty: capabilities system.run.pty.v1 (new)",
    ]);
  });

  it.each([
    { label: "missing", commands: undefined },
    { label: "empty", commands: [] },
    { label: "malformed", commands: "system.run" },
  ])("keeps the existing table with $label commands", ({ commands }) => {
    const table = render([request("r1", { commands, ts: 1 })]);
    expect(table).toMatchInlineSnapshot(`
      "┌─────────┬────────────────────┬──────────┬────────────┬───────────────────────┐
      │ Request │ Node               │ IP       │ Requested  │ Approval scopes       │
      ├─────────┼────────────────────┼──────────┼────────────┼───────────────────────┤
      │ r1      │ r1                 │          │ just now   │ operator.pairing      │
      └─────────┴────────────────────┴──────────┴────────────┴───────────────────────┘"
    `);
  });

  it("shows recorded and legacy approval requirements", () => {
    const table = render(
      [
        request("recorded", { requiredApproveScopes: ["operator.pairing", "operator.write"] }),
        request("legacy", { commands: ["system.run"] }),
        request("default", {
          requiredApproveScopes: ["operator.pairing"],
          commands: ["system.run"],
        }),
        request("empty"),
      ],
      120,
    );
    expect(table).toContain("Approval scopes");
    expect(table).toContain("operator.pairing, operator.write");
    expect(table).toContain("operator.pairing, operator.admin");
    expect(table).toMatch(/empty.*operator.pairing/);
    expect(table).toMatch(/default.*operator.pairing, operator.admin/);
  });

  it("keeps untrusted scope text safe in a narrow terminal", () => {
    const table = render(
      [
        request("r1", {
          requiredApproveScopes: ["operator.admin\u001b[2J\nnext\u0007"],
        }),
        request("r2", { requiredApproveScopes: "invalid", commands: ["system.run"] }),
      ],
      70,
    );
    expect(table).toContain("Approval scopes");
    expect(table).toContain("operator.admin");
    expect(table).not.toContain("\u001b");
    expect(table).not.toContain("\u0007");
    expect(table.split("\n").every((line) => line.length <= 70)).toBe(true);
  });
});
