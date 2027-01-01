import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { formatMatrixCliCommandParts } from "./cli-shared.js";
import { resolveMatrixAuthContext } from "./matrix/client/config.js";
import type { CoreConfig } from "./types.js";

const cfg: CoreConfig = {
  channels: {
    matrix: {
      defaultAccount: "ops",
      accounts: {
        default: {
          homeserver: "https://default.example.invalid",
          accessToken: "synthetic-default",
        },
        ops: { homeserver: "https://ops.example.invalid", accessToken: "synthetic-ops" },
      },
    },
  },
};

function readAccount(command: string): string | undefined {
  const program = new Command();
  const status = program
    .command("matrix")
    .command("verify")
    .command("status")
    .option("--account <id>");
  program.parse(command.split(" ").slice(1), { from: "user" });
  return status.opts<{ account?: string }>().account;
}

describe("Matrix CLI account hints", () => {
  it.each(["default", "Default", " default ", "ops"])(
    "keeps the selected %j account when copied",
    (accountId) => {
      const command = formatMatrixCliCommandParts(["verify", "status"], accountId);
      expect(resolveMatrixAuthContext({ cfg, accountId: readAccount(command) }).accountId).toBe(
        accountId.trim().toLowerCase(),
      );
    },
  );

  it.each([undefined, "", "   ", "!!!"])(
    "leaves a missing or unusable account implicit: %j",
    (accountId) => {
      const command = formatMatrixCliCommandParts(["verify", "status"], accountId);
      expect(command).toBe("openclaw matrix verify status");
      expect(resolveMatrixAuthContext({ cfg, accountId: readAccount(command) }).accountId).toBe(
        "ops",
      );
    },
  );

  it("keeps the account option before the argument terminator", () => {
    expect(formatMatrixCliCommandParts(["verify", "status", "--", "literal"], "default")).toBe(
      "openclaw matrix verify status --account default -- literal",
    );
  });
});
