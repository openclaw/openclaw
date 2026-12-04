import path from "node:path";
import { ProcSafeError } from "@openclaw/proc-safe/errors";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { readCommand, dead, spawn } = vi.hoisted(() => ({
  readCommand: vi.fn(),
  dead: vi.fn(),
  spawn: vi.fn(),
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: spawn,
}));
vi.mock("@openclaw/proc-safe/inspect", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openclaw/proc-safe/inspect")>()),
  readProcessCommand: readCommand,
}));
vi.mock("../../logging/subsystem.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../logging/subsystem.js")>()),
  createSubsystemLogger: () => ({ debug: vi.fn() }),
}));
vi.mock("../../shared/pid-alive.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../shared/pid-alive.js")>()),
  isPidDefinitelyDead: dead,
}));
import { readDarwinProcessCommand } from "./darwin-process-command.js";

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;

afterEach(() => {
  Object.defineProperty(process, "platform", platformDescriptor);
});

beforeEach(() => {
  dead.mockReset().mockReturnValue(false);
  spawn.mockReset().mockReturnValue({ status: 1, stdout: "" });
  readCommand.mockReset().mockImplementation(() => {
    throw new ProcSafeError("access-denied", "Process arguments denied");
  });
});

it.each([
  { argv: ["node", "/app with spaces/openclaw.mjs", "", "doctor"], serviceMarker: undefined },
  { argv: ["openclaw-gateway", "", "", ""], serviceMarker: "" },
  { argv: ["node", "dist/index.js"], serviceMarker: "openclaw" },
  // Helpers the Gateway starts inherit its marker; only a JS runtime reports it, as on Linux.
  {
    executable: "/opt/homebrew/bin/op",
    argv: ["op", "daemon"],
    serviceMarker: "openclaw",
    inherited: true,
  },
])("preserves exact argv $argv and selects only the service marker", (row) => {
  const { argv, serviceMarker, executable = "/runtime path/node" } = row;
  readCommand.mockReturnValue({
    executable,
    argv: Object.freeze(argv),
    environment: serviceMarker === undefined ? {} : { OPENCLAW_SERVICE_MARKER: serviceMarker },
  });
  expect(readDarwinProcessCommand(12, "same")).toEqual({
    argv,
    executable,
    ...(serviceMarker === undefined || "inherited" in row ? {} : { serviceMarker }),
  });
  expect(readCommand).toHaveBeenCalledExactlyOnceWith(12, {
    environmentKeys: ["OPENCLAW_SERVICE_MARKER"],
  });
});

it.each(
  [
    ...["node", "bun", "tsx"].flatMap((family) =>
      ["image", "argv", "both"].map((identity) => ({
        name: `${family} in ${identity}`,
        executable: identity === "argv" ? "/bin/ordinary" : `/runtime/${family}`,
        argv0: identity === "image" ? "ordinary" : `/runtime/${family}`,
        isRuntime: true,
      })),
    ),
    { name: "shell", executable: "/bin/zsh", argv0: "/bin/zsh", isRuntime: false },
  ].flatMap((profile) =>
    [
      { name: "plain", tail: ["app.js", "--check"] },
      {
        name: "exact",
        tail: ["", "/app with spaces/script.mjs", '"quoted"', "line\nbreak", "雪🦊"],
      },
    ].flatMap((args) =>
      [false, true].map((serviceMarker) => ({
        name: `${profile.name} ${args.name} marker=${serviceMarker}`,
        profile,
        tail: args.tail,
        serviceMarker,
      })),
    ),
  ),
)("reads exact argv without environment for $name", ({ profile, tail, serviceMarker }) => {
  const argv = Object.freeze([profile.argv0, ...tail]);
  const command = Object.freeze({
    executable: profile.executable,
    argv,
    environment: Object.freeze({}),
  });
  const before = structuredClone(command);
  readCommand.mockImplementation(
    (_pid: number, options?: { environmentKeys?: readonly string[] }) => {
      if (options?.environmentKeys?.length) {
        throw new ProcSafeError("incomplete", "unterminated Darwin environment");
      }
      return command;
    },
  );

  const result = serviceMarker
    ? readDarwinProcessCommand(12, "same")
    : readDarwinProcessCommand(12, "same", { serviceMarker: false });

  expect(result).toEqual({
    argv: [profile.argv0, ...tail],
    executable: profile.executable,
    ...(serviceMarker && profile.isRuntime ? { serviceMarkerUnavailable: true } : {}),
  });
  expect(readCommand.mock.calls).toEqual(
    serviceMarker ? [[12, { environmentKeys: ["OPENCLAW_SERVICE_MARKER"] }], [12]] : [[12]],
  );
  expect(command).toEqual(before);
  expect(spawn).not.toHaveBeenCalled();
  expect(dead).not.toHaveBeenCalled();
});

it("returns no command for proven absence", () => {
  readCommand.mockReturnValue(null);
  expect(readDarwinProcessCommand(12, "same")).toBeUndefined();
});

it.each([
  { owner: "same", exited: false, outcome: "uncertain" },
  { owner: "unknown", exited: false, outcome: "uncertain" },
  { owner: undefined, exited: false, outcome: "uncertain" },
  { owner: "different", exited: false, outcome: "foreign" },
  { owner: "different", exited: true, outcome: "gone" },
] as const)("classifies unreadable PID as $outcome ($owner)", ({ owner, exited, outcome }) => {
  dead.mockReturnValue(exited);
  const inspect = () => readDarwinProcessCommand(12, owner);
  if (outcome === "uncertain") {
    expect(inspect).toThrow("Could not classify PID 12: cannot inspect Darwin arguments");
  } else {
    expect(inspect()).toEqual(
      outcome === "gone" ? undefined : { owner: "different", argvUnavailable: true },
    );
  }
});

it.each(["layout-mismatch", "incomplete", "helper-unavailable"] as const)(
  "does not turn %s into foreign ownership or absence",
  (code) => {
    const error = new ProcSafeError(code, "Inspection unavailable");
    readCommand.mockImplementation(() => {
      throw error;
    });
    dead.mockReturnValue(true);
    expect(() => readDarwinProcessCommand(12, "different")).toThrow(error);
  },
);

const mdworker =
  "/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/Metadata.framework/Versions/A/Support/mdworker";

it.each([
  { code: "layout-mismatch", image: mdworker, entitled: true, owner: "same", redacted: true },
  { code: "incomplete", image: mdworker, entitled: true, owner: undefined, redacted: true },
  { code: "layout-mismatch", image: mdworker, entitled: false, owner: "same", redacted: false },
  // Non-UTF-8 argv also fails alignment; an unentitled shell may hold a runtime.
  { code: "layout-mismatch", image: "/bin/sh", entitled: true, owner: "same", redacted: false },
  { code: "layout-mismatch", image: "", entitled: true, owner: "same", redacted: false },
  // A process that maps the entitled binary below its own image is still itself.
  {
    code: "layout-mismatch",
    image: mdworker,
    ucomm: "node",
    entitled: true,
    owner: "same",
    redacted: false,
  },
] as const)(
  "trusts a $code argument image only for an entitled system image ($image)",
  ({ code, image, entitled, owner, redacted, ...row }) => {
    const error = new ProcSafeError(code, "invalid Darwin argument alignment");
    readCommand.mockImplementation(() => {
      throw error;
    });
    const ucomm = "ucomm" in row ? row.ucomm : path.basename(image);
    spawn.mockImplementation((command: string) =>
      command === "/bin/ps"
        ? { status: 0, stdout: `${ucomm}\n` }
        : command === "/usr/sbin/lsof"
          ? {
              status: image ? 0 : 1,
              stdout: image ? `p992\nftxt\nn${image}\nftxt\nn/usr/lib/dyld\n` : "",
            }
          : {
              status: 0,
              stdout: entitled
                ? "[Dict]\n\t[Key] com.apple.private.no-read-procargs\n\t[Value]\n\t\t[Bool] true\n"
                : "[Dict]\n",
            },
    );
    const inspect = () => readDarwinProcessCommand(992, owner);
    if (redacted) {
      expect(inspect()).toEqual({
        argvUnavailable: true,
        executable: image,
        ...(owner ? { owner } : {}),
      });
    } else {
      expect(inspect).toThrow(error);
    }
  },
);

it("preserves the native Rosetta refusal", () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  readCommand.mockImplementation(() => {
    throw new ProcSafeError("unsupported-platform", "Rosetta is unsupported");
  });
  expect(() => readDarwinProcessCommand(12, "different")).toThrow(/under Rosetta/);
  expect(dead).not.toHaveBeenCalled();
});
