import { testInlineWorkerReply } from "./gateway.orchestrator-inline.test-support.js";
import { enableProofSessionOrchestrator } from "./gateway.sessions-send-provenance.test-support.js";
enableProofSessionOrchestrator("deployment");
testInlineWorkerReply("deployment", "cannot use sessions_history");
