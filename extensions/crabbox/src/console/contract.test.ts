import { describe, expect, it } from "vitest";
import { actions, consoleTools, describeAction } from "./catalog.js";
import { planCommand } from "./plan.js";

describe("Crabbox console contract", () => {
  it("advertises each path once without shadowing the session tool", () => {
    const paths = consoleTools.flatMap((tool) => tool.parameters.properties.action.enum);
    expect(consoleTools).toHaveLength(16);
    expect(consoleTools.some((tool) => tool.name === "crabbox")).toBe(false);
    expect(actions).toHaveLength(200);
    expect(new Set(paths).size).toBe(paths.length);
    for (const { action, tool, keys } of actions) {
      expect(paths).toContain(action);
      const schema = consoleTools.find((entry) => entry.name === tool)?.parameters;
      expect(schema?.additionalProperties).toBe(false);
      for (const key of keys) {
        expect(Object.hasOwn(schema?.properties ?? {}, key)).toBe(true);
      }
    }
  });

  it("distinguishes positional lease, run and job selectors", () => {
    expect(planCommand({ action: "extend", id: "third", by: "35m" }).argv).toEqual([
      "extend",
      "--by",
      "35m",
      "--json",
      "third",
    ]);
    expect(planCommand({ action: "history", id: "third", limit: 12 }).argv).toEqual([
      "history",
      "--lease",
      "third",
      "--limit",
      "12",
      "--json",
    ]);
    expect(planCommand({ action: "logs", runId: "run_2", tail: 55 }).argv).toEqual([
      "logs",
      "--id",
      "run_2",
      "--tail",
      "55",
      "--json",
    ]);
    expect(planCommand({ action: "job run", job: "test", dryRun: true }).argv).toEqual([
      "job",
      "run",
      "--dry-run",
      "test",
    ]);
    expect(describeAction("exec").required).toEqual(expect.arrayContaining(["id", "command"]));
  });

  it.each(["attach", "events", "logs", "receipt", "results"])(
    "requires a recorded run ID for %s and rejects the lease ID field",
    (action) => {
      expect(describeAction(action).required).toEqual(["runId"]);
      expect(() => planCommand({ action })).toThrow("Missing runId");
      expect(() => planCommand({ action, id: "lease_1" })).toThrow("Unsupported field");
      expect(planCommand({ action, runId: "run_2" }).argv.slice(0, 3)).toEqual([
        action,
        "--id",
        "run_2",
      ]);
    },
  );

  it("does not sync by default and keeps remote arguments literal", () => {
    const command = ["printf", "two words", "--", "$(false)"];
    expect(planCommand({ action: "run", command }).argv).toEqual([
      "run",
      "--no-sync",
      "--",
      ...command,
    ]);
    expect(planCommand({ action: "run", sync: true, keep: true, command }).argv).toEqual([
      "run",
      "--keep",
      "--",
      ...command,
    ]);
    expect(planCommand({ action: "exec", id: "a", command }).argv).toEqual([
      "exec",
      "--id",
      "a",
      "--",
      ...command,
    ]);
    expect(planCommand({ action: "warmup", keep: false }).argv).toContain("--keep=false");
  });

  it("distinguishes reads, handoffs and changes, including dry-run aliases", () => {
    for (const action of ["cleanup", "machine cleanup"]) {
      expect(planCommand({ action })).toMatchObject({
        access: "read",
        argv: [...action.split(" "), "--dry-run"],
      });
      expect(planCommand({ action, dryRun: false })).toMatchObject({
        access: "review",
        cleanup: true,
      });
    }
    expect(planCommand({ action: "list", args: ["--all"] }).access).toBe("review");
    expect(planCommand({ action: "ports", id: "a", publish: 8000 }).access).toBe("review");
    expect(planCommand({ action: "connect", id: "a" }).access).toBe("handoff");
    expect(planCommand({ action: "login" }).access).toBe("handoff");
  });

  it.each([
    { action: "constructor" },
    { action: "__proto__" },
    { action: "stop" },
    { action: "stop", id: "--all" },
    { action: "run", command: [""] },
    { action: "exec", command: ["echo"] },
    { action: "stop", id: "a", confirmed: true },
    { action: "list", provider: "--help" },
    { action: "list", args: ["--config=other"] },
    { action: "job run", job: "safe", args: ["-dry-run=false"] },
    { action: "list", args: ["--token", "example"] },
    { action: "cleanup", args: ["--dry-run=false"] },
    { action: "run", command: ["echo"], args: ["--shell"] },
    { action: "vnc", id: "a", args: ["--native-handoff"] },
    { action: "cp", id: "a", paths: ["one", "two"] },
    { action: "list", id: "a" },
    { action: "extend", id: "a", ttl: "5m", by: "5m" },
    { action: "history", limit: 0 },
    { action: "history", limit: 1001 },
  ])("rejects malformed or conflicting $action input", (input) => {
    expect(() => planCommand(input)).toThrow();
  });
});
