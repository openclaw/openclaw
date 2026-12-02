import { expect, it } from "vitest";
import { GatewayStateOwnerContentionError } from "../infra/gateway-state-owner.js";
import { StartupMaintenanceRequiredError } from "../infra/startup-maintenance-required.js";
import { DoctorUnreadableStateDatabaseError } from "../infra/state-repair-message.js";
import { OpenClawDatabaseSchemaPreflightError } from "../state/openclaw-database-preflight.messages.js";
import { formatCliFailureLines, formatCliJsonFailure } from "./failure-output.js";

it("preserves a worker migration refusal and its recovery command", () => {
  const cause = new StartupMaintenanceRequiredError(
    "state-migrations",
    "this CLI is 2026.10.8 but the Gateway service runs 2026.10.3 from /old; run openclaw update (or the CLI from /old)",
  );
  const error = new Error("config health failed", { cause });
  expect(formatCliFailureLines({ title: "Command failed", error, env: {} })).toEqual([
    "[openclaw] Command failed",
    `[openclaw] Reason: ${cause.message}`,
  ]);
  expect(formatCliJsonFailure(error, { env: {} })).toEqual({
    ok: false,
    error: {
      type: "cli_error",
      code: "gateway.maintenance_required",
      kind: "state-migrations",
      message: cause.message,
      maintenance: { version: 1, direction: "unknown", stores: [], action: "diagnostics" },
    },
  });
});

it("prioritizes a nested newer schema over repairable maintenance in JSON", () => {
  const newer = new OpenClawDatabaseSchemaPreflightError([
    { kind: "agent", path: "/state/agent.sqlite", foundVersion: 999, supportedVersion: 44 },
  ]);
  const error = new AggregateError(
    [
      new StartupMaintenanceRequiredError("state-migrations", "Run openclaw doctor --fix."),
      new Error("worker failed", { cause: newer }),
    ],
    "Startup failed",
  );
  expect(formatCliJsonFailure(error, { env: {} })).toEqual({
    ok: false,
    error: {
      type: "cli_error",
      code: "gateway.maintenance_required",
      kind: "newer-schema",
      message: newer.message,
      maintenance: {
        version: 1,
        direction: "newer",
        stores: [{ kind: "agent", foundVersion: 999, supportedVersion: 44 }],
        action: "upgrade",
      },
    },
  });
});

it("does not classify a maintenance lookalike message as a typed refusal", () => {
  const error = new Error("gateway.maintenance_required: Run openclaw doctor --fix.");
  expect(formatCliJsonFailure(error, { env: {} })).toEqual({
    ok: false,
    error: { type: "cli_error", message: error.message },
  });
});

it("redacts wrapped maintenance JSON without changing the original diagnostic", () => {
  const token = "sk-abcdefghijklmnopqrstuv";
  const message = `Offline migration required. Authorization: Bearer ${token}`;
  const maintenance = new StartupMaintenanceRequiredError("state-migrations", message);
  const output = formatCliJsonFailure(new Error("worker failed", { cause: maintenance }));

  expect(output.error).toMatchObject({
    type: "cli_error",
    code: "gateway.maintenance_required",
    kind: "state-migrations",
    message: expect.stringContaining("Offline migration required. Authorization: Bearer"),
  });
  expect(JSON.stringify(output)).not.toContain(token);
  expect(maintenance.message).toBe(message);
});

it.each([
  new DoctorUnreadableStateDatabaseError("/state/openclaw.sqlite", "corrupt", {
    cause: Object.assign(new Error("malformed"), { errcode: 11 }),
  }),
  new OpenClawDatabaseSchemaPreflightError([
    { kind: "state", path: "/state/openclaw.sqlite", foundVersion: 20, supportedVersion: 19 },
  ]),
])("preserves the manual recovery when Doctor cannot repair $name", (error) => {
  const output = formatCliFailureLines({ title: "Command failed", error, env: {} }).join("\n");
  expect(output).toContain("restore");
  expect(output).toContain("backup");
  expect(output).not.toContain("For help, run `openclaw doctor`");
});

it.each(["nested", "message-only"])(
  "preserves %s contention output and classifies the Doctor hint by error identity",
  (kind) => {
    const cause = new GatewayStateOwnerContentionError("/synthetic/openclaw.sqlite");
    const error =
      kind === "nested"
        ? new AggregateError(
            [new Error(`Task registry restore failed: ${cause.message}`, { cause })],
            cause.message,
          )
        : new Error(cause.message);
    expect(formatCliJsonFailure(error, { env: {} })).toEqual({
      ok: false,
      error: { type: "cli_error", message: error.message },
    });
    expect(formatCliFailureLines({ title: "The CLI command failed.", error, env: {} })).toEqual([
      "[openclaw] The CLI command failed.",
      kind === "nested"
        ? "[openclaw] Another OpenClaw process is using your data. Wait for it to finish before trying again."
        : "[openclaw] For help, run `openclaw doctor`.",
    ]);
    expect(error.message).toContain("Wait for the other OpenClaw process to finish, then retry.");
  },
);
