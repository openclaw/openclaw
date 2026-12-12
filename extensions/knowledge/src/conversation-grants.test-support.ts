import { defineFeaturePlugin } from "openclaw/plugin-sdk/feature-plugin";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { contract } from "./contract.js";
import { RegistryClient } from "./registry-client.js";
import { createKnowledgeService } from "./service.js";
import { afterTest, hostApi, operatorContext, useTestTempDirs } from "./test-support.js";

export function createConversationGrantFixture() {
  const dirs = useTestTempDirs();
  return () => {
    const host = hostApi(dirs.make("knowledge-routed-grants-"), {
      agents: ["main", "research"],
      policy: { operatorRead: true, writesEnabled: true },
    });
    const service = createKnowledgeService(host.api);
    const admin = operatorContext(host.api, ["operator.admin"]);
    const durable = new RegistryClient(() => host.stateRoot);
    afterTest(() => durable.dispose());
    return {
      config: { plugins: host.host.config.plugins },
      register(api: OpenClawPluginApi) {
        defineFeaturePlugin({
          contract: { ...contract, operations: { stores_grant: contract.operations.stores_grant } },
          name: "Knowledge",
          description: "Knowledge grant writer",
          setup: () => ({ stores_grant: service.stores_grant }),
        }).register(api);
      },
      revision: () =>
        host.workAccess.run(async () => (await service.stores_snapshot({}, admin)).grants.revision),
      grants: async () => (await durable.load()).grants,
    };
  };
}
