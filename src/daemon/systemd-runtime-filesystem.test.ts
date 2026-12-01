import { expect, it, vi } from "vitest";
import { decodeLegacyBusctlOutput } from "./systemd-busctl-legacy.js";
import { readSystemdNextLaunchProfile } from "./systemd-next-launch-profile.js";

vi.mock("./exec-file.js", () => ({
  execFileUtf8: async (cmd: string, args: string[]) => ({
    code: 0,
    termination: "exit",
    stdout:
      cmd === "/usr/bin/id"
        ? args[0] === "-gn"
          ? "service"
          : "999"
        : args.includes("passwd")
          ? "service:x:999:999::/srv:/bin/false"
          : "service:x:999:",
  }),
}));

const unit = {
  unitPath: "/unit",
  account: "service",
  executable: "/opt/node",
  programArguments: ["/opt/node"],
};
const ex = "a(sasasttttuii)";
const command = (path: string, pid: number) =>
  ex + ' 1 "' + path + '" 1 "' + path + '" 0 0 0 0 0 ' + pid + " 0 0";
function properties(overrides: Record<string, string>) {
  const values: Record<string, string> = {
    Version: 's "252.39"',
    Id: 's "test.service"',
    User: 's "service"',
    PrivateTmp: "b false",
    BindReadOnlyPaths: "a(ssbt) 0",
    ExecStartEx: command("/opt/node", 0),
    ExecStartPreEx: ex + " 0",
    MountFlags: "t 0",
    StandardInput: 's "null"',
    StandardOutput: 's "journal"',
    StandardError: 's "inherit"',
    ...overrides,
  };
  return vi.fn(async (_unit: string, _interface: string, fields: Record<string, string>) =>
    decodeLegacyBusctlOutput(
      Object.entries(fields)
        .map(([k, v]) => values[k] ?? v.slice(1))
        .join("\n"),
      Object.values(fields),
      false,
    ),
  );
}

it.each([false, true])(
  "uses the configured view after reload, independent of MainPID (PrivateTmp=%s)",
  async (priv) => {
    const read = properties({
      PrivateTmp: "b " + priv,
      ExecStartPreEx: priv
        ? command("/usr/bin/true", 0)
        : ex + ' 1 "/bin/sleep" 2 "/bin/sleep" "0.2" 0 0 0 0 0 0 0 0',
    });
    const verifyNoopPreStart = vi.fn(async () => true);
    const profile = await readSystemdNextLaunchProfile({ ...unit, verifyNoopPreStart }, read);
    expect(profile.kind).toBe(priv ? "private-tmp" : "shared");
    expect(verifyNoopPreStart).toHaveBeenCalledWith(
      expect.objectContaining({ uid: "999" }),
      priv ? "/usr/bin/true" : "/bin/sleep",
    );
    expect(read.mock.calls.flatMap((call) => Object.keys(call[2]))).not.toContain("MainPID");
    await expect(
      readSystemdNextLaunchProfile({ ...unit, verifyNoopPreStart: async () => false }, read),
    ).rejects.toThrow("next-start");
  },
);
it("requires an authenticated launcher for a runtime bind, not a substituted PID", async () => {
  const bound = {
    BindReadOnlyPaths: 'a(ssbt) 1 "/opt/bound" "/opt/node" false 16384',
    ControlGroup: 's "/system.slice/test.service"',
    MainPID: "u 52",
  };
  await expect(readSystemdNextLaunchProfile(unit, properties(bound))).rejects.toThrow(
    "authenticated launcher",
  );
  await expect(
    readSystemdNextLaunchProfile(
      unit,
      properties({ ...bound, ExecStartEx: command("/opt/node", 51) }),
    ),
  ).rejects.toThrow("authenticated launcher");
  await expect(
    readSystemdNextLaunchProfile(
      unit,
      properties({ ...bound, ExecStartEx: command("/opt/node", 52) }),
    ),
  ).resolves.toMatchObject({ kind: "verified-live", pid: 52 });
});
