import { it } from "vitest";
import {
  enableProofSessionOrchestrator,
  verifyWorkerReviewAccess,
} from "./gateway.sessions-send-provenance.test-support.js";

enableProofSessionOrchestrator("deployment");

it("delivers the assignment without review when history is disabled at startup", async () => {
  await verifyWorkerReviewAccess("history denied");
}, 60_000);
