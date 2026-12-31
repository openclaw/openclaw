import { isOperatorScope, type OperatorScope } from "../gateway/operator-scopes.js";
import { publishPluginSessionSchedulerJobs } from "./host-hook-runtime.js";
import {
  isPluginJsonValue,
  normalizePluginHostHookId,
  normalizeHostHookString,
  normalizeOptionalHostHookString,
  normalizeHostHookStringList,
  type PluginAgentEventSubscriptionRegistration,
  type PluginRuntimeLifecycleRegistration,
  type PluginSessionActionRegistration,
  type PluginSessionSchedulerJobRegistration,
  type PluginSessionExtensionRegistration,
  type PluginToolMetadataRegistration,
  type PluginTrustedToolPolicyRegistration,
} from "./host-hooks.js";
import { getPluginInstance } from "./plugin-instance-scope.js";
import { createControlUiRegistrar } from "./registry-control-ui.js";
import { getPluginRegistryInspectionResources } from "./registry-inspection-resources.js";
import {
  getPluginRecordRegistry,
  isPluginRecordActive,
  isPluginRegistryRetired,
} from "./registry-lifecycle.js";
import type { PluginRegistryState } from "./registry-state.js";
import type {
  PluginRecord,
  PluginSessionActionRegistryRegistration,
  PluginTrustedToolPolicyRegistryRegistration,
} from "./registry-types.js";
import { validateJsonSchemaValue, type JsonSchemaValue } from "./schema-validator.js";
import { normalizeSessionEntrySlotKey } from "./session-entry-slot-keys.js";
import {
  findUndeclaredPluginToolNames,
  normalizePluginToolContractNames,
} from "./tool-contracts.js";
import { normalizePluginToolMatcher } from "./tool-hook-matcher.js";
import type { PluginConversationBindingResolvedEvent } from "./types.js";

export function createHostRegistrars(state: PluginRegistryState) {
  const { registry, createRegistration, reportRegistrationError } = state;

  const validateSessionActionSchema = (
    record: PluginRecord,
    id: string,
    schema: unknown,
  ): schema is JsonSchemaValue => {
    if (schema === undefined) {
      return true;
    }
    if (!isPluginJsonValue(schema)) {
      reportRegistrationError(record, `session action schema must be JSON-compatible: ${id}`);
      return false;
    }
    if (
      typeof schema !== "boolean" &&
      (!schema || typeof schema !== "object" || Array.isArray(schema))
    ) {
      reportRegistrationError(
        record,
        `session action schema must be a JSON schema object or boolean: ${id}`,
      );
      return false;
    }
    try {
      validateJsonSchemaValue({
        schema,
        cacheKey: `plugin-session-action-registration:${record.id}:${id}`,
        value: undefined,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      reportRegistrationError(
        record,
        `session action schema is not valid JSON Schema: ${id}: ${message}`,
      );
      return false;
    }
    return true;
  };

  const registerSessionExtension = (
    record: PluginRecord,
    extension: PluginSessionExtensionRegistration,
  ) => {
    const namespace = normalizeHostHookString(extension.namespace);
    const description = normalizeHostHookString(extension.description);
    const project = extension.project;
    let normalizedSessionEntrySlotKey: string | undefined;
    let invalidMessage: string | undefined;
    if (!namespace || !description) {
      invalidMessage = "session extension registration requires namespace and description";
    } else if (project !== undefined && typeof project !== "function") {
      invalidMessage = "session extension projector must be a function";
    } else if (project?.constructor?.name === "AsyncFunction") {
      invalidMessage = "session extension projector must be synchronous";
    } else if (extension.cleanup !== undefined && typeof extension.cleanup !== "function") {
      invalidMessage = "session extension cleanup must be a function";
    } else if (extension.sessionEntrySlotKey !== undefined) {
      const slotKey = normalizeSessionEntrySlotKey(extension.sessionEntrySlotKey);
      if (!slotKey.ok) {
        invalidMessage = slotKey.error;
      } else {
        normalizedSessionEntrySlotKey = slotKey.key;
      }
    }
    if (invalidMessage) {
      reportRegistrationError(record, invalidMessage);
      return;
    }
    const existing = registry.sessionExtensions.find(
      (entry) => entry.pluginId === record.id && entry.extension.namespace === namespace,
    );
    if (existing) {
      reportRegistrationError(record, `session extension already registered: ${namespace}`);
      return;
    }
    if (normalizedSessionEntrySlotKey) {
      const existingSlot = registry.sessionExtensions.find(
        (entry) => entry.extension.sessionEntrySlotKey === normalizedSessionEntrySlotKey,
      );
      if (existingSlot) {
        reportRegistrationError(
          record,
          `sessionEntrySlotKey already registered: ${normalizedSessionEntrySlotKey}`,
        );
        return;
      }
    }
    registry.sessionExtensions.push(
      createRegistration(record, {
        extension: {
          ...extension,
          namespace,
          description,
          ...(normalizedSessionEntrySlotKey
            ? { sessionEntrySlotKey: normalizedSessionEntrySlotKey }
            : {}),
        },
      }),
    );
  };

  const registerTrustedToolPolicy = (
    record: PluginRecord,
    policy: PluginTrustedToolPolicyRegistration,
  ) => {
    if (!policy || typeof policy !== "object") {
      reportRegistrationError(
        record,
        "trusted tool policy registration requires id, description, and evaluate()",
      );
      return;
    }
    const id = normalizeHostHookString(policy.id);
    const description = normalizeHostHookString(policy.description);
    const isProcessExecTarget = policy.target === "process.exec";
    const matcher = isProcessExecTarget ? undefined : normalizePluginToolMatcher(policy.matcher);
    const hasHandler = isProcessExecTarget
      ? typeof policy.evaluate === "function" || typeof policy.observe === "function"
      : typeof policy.evaluate === "function";
    if (!id || !description || !hasHandler) {
      reportRegistrationError(
        record,
        isProcessExecTarget
          ? "process.exec trusted tool policy registration requires id, description, and evaluate() or observe()"
          : "trusted tool policy registration requires id, description, and evaluate()",
      );
      return;
    }
    if (
      record.origin !== "bundled" &&
      !(record.contracts?.trustedToolPolicies ?? []).includes(id)
    ) {
      reportRegistrationError(
        record,
        `plugin must declare contracts.trustedToolPolicies for: ${id}`,
      );
      return;
    }
    if (record.origin !== "bundled" && !(record.enabled && record.explicitlyEnabled === true)) {
      reportRegistrationError(
        record,
        `plugin must be explicitly enabled to register trusted tool policy: ${id}`,
      );
      return;
    }
    const policies = registry.trustedToolPolicies;
    const existing = policies.find(
      (entry) => entry.pluginId === record.id && entry.policy.id === id,
    );
    if (existing) {
      reportRegistrationError(
        record,
        `trusted tool policy already registered: ${id} (${existing.pluginId})`,
      );
      return;
    }
    const normalizedPolicy: PluginTrustedToolPolicyRegistration = isProcessExecTarget
      ? { ...policy, id, description, target: "process.exec" }
      : { ...policy, id, description, ...(matcher ? { matcher } : {}) };
    const registration: PluginTrustedToolPolicyRegistryRegistration = createRegistration(record, {
      policy: normalizedPolicy,
      origin: record.origin,
    });
    if (record.origin === "bundled") {
      const firstInstalledPolicyIndex = policies.findIndex((entry) => entry.origin !== "bundled");
      if (firstInstalledPolicyIndex === -1) {
        policies.push(registration);
      } else {
        policies.splice(firstInstalledPolicyIndex, 0, registration);
      }
      return;
    }
    policies.push(registration);
  };

  const registerToolMetadata = (record: PluginRecord, metadata: PluginToolMetadataRegistration) => {
    const toolName = normalizeHostHookString(metadata.toolName);
    if (!toolName) {
      reportRegistrationError(record, "tool metadata registration missing toolName");
      return;
    }
    const undeclared = findUndeclaredPluginToolNames({
      declaredNames: normalizePluginToolContractNames(record.contracts),
      toolNames: [toolName],
    });
    if (undeclared.length > 0) {
      reportRegistrationError(
        record,
        `plugin must declare contracts.tools for tool metadata: ${undeclared.join(", ")}`,
      );
      return;
    }
    const existing = registry.toolMetadata.find(
      (entry) => entry.pluginId === record.id && entry.metadata.toolName === toolName,
    );
    if (existing) {
      reportRegistrationError(
        record,
        `tool metadata already registered: ${toolName} (${existing.pluginId})`,
      );
      return;
    }
    const displayName = normalizeOptionalHostHookString(metadata.displayName);
    const description = normalizeOptionalHostHookString(metadata.description);
    const tags = normalizeHostHookStringList(metadata.tags);
    if (
      displayName === "" ||
      description === "" ||
      tags === null ||
      (metadata.risk !== undefined && !["low", "medium", "high"].includes(metadata.risk))
    ) {
      reportRegistrationError(
        record,
        `tool metadata registration has invalid metadata: ${toolName}`,
      );
      return;
    }
    registry.toolMetadata.push(
      createRegistration(record, {
        metadata: {
          ...metadata,
          toolName,
          ...(displayName !== undefined ? { displayName } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(tags !== undefined ? { tags } : {}),
        },
      }),
    );
  };

  const registerControlUiDescriptor = createControlUiRegistrar(state);

  const registerRuntimeLifecycle = (
    record: PluginRecord,
    lifecycle: PluginRuntimeLifecycleRegistration,
  ) => {
    const id = normalizePluginHostHookId(lifecycle.id);
    if (!id) {
      reportRegistrationError(record, "runtime lifecycle registration missing id");
      return;
    }
    const existing = registry.runtimeLifecycles.find(
      (entry) => entry.pluginId === record.id && entry.lifecycle.id === id,
    );
    if (existing) {
      reportRegistrationError(record, `runtime lifecycle already registered: ${id}`);
      return;
    }
    if (lifecycle.cleanup !== undefined && typeof lifecycle.cleanup !== "function") {
      reportRegistrationError(record, `runtime lifecycle cleanup must be a function: ${id}`);
      return;
    }
    if (lifecycle.retireBuild !== undefined && typeof lifecycle.retireBuild !== "function") {
      reportRegistrationError(record, `runtime lifecycle retireBuild must be a function: ${id}`);
      return;
    }
    if (lifecycle.retireBuild && record.generationOverlap) {
      reportRegistrationError(
        record,
        `runtime lifecycle retireBuild requires serialized replacement: ${id}`,
      );
      return;
    }
    const inspection = getPluginRegistryInspectionResources(registry);
    const dispose = inspection ? lifecycle.dispose : undefined;
    if (dispose !== undefined && typeof dispose !== "function") {
      reportRegistrationError(record, `runtime lifecycle dispose must be a function: ${id}`);
      return;
    }
    if (inspection && dispose) {
      const instance = getPluginInstance(record);
      inspection.register(record.id, {
        id,
        dispose: () =>
          instance ? instance.runCleanup(() => dispose.call(lifecycle)) : dispose.call(lifecycle),
      });
    }
    registry.runtimeLifecycles.push(
      createRegistration(record, {
        lifecycle: { ...lifecycle, id },
      }),
    );
  };

  const registerAgentEventSubscription = (
    record: PluginRecord,
    subscription: PluginAgentEventSubscriptionRegistration,
  ) => {
    const id = normalizePluginHostHookId(subscription.id);
    if (!id || typeof subscription.handle !== "function") {
      reportRegistrationError(
        record,
        "agent event subscription registration requires id and handle",
      );
      return;
    }
    const streams = normalizeHostHookStringList(subscription.streams);
    if (streams === null) {
      reportRegistrationError(
        record,
        `agent event subscription streams must be an array of strings: ${id}`,
      );
      return;
    }
    const phases = normalizeHostHookStringList(subscription.phases);
    if (phases === null) {
      reportRegistrationError(
        record,
        `agent event subscription phases must be an array of non-empty strings: ${id}`,
      );
      return;
    }
    if (
      subscription.payload !== undefined &&
      subscription.payload !== "full" &&
      subscription.payload !== "metadata"
    ) {
      reportRegistrationError(
        record,
        `agent event subscription payload must be full or metadata: ${id}`,
      );
      return;
    }
    const existing = registry.agentEventSubscriptions.find(
      (entry) => entry.pluginId === record.id && entry.subscription.id === id,
    );
    if (existing) {
      reportRegistrationError(record, `agent event subscription already registered: ${id}`);
      return;
    }
    const registration = createRegistration(record, {
      subscription: {
        ...subscription,
        id,
        ...(streams !== undefined ? { streams } : {}),
        ...(phases !== undefined ? { phases } : {}),
      },
    });
    registry.agentEventSubscriptions.push({
      ...registration,
      subscription: { ...registration.subscription, streams, phases },
    });
  };

  const registerSessionSchedulerJob = (
    record: PluginRecord,
    job: PluginSessionSchedulerJobRegistration,
  ) => {
    const owner = getPluginRecordRegistry(registry, record);
    const active = isPluginRecordActive(registry, record);
    if (!active && isPluginRegistryRetired(registry)) {
      return undefined;
    }
    const jobId = normalizeHostHookString(job.id);
    const sessionKey = normalizeHostHookString(job.sessionKey);
    const kind = normalizeHostHookString(job.kind);
    if (
      jobId &&
      owner.sessionSchedulerJobs.some(
        (entry) => entry.pluginId === record.id && entry.job.id === jobId,
      )
    ) {
      reportRegistrationError(record, `session scheduler job already registered: ${jobId}`);
      return undefined;
    }
    if (!jobId || !sessionKey || !kind) {
      reportRegistrationError(
        record,
        "session scheduler job registration requires unique id, sessionKey, and kind",
      );
      return undefined;
    }
    if (job.cleanup !== undefined && typeof job.cleanup !== "function") {
      reportRegistrationError(record, `session scheduler job cleanup must be a function: ${jobId}`);
      return undefined;
    }
    owner.sessionSchedulerJobs.push(
      createRegistration(record, {
        job: { ...job, id: jobId, sessionKey, kind },
      }),
    );
    if (active) {
      publishPluginSessionSchedulerJobs(owner);
    }
    return { id: jobId, pluginId: record.id, sessionKey, kind };
  };

  const registerSessionAction = (record: PluginRecord, action: PluginSessionActionRegistration) => {
    const id = normalizeHostHookString(action.id);
    const description = normalizeOptionalHostHookString(action.description);
    const requiredScopes = normalizeHostHookStringList(action.requiredScopes);
    if (
      !id ||
      description === "" ||
      requiredScopes === null ||
      typeof action.handler !== "function"
    ) {
      reportRegistrationError(
        record,
        "session action registration requires id, handler, and valid optional fields",
      );
      return;
    }
    if (requiredScopes !== undefined) {
      const unknownScope = requiredScopes.find((scope) => !isOperatorScope(scope));
      if (unknownScope !== undefined) {
        reportRegistrationError(
          record,
          `session action requiredScopes contains unknown operator scope: ${unknownScope}`,
        );
        return;
      }
    }
    const schema = action.schema;
    if (!validateSessionActionSchema(record, id, schema)) {
      return;
    }
    const existing = registry.sessionActions.find(
      (entry) => entry.pluginId === record.id && entry.action.id === id,
    );
    if (existing) {
      reportRegistrationError(record, `session action already registered: ${id}`);
      return;
    }
    registry.sessionActions.push(
      createRegistration(record, {
        action: {
          ...action,
          schema,
          id,
          ...(description !== undefined ? { description } : {}),
          ...(requiredScopes !== undefined
            ? { requiredScopes: requiredScopes as OperatorScope[] }
            : {}),
        },
      }) satisfies PluginSessionActionRegistryRegistration,
    );
  };

  const registerConversationBindingResolvedHandler = (
    record: PluginRecord,
    handler: (event: PluginConversationBindingResolvedEvent) => void | Promise<void>,
  ) => {
    registry.conversationBindingResolvedHandlers.push(
      createRegistration(record, {
        pluginRoot: record.rootDir,
        handler,
      }),
    );
  };

  return {
    registerSessionExtension,
    registerTrustedToolPolicy,
    registerToolMetadata,
    registerControlUiDescriptor,
    registerRuntimeLifecycle,
    registerAgentEventSubscription,
    registerSessionSchedulerJob,
    registerSessionAction,
    registerConversationBindingResolvedHandler,
  };
}
