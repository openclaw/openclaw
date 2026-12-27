import { expect, it } from "vitest";
import { ClientCredentialBusyError } from "../infra/client-credential-store.js";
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

it("shows only the safe recovery steps when the state owner cannot be confirmed", () => {
  const cause = new GatewayStateOwnerContentionError(
    "/synthetic/openclaw.sqlite",
    undefined,
    "Recovery steps.",
    { pid: 42, role: "gateway" },
    "unconfirmed",
  );
  expect(
    formatCliFailureLines({
      title: "The CLI command failed.",
      error: new Error("wrapped", { cause }),
      env: {},
    }),
  ).toEqual([
    "[openclaw] The CLI command failed.",
    "[openclaw] Reason: OpenClaw state database is busy at /synthetic/openclaw.sqlite. Recovery steps.",
  ]);
});

it("preserves local credential contention without suggesting credential repair", () => {
  const error = new ClientCredentialBusyError(
    "Client credentials are busy; retry after the current owner finishes.",
  );
  expect(formatCliFailureLines({ title: "The CLI command failed.", error, env: {} })).toEqual([
    "[openclaw] The CLI command failed.",
    "[openclaw] Another OpenClaw process is using the local client credentials. Wait for it to finish before trying again.",
  ]);
});
