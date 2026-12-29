import { serveWorkerTasks } from "openclaw/plugin-sdk/worker-task-server";
import { readClaudeCliAuthStatus } from "./cli-auth-seam.js";

serveWorkerTasks(readClaudeCliAuthStatus);
