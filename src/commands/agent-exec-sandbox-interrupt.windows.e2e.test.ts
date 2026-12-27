import { it } from "vitest";
import {
  conptyCaseTimeoutMs,
  exerciseSandboxInterrupt,
} from "./agent-exec-sandbox-interrupt.windows.test-support.js";

it.runIf(process.platform === "win32")(
  "waits for slow sandbox disposal after attached Ctrl+C on Windows",
  (ctx) => exerciseSandboxInterrupt(ctx),
  conptyCaseTimeoutMs,
);
