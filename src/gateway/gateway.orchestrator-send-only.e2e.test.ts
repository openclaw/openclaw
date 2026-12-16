import { testInlineWorkerReply } from "./gateway.orchestrator-inline.test-support.js";
import { enableProofSessionOrchestrator } from "./gateway.sessions-send-provenance.test-support.js";
enableProofSessionOrchestrator("research", { sendOnlyWorker: "main" });
testInlineWorkerReply("research", "has send-only access");
