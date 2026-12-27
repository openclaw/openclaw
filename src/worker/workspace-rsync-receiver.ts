import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { compileFunction } from "node:vm";
import { isStringArray } from "@openclaw/normalization-core/record-coerce";
import { REMOTE_WORKSPACE_ACCEPTED_RSYNC_RECEIVER_JS } from "../gateway/worker-environments/workspace-accepted-remote-script.js";
import { REMOTE_WORKSPACE_RSYNC_RECEIVER_JS } from "../gateway/worker-environments/workspace-mutation-remote-script.js";

const FIXED_DESTINATION = "openclaw-rsync-destination";
const [mode, encodedContext, nonce, ...receiverArgs] = process.argv.slice(2);
if (
  !/^(?:workspace-root|git-pack|accepted-next)$/u.test(mode ?? "") ||
  !/^[A-Za-z0-9_-]+$/u.test(encodedContext ?? "") ||
  !/^[a-f0-9]{32}$/u.test(nonce ?? "") ||
  receiverArgs.at(-1) !== FIXED_DESTINATION
) {
  throw new Error("invalid worker workspace rsync receiver invocation");
}
const contextBytes = Buffer.from(encodedContext!, "base64url");
const context: unknown = JSON.parse(contextBytes.toString("utf8"));
if (
  contextBytes.toString("base64url") !== encodedContext ||
  !isStringArray(context) ||
  (context.length !== 3 &&
    (context.length !== 4 ||
      !/^[1-9][0-9]{0,9}$/u.test(context[3]!) ||
      Number(context[3]) > 2_147_000_000))
) {
  throw new Error("invalid worker workspace rsync receiver context");
}
const [workspace, canonicalHome, remoteRelative] = context as [string, string, string];
const receiverMode = mode!;
const receiverNonce = nonce!;

const receiverTarget =
  receiverMode === "git-pack"
    ? path.posix.join(workspace, ".openclaw-base.pack")
    : receiverMode === "accepted-next"
      ? path.posix.join(
          path.posix.dirname(workspace),
          `.openclaw-accepted-${createHash("sha256").update(workspace).digest("hex")}-${receiverNonce}`,
          "next",
        )
      : workspace;
process.argv = [
  process.argv[0]!,
  workspace,
  canonicalHome,
  remoteRelative,
  receiverNonce,
  ...(receiverMode === "accepted-next" ? [] : [receiverTarget]),
  ...(context[3] ? ["--lock-ms=" + context[3]] : []),
  ...receiverArgs.with(receiverArgs.length - 1, receiverTarget),
];
compileFunction(
  receiverMode === "accepted-next"
    ? REMOTE_WORKSPACE_ACCEPTED_RSYNC_RECEIVER_JS
    : REMOTE_WORKSPACE_RSYNC_RECEIVER_JS,
  ["require"],
)(createRequire(import.meta.url));
