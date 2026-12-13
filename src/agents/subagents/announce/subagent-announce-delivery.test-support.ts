export * from "./subagent-announce-delivery.js";

import { setSubagentAnnounceDeliveryDepsForTest } from "./subagent-announce-overrides.test-support.js";

export const testing = {
  setDepsForTest: setSubagentAnnounceDeliveryDepsForTest,
};
