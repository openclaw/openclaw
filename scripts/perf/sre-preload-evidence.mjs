import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

export function installPreloadEvidence(mode, source, start, stop, snapshot) {
  const sourceSha256 = createHash("sha256").update(readFileSync(source)).digest("hex");
  const initializedAt = Date.now();
  let window;
  let ended = false;
  process.on("message", (message) => {
    if (message?.channel !== "team-shape-sre-preload") {
      return;
    }
    try {
      if (
        !Number.isSafeInteger(message.start) ||
        message.start <= 0 ||
        typeof message.id !== "string" ||
        !process.env.OPENCLAW_SRE_EVIDENCE_PATH
      ) {
        throw new Error("invalid preload control");
      }
      if (message.action === "start" && !window) {
        window = { start: message.start, end: null };
        start(message.start);
      } else if (
        message.action === "stop" &&
        window?.start === message.start &&
        !ended &&
        Number.isSafeInteger(message.end) &&
        message.end >= message.start
      ) {
        stop(message.end);
        ended = true;
        window.end = message.end;
      } else {
        throw new Error("unexpected preload control");
      }
      writeFileSync(
        process.env.OPENCLAW_SRE_EVIDENCE_PATH,
        JSON.stringify({
          format: "openclaw-team-sre-preload-v1",
          mode,
          sourceSha256,
          initializedAt,
          window,
          effect: message.action === "start" ? undefined : snapshot(),
        }),
      );
      process.send?.({ channel: message.channel, id: message.id, ok: true });
    } catch {
      process.send?.({ channel: message.channel, id: message.id, ok: false });
    }
  });
}
