import { expectDefined } from "@openclaw/normalization-core";
import { expect } from "vitest";
import type { ExecResult } from "./exec-file.js";

export function nativeExit(stdout = "", stderr = "", code = 0) {
  return { stdout, stderr, code, termination: "exit" as const };
}

export function createSystemdExecFixture(
  run: (
    ...args: Parameters<typeof import("./exec-file.js").execFileUtf8>
  ) => Promise<ExecResult | undefined>,
  version: {
    useScenarioResponse: boolean;
    useLegacyStateResponse?: boolean;
    useManagerEnvironmentResponse?: boolean;
    useLegacyStopScopeResponse?: boolean;
    useLegacyShutdownResponse?: boolean;
    useLegacyManagerVersionResponse?: boolean;
    useStateIdentityResponse?: boolean;
  },
): typeof import("./exec-file.js").execFileUtf8 {
  return async (command, args, options) => {
    if (command === "busctl" && !version.useStateIdentityResponse && args.includes("PAMName")) {
      const signatures: Record<string, string> = {
        BindPaths: "a(ssbt)",
        BindReadOnlyPaths: "a(ssbt)",
        TemporaryFileSystem: "a(ss)",
        MountImages: "a(ssba(ss))",
        ExtensionImages: "a(sba(ss))",
        ExtensionDirectories: "as",
        PassEnvironment: "as",
      };
      return nativeExit(
        args
          .slice(args.indexOf("PAMName"))
          .map((name) =>
            JSON.stringify({
              type: signatures[name] ?? (name === "PrivateTmp" ? "b" : "s"),
              data: signatures[name]
                ? []
                : name === "PrivateTmp"
                  ? false
                  : name === "ProtectHome"
                    ? "no"
                    : "",
            }),
          )
          .join("\n"),
      );
    }
    if (
      command === "busctl" &&
      !version.useLegacyShutdownResponse &&
      args.includes("org.freedesktop.systemd1.Service") &&
      args.includes("ExecStopPost")
    ) {
      return nativeExit(
        Array.from({ length: 2 }, () => JSON.stringify({ type: "a(sasbttttuii)", data: [] })).join(
          "\n",
        ),
      );
    }
    if (
      command === "busctl" &&
      !version.useLegacyStopScopeResponse &&
      args.includes("org.freedesktop.systemd1.Unit") &&
      args.includes("RequiredBy")
    ) {
      return nativeExit(
        args
          .slice(args.indexOf("org.freedesktop.systemd1.Unit") + 1)
          .map((name) =>
            JSON.stringify(
              name.endsWith("Action") ? { type: "s", data: "none" } : { type: "as", data: [] },
            ),
          )
          .join("\n"),
      );
    }
    if (
      command === "busctl" &&
      !version.useManagerEnvironmentResponse &&
      args.includes("org.freedesktop.systemd1.Manager") &&
      args.at(-1) === "Environment"
    ) {
      return nativeExit(JSON.stringify({ type: "as", data: [] }));
    }
    if (
      command === "systemctl" &&
      !version.useLegacyStateResponse &&
      args.includes("--property=LoadState,ActiveState,MainPID,Job") &&
      args.at(-1) === "clawdbot-gateway.service"
    ) {
      return nativeExit("LoadState=not-found\nActiveState=inactive\nMainPID=0\nJob=\n");
    }
    if (
      command === "busctl" &&
      !version.useLegacyStateResponse &&
      (args.includes("GetUnit") || args.includes("LoadUnit")) &&
      args.at(-1) === "clawdbot-gateway.service"
    ) {
      return args.includes("LoadUnit")
        ? nativeExit(
            JSON.stringify({
              type: "o",
              data: ["/org/freedesktop/systemd1/unit/clawdbot_2dgateway_2eservice"],
            }),
          )
        : nativeExit("", "Call failed: Unit clawdbot-gateway.service not loaded.", 1);
    }
    if (args.includes("Version") && args.includes("--json=short")) {
      if (!version.useLegacyManagerVersionResponse) {
        return nativeExit(JSON.stringify({ type: "s", data: "252.39" }));
      }
    } else if (args.includes("Version")) {
      expect(command).toBe("busctl");
      expect(args).toEqual([
        ...(args[0] === "--machine"
          ? ["--machine", `${options?.env?.USER}@`, "--user"]
          : ["--user"]),
        "--auto-start=no",
        "get-property",
        "org.freedesktop.systemd1",
        "/org/freedesktop/systemd1",
        "org.freedesktop.systemd1.Manager",
        "Version",
      ]);
      if (!version.useScenarioResponse) {
        return nativeExit('s "252.39"');
      }
    }
    return expectDefined(await run(command, args, options), "expected native response");
  };
}
