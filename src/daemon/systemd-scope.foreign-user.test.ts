import fs from "node:fs/promises";
import os from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { findInstalledSystemdGatewayScope } from "./systemd-scope.js";
import { assertSystemdServiceAccount } from "./systemd-service-identity.js";

const HOME = "/tmp/openclaw-test-caller";
const CALLER = "test-caller";
const UNIT = "openclaw-gateway.service";
const UNIT_PATH = `/etc/systemd/system/${UNIT}`;
const ARGV = ["/usr/bin/openclaw", "gateway"];
const readCommand = vi.hoisted(() =>
  vi.fn<typeof import("./systemd-service-files.js").readSystemdServiceExecStart>(),
);

// mock-isolation: Discovery must not enumerate the host's real system services.
vi.mock("./inspect.js", () => ({ findSystemGatewayServices: async () => [] }));
vi.mock("./systemd-service-files.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./systemd-service-files.js")>()),
  readSystemdServiceExecStart: readCommand,
}));

afterEach(() => vi.restoreAllMocks());

// Discovery keeps reporting a canonical system unit that another account runs: update admission
// refuses it from the strict read, and status shows it as diagnostic-only instead of borrowing it.
it.each([
  { serviceUser: "test-other", selected: { scope: "system", unitName: UNIT, unitPath: UNIT_PATH } },
  { serviceUser: CALLER, selected: { scope: "system", unitName: UNIT, unitPath: UNIT_PATH } },
])(
  "keeps the canonical system unit visible for User=$serviceUser",
  async ({ serviceUser, selected }) => {
    vi.spyOn(os, "userInfo").mockReturnValue({
      username: CALLER,
      uid: 2001,
      gid: 2001,
      homedir: HOME,
      shell: "/bin/sh",
    });
    const missing = (file: unknown) => Object.assign(new Error(String(file)), { code: "ENOENT" });
    vi.spyOn(fs, "access").mockImplementation(async (file) => {
      if (file !== UNIT_PATH) {
        throw missing(file);
      }
    });
    vi.spyOn(fs, "readFile").mockImplementation(async (file) => {
      if (file !== UNIT_PATH) {
        throw missing(file);
      }
      return `[Service]\nUser=${serviceUser}\nExecStart=${ARGV.join(" ")}\n`;
    });
    readCommand.mockReset().mockImplementation(async (_env, opts) => {
      if (opts?.systemdReadTarget?.unitPath !== UNIT_PATH) {
        throw new Error("unexpected systemd command fixture");
      }
      if (opts.requireEffective) {
        assertSystemdServiceAccount(serviceUser, () => ({
          unitName: UNIT,
          unitPath: UNIT_PATH,
          serviceUser,
          programArguments: ARGV,
          workingDirectory: HOME,
        }));
      }
      return { programArguments: ARGV, workingDirectory: HOME, sourcePath: UNIT_PATH };
    });

    await expect(findInstalledSystemdGatewayScope({ HOME })).resolves.toEqual(selected);
  },
  15_000,
);
