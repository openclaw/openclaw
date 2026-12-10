import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { ToolInputError } from "./tools/common.js";

export type IsolatedLocalToolRunner = Readonly<{
  executable: string;
  profile?: "guarded" | "full";
}>;

/** The deployment owns the unprivileged service; the host only launches its trusted client. */
export async function prepareIsolatedLocalToolRunner(
  executable: string | undefined,
  profile?: IsolatedLocalToolRunner["profile"],
): Promise<IsolatedLocalToolRunner | undefined> {
  const uid = process.getuid?.();
  if (
    process.platform !== "linux" ||
    uid === undefined ||
    uid === 0 ||
    !executable ||
    !isAbsolute(executable)
  ) {
    return undefined;
  }
  try {
    const resolved = await realpath(executable);
    // A tool-writable alias must not be able to steer the launcher to another binary.
    if (resolved !== executable) {
      return undefined;
    }
    for (let entry = resolved; ; entry = dirname(entry)) {
      const info = await stat(entry);
      if (
        (info.uid !== 0 && (profile === "full" || info.uid !== uid)) ||
        (info.mode & 0o6022) !== 0 ||
        (entry === resolved ? !info.isFile() : !info.isDirectory())
      ) {
        return undefined;
      }
      if (dirname(entry) === entry) {
        break;
      }
    }
    await access(resolved, constants.X_OK);
    return Object.freeze({ executable: resolved, ...(profile ? { profile } : {}) });
  } catch {
    return undefined;
  }
}

export function assertIsolatedLocalExecArgs(args: unknown): void {
  const { host, node, workdir, env, pty, elevated, background, durable, yieldMs, timeoutSeconds } =
    asNonArrayRecord(args);
  if (
    (host !== undefined && host !== "auto" && host !== "gateway") ||
    node !== undefined ||
    workdir !== undefined ||
    env !== undefined ||
    pty === true ||
    elevated === true ||
    background === true ||
    durable === true ||
    yieldMs !== undefined ||
    (typeof timeoutSeconds === "number" && timeoutSeconds <= 0)
  ) {
    throw new ToolInputError(
      "This isolated exec only supports approved foreground commands in the session workspace. Omit target, working-directory, environment, elevation and continuation overrides.",
    );
  }
}

/** Same PATH as the deployed runner's tool shell; never load Gateway shell startup or credentials. */
export const ISOLATED_LOCAL_EXEC_ENV = Object.freeze({ PATH: "/usr/bin:/bin", LANG: "C.UTF-8" });
