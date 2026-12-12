import { randomUUID } from "node:crypto";
import { defineFeaturePlugin } from "openclaw/plugin-sdk/feature-plugin";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { explainToolAvailability } from "openclaw/plugin-sdk/plugin-test-runtime";
import { contract } from "./contract.js";
import { RegistryClient } from "./registry-client.js";
import { createKnowledgeService } from "./service.js";
import { readStoresSection } from "./stores-config.js";
import {
  afterTest,
  hostApi,
  operatorContext,
  toolContext,
  useTestTempDirs,
  type HostApiOptions,
} from "./test-support.js";

export function createFeatureActionFixture() {
  const dirs = useTestTempDirs();
  return (options: Pick<HostApiOptions, "agents" | "stores"> = {}) => {
    const host = hostApi(dirs.make("knowledge-feature-actions-"), {
      ...options,
      policy: { operatorRead: true, writesEnabled: true },
    });
    const service = createKnowledgeService(host.api);
    const reader = createKnowledgeService(host.api);
    const durable = new RegistryClient(() => host.stateRoot);
    afterTest(() => durable.dispose());
    const admin = operatorContext(host.api, ["operator.admin"]);
    return {
      get config() {
        return host.api.runtime.config.current({ clone: true });
      },
      register(api: OpenClawPluginApi) {
        host.api.runtime.agent.explainToolAvailability = (params) =>
          explainToolAvailability({
            ...params,
            config: host.api.runtime.config.current({ clone: true }),
          });
        defineFeaturePlugin({
          contract: {
            ...contract,
            operations: {
              status: contract.operations.status,
              stores_snapshot: contract.operations.stores_snapshot,
              stores_grant: contract.operations.stores_grant,
              stores_change: contract.operations.stores_change,
              stores_change_status: contract.operations.stores_change_status,
              maintenance_status: contract.operations.maintenance_status,
              scribe_preflight: contract.operations.scribe_preflight,
              agent_query: contract.operations.agent_query,
              agent_action: contract.operations.agent_action,
              records_detail: contract.operations.records_detail,
              save_page: contract.operations.save_page,
            },
          },
          name: "Knowledge",
          description: "Knowledge ordinary store operations",
          setup: () => ({
            status: service.status,
            stores_snapshot: service.stores_snapshot,
            stores_grant: service.stores_grant,
            stores_change: service.stores_change,
            stores_change_status: service.stores_change_status,
            maintenance_status: service.maintenance_status,
            scribe_preflight: service.scribe_preflight,
            agent_query: service.agent_query,
            agent_action: service.agent_action,
            records_detail: service.records_detail,
            save_page: service.save_page,
          }),
        }).register(api);
      },
      seed: (title: string) =>
        host.workAccess.run(async () =>
          service.save_page(
            { requestId: randomUUID(), title, type: "note", body: title + " body." },
            toolContext(host.api),
          ),
        ),
      revision: () =>
        host.workAccess.run(
          async () =>
            (
              await service.stores_snapshot(
                { includeRecordCounts: false },
                operatorContext(host.api, ["operator.admin"]),
              )
            ).revision,
        ),
      assignments: () => structuredClone(readStoresSection(host.api.runtime.config.current())),
      grant: (sessionKey: string, access: "read" | "read-write" | "none") =>
        host.workAccess.run(async () =>
          service.stores_grant(
            {
              expectedRevision: (await service.stores_snapshot({}, admin)).grants.revision,
              sessionKey,
              access,
            },
            admin,
          ),
        ),
      grants: async () => (await durable.load()).grants,
      grantRevision: () =>
        host.workAccess.run(async () => (await service.stores_snapshot({}, admin)).grants.revision),
      assignmentReceipt: (requestId: string) => durable.call("operation", requestId),
      retainConversationWork: (sessionKey: string, settlement: Promise<void>) =>
        host.workAccess.run(async () => {
          await service.records_detail(
            {},
            toolContext(host.api, "main", {
              kind: "conversation",
              agentId: "main",
              sessionKey,
              sessionId: randomUUID(),
            }),
          );
          return host.workAccess.retainIndependentProcess(settlement);
        }),
      titles: () =>
        host.workAccess.run(async () =>
          (await reader.records_detail({}, toolContext(host.api))).records
            .map((record) => record.title)
            .toSorted(),
        ),
    };
  };
}
