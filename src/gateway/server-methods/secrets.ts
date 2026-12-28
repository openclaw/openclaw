import {
  normalizeArrayBackedTrimmedStringList,
  normalizeTrimmedStringList,
} from "@openclaw/normalization-core/string-normalization";
import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../../packages/gateway-protocol/src/client-info.js";
import {
  ErrorCodes,
  type ValidationError,
  validateSecretsResolveParams,
  validateSecretsResolveResult,
  validateSecretsStoreDeleteParams,
  validateSecretsStoreImportParams,
  validateSecretsStoreInjectionParams,
  validateSecretsStoreAllowedHostsParams,
  validateSecretsStoreListParams,
  validateSecretsStoreListResult,
  validateSecretsStoreMutationResult,
  validateSecretsStoreSetParams,
  type SecretStoreEntry,
  type SecretsResolveParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { formatErrorMessage as errorMessage } from "../../infra/errors.js";
import { registerSecretValueForRedaction } from "../../logging/secret-redaction-registry.js";
import type { resolveCommandSecretsFromActiveRuntimeSnapshot } from "../../secrets/runtime-command-secrets.js";
import { collectSecretStoreRefKeysInSnapshot } from "../../secrets/runtime-source-contract.js";
import { getActiveSecretsRuntimeSnapshotState } from "../../secrets/runtime-state.js";
import {
  deleteSecretStoreEntry,
  listSecretStoreEntries,
  purgeExpiredSecretStoreEntries,
  SecretStoreValidationError,
  writeSecretStoreEntry,
  writeSecretStoreEntries,
  updateSecretStoreAllowedHosts,
  updateSecretStoreInjection,
} from "../../secrets/store/secret-store.js";
import { isKnownCoreSecretTargetId, isKnownSecretTargetId } from "../../secrets/target-registry.js";
import { holdGatewayPolicyResponse } from "../server/ws-policy-close.js";
import {
  captureLocalStateMutationGuard,
  localStateOwnerChangedError,
} from "./local-state-owner.js";
import { respondError } from "./response.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type {
  GatewayClient,
  GatewayRequestHandlerOptions,
  GatewayRequestHandlers,
} from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

const teamScope = { kind: "team" } as const;

function toProtocolStoreEntry(
  entry: Awaited<ReturnType<typeof listSecretStoreEntries>>[number],
  withInjection: boolean,
): SecretStoreEntry {
  const metadata = {
    name: entry.name,
    scopeKind: "team" as const,
    scopeId: "" as const,
    createdAtMs: entry.createdAtMs,
    updatedAtMs: entry.updatedAtMs,
    ...(entry.updatedBy ? { updatedBy: entry.updatedBy } : {}),
    // Published clients validate closed entry schemas, so the field is opt-in.
    ...(withInjection ? { injection: entry.injection } : {}),
  };
  if (entry.kind === "env") {
    if (typeof entry.valuePreview !== "string") {
      throw new Error(`Secret store env metadata is missing its value for ${entry.name}.`);
    }
    return { ...metadata, kind: "env", value: entry.valuePreview };
  }
  return { ...metadata, kind: "secret", allowedHosts: entry.allowedHosts ?? [] };
}

function storeUpdatedBy(client: GatewayClient | null): string {
  return (
    client?.authenticatedUserProfile?.displayName?.trim() ||
    client?.connect?.client?.displayName?.trim() ||
    client?.connect?.client?.id?.trim() ||
    "gateway"
  );
}

type SecretStoreReload = (options?: {
  forceColdRefKeys?: ReadonlySet<string>;
  joinInFlight?: boolean;
}) => Promise<{ warningCount: number }>;

type SecretStoreLogger = {
  warn?: (message: string) => void;
  debug?: (message: string) => void;
};

export function createSecretStoreWriteService(params: {
  reloadSecrets: SecretStoreReload;
  log?: SecretStoreLogger;
}) {
  const purgeRetention = async () => {
    try {
      await purgeExpiredSecretStoreEntries();
    } catch (error) {
      params.log?.warn?.(`secrets.store retention purge failed: ${errorMessage(error)}`);
    }
  };
  const reloadReference = async (
    names: string | readonly string[],
  ): Promise<{ reloaded: boolean; warningCount?: number }> => {
    await purgeRetention();
    const snapshot = getActiveSecretsRuntimeSnapshotState();
    const refKeys = new Set<string>();
    if (snapshot) {
      for (const name of typeof names === "string" ? [names] : names) {
        for (const key of collectSecretStoreRefKeysInSnapshot(snapshot, name)) {
          refKeys.add(key);
        }
      }
    }
    if (refKeys.size === 0) {
      return { reloaded: false };
    }
    try {
      const reload = await params.reloadSecrets({ forceColdRefKeys: refKeys, joinInFlight: false });
      return { reloaded: true, warningCount: reload.warningCount };
    } catch (error) {
      params.log?.warn?.(`secrets.store runtime refresh failed: ${errorMessage(error)}`);
      throw error;
    }
  };

  return {
    resolveUpdatedBy: storeUpdatedBy,
    reloadReference,
    write(input: Omit<Parameters<typeof writeSecretStoreEntry>[0], "scope" | "database">) {
      registerSecretValueForRedaction(input.value);
      return writeSecretStoreEntry({ scope: teamScope, ...input });
    },
  };
}

export type SecretStoreWriteService = ReturnType<typeof createSecretStoreWriteService>;

function invalidSecretsResolveField(
  errors: ValidationError[] | null | undefined,
): keyof SecretsResolveParams {
  for (const issue of errors ?? []) {
    const instancePath = issue.instancePath ?? "";
    if (
      instancePath === "/commandName" ||
      (instancePath === "" &&
        (String(issue.params?.missingProperty) === "commandName" ||
          (Array.isArray(issue.params?.requiredProperties) &&
            issue.params.requiredProperties.includes("commandName"))))
    ) {
      return "commandName";
    }
    for (const field of [
      "allowedPaths",
      "forcedActivePaths",
      "optionalActivePaths",
      "providerOverrides",
    ] as const) {
      if (instancePath.startsWith(`/${field}`)) {
        return field;
      }
    }
  }
  return "targetIds";
}

export function createSecretsHandlers(params: {
  getSecretsStoreOwnerId?: () => string | undefined;
  reloadSecrets: SecretStoreReload;
  storeWriteService: SecretStoreWriteService;
  resolveSecrets: (
    params: SecretsResolveParams,
  ) => ReturnType<typeof resolveCommandSecretsFromActiveRuntimeSnapshot>;
  log?: SecretStoreLogger;
}): GatewayRequestHandlers {
  const mutateStore = <TParams extends { expectedOwnerId?: string }>(
    action: "set" | "delete" | "import" | "allowedHosts" | "injection",
    names: string[],
    options: Omit<GatewayRequestHandlerOptions, "params"> & { params: TParams },
    mutate: (
      requestParams: TParams,
      assertCurrent: (() => void) | undefined,
      client: GatewayClient | null,
    ) => Promise<unknown>,
  ) => {
    const { params: requestParams, respond, client } = options;
    const requestAuthority = readGatewayRequestMutationAuthority(options);
    let assertOwner: (() => void) | undefined;
    try {
      const { expectedOwnerId } = requestParams;
      if (expectedOwnerId && (action === "allowedHosts" || action === "injection")) {
        const config = options.context.getRuntimeConfig();
        assertOwner = () => {
          if (
            params.getSecretsStoreOwnerId?.() !== expectedOwnerId ||
            options.context.getRuntimeConfig() !== config
          ) {
            throw new Error(
              "Gateway state owner or configuration changed; reload the secrets list.",
            );
          }
        };
        assertOwner();
      } else if (expectedOwnerId) {
        assertOwner = captureLocalStateMutationGuard(expectedOwnerId, options);
      }
    } catch (error) {
      respond(false, undefined, localStateOwnerChangedError(error));
      return Promise.resolve();
    }
    const assertCurrent = () => {
      requestAuthority.assertCurrent();
      assertOwner?.();
    };
    let mutationResult: unknown;
    const attempt = async () => {
      if (action === "delete") {
        const agentId = client?.internal?.agentRuntimeIdentity?.agentId;
        if (agentId) {
          params.log?.debug?.(`secrets.store.delete requested by agent:${agentId}`);
        }
      }
      assertCurrent();
      holdGatewayPolicyResponse(respond);
      mutationResult = await mutate(requestParams, assertCurrent, client);
    };
    return (async () => {
      const method = `secrets.store.${action}`;
      let committed = false;
      try {
        await attempt();
        committed = true;
        assertCurrent();
        const result = {
          ok: true as const,
          ...(await params.storeWriteService.reloadReference(names)),
          ...(requestParams.expectedOwnerId &&
          action === "set" &&
          (mutationResult === "secret" || mutationResult === "env")
            ? { kind: mutationResult }
            : {}),
        };
        if (!validateSecretsStoreMutationResult(result)) {
          throw new Error(`${method} returned invalid payload.`);
        }
        respond(true, result);
      } catch (error) {
        if (!committed && error instanceof SecretStoreValidationError) {
          respondError(respond, ErrorCodes.INVALID_REQUEST, error.message);
          return;
        }
        params.log?.warn?.(`${method} failed: ${errorMessage(error)}`);
        respondError(
          respond,
          ErrorCodes.UNAVAILABLE,
          !committed
            ? `${method} failed`
            : action !== "delete"
              ? "Secret store entry was saved, but post-write runtime refresh failed. Resolve provider errors and retry secrets.reload."
              : "Secret store entry was deleted, but the active runtime could not refresh. Update the config reference or restore the entry, then retry secrets.reload.",
        );
      }
    })();
  };
  return {
    "secrets.reload": async ({ respond }) => {
      try {
        holdGatewayPolicyResponse(respond);
        const result = await params.reloadSecrets();
        respond(true, { ok: true, warningCount: result.warningCount });
      } catch (error) {
        params.log?.warn?.(`secrets.reload failed: ${errorMessage(error)}`);
        respondError(respond, ErrorCodes.UNAVAILABLE, "secrets.reload failed");
      }
    },
    "secrets.resolve": async ({ params: requestParams, respond }) => {
      if (!validateSecretsResolveParams(requestParams)) {
        const field = invalidSecretsResolveField(validateSecretsResolveParams.errors);
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          `invalid secrets.resolve params: ${field}`,
        );
        return;
      }
      const commandName = requestParams.commandName.trim();
      if (!commandName) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "invalid secrets.resolve params: commandName",
        );
        return;
      }
      const targetIds = normalizeTrimmedStringList(requestParams.targetIds);
      const allowedPaths = normalizeArrayBackedTrimmedStringList(requestParams.allowedPaths);
      const forcedActivePaths = normalizeArrayBackedTrimmedStringList(
        requestParams.forcedActivePaths,
      );
      const optionalActivePaths = normalizeArrayBackedTrimmedStringList(
        requestParams.optionalActivePaths,
      );
      const providerOverrides = {
        ...(requestParams.providerOverrides?.webSearch?.trim()
          ? { webSearch: requestParams.providerOverrides.webSearch.trim() }
          : {}),
        ...(requestParams.providerOverrides?.webFetch?.trim()
          ? { webFetch: requestParams.providerOverrides.webFetch.trim() }
          : {}),
      };

      for (const targetId of targetIds) {
        if (!isKnownCoreSecretTargetId(targetId) && !isKnownSecretTargetId(targetId)) {
          respondError(
            respond,
            ErrorCodes.INVALID_REQUEST,
            `invalid secrets.resolve params: unknown target id "${String(targetId)}"`,
          );
          return;
        }
      }

      try {
        const result = await params.resolveSecrets({
          commandName,
          targetIds,
          ...(allowedPaths ? { allowedPaths } : {}),
          ...(forcedActivePaths ? { forcedActivePaths } : {}),
          ...(optionalActivePaths ? { optionalActivePaths } : {}),
          ...(Object.keys(providerOverrides).length > 0 ? { providerOverrides } : {}),
        });
        const payload = {
          ok: true,
          assignments: result.assignments,
          diagnostics: result.diagnostics,
          inactiveRefPaths: result.inactiveRefPaths,
        };
        if (!validateSecretsResolveResult(payload)) {
          throw new Error("secrets.resolve returned invalid payload.");
        }
        respond(true, payload);
      } catch (error) {
        params.log?.warn?.(`secrets.resolve failed: ${errorMessage(error)}`);
        respondError(respond, ErrorCodes.UNAVAILABLE, "secrets.resolve failed");
      }
    },
    "secrets.store.list": defineValidatedGatewayHandler(
      "secrets.store.list",
      validateSecretsStoreListParams,
      async (options) => {
        const { respond } = options;
        const { assertCurrent } = readGatewayRequestMutationAuthority(options);
        try {
          const caps = options.client?.connect.caps;
          const withInjection = hasGatewayClientCap(
            caps,
            GATEWAY_CLIENT_CAPS.SECRET_STORE_INJECTION,
          );
          const entries = (await listSecretStoreEntries({ scope: teamScope, assertCurrent })).map(
            (entry) => toProtocolStoreEntry(entry, withInjection),
          );
          const ownerId = hasGatewayClientCap(caps, GATEWAY_CLIENT_CAPS.SECRET_STORE_OWNER)
            ? params.getSecretsStoreOwnerId?.()
            : undefined;
          const result = { entries, ...(ownerId ? { ownerId } : {}) };
          assertCurrent();
          if (!validateSecretsStoreListResult(result)) {
            throw new Error("secrets.store.list returned invalid payload.");
          }
          respond(true, result);
        } catch (error) {
          params.log?.warn?.(`secrets.store.list failed: ${errorMessage(error)}`);
          respondError(respond, ErrorCodes.UNAVAILABLE, "secrets.store.list failed");
        }
      },
    ),
    "secrets.store.set": defineValidatedGatewayHandler(
      "secrets.store.set",
      validateSecretsStoreSetParams,
      (options) =>
        mutateStore("set", [options.params.name], options, (requestParams, assertCurrent, client) =>
          params.storeWriteService.write({
            name: requestParams.name,
            value: requestParams.value,
            kind: requestParams.kind,
            inheritExistingKind: requestParams.inheritExistingKind,
            valueSource: requestParams.valueSource,
            ...(requestParams.injection !== undefined
              ? { injection: requestParams.injection }
              : {}),
            ...(requestParams.allowedHosts !== undefined
              ? { allowedHosts: requestParams.allowedHosts }
              : {}),
            updatedBy: params.storeWriteService.resolveUpdatedBy(client),
            assertCurrent,
          }),
        ),
    ),
    "secrets.store.import": defineValidatedGatewayHandler(
      "secrets.store.import",
      validateSecretsStoreImportParams,
      (options) =>
        mutateStore(
          "import",
          options.params.entries.map((entry) => entry.name),
          options,
          (requestParams, assertCurrent, client) =>
            writeSecretStoreEntries({
              scope: teamScope,
              entries: requestParams.injection
                ? requestParams.entries.map((entry) => ({
                    ...entry,
                    injection: requestParams.injection,
                  }))
                : requestParams.entries,
              inheritExistingKind: requestParams.inheritExistingKind,
              updatedBy: params.storeWriteService.resolveUpdatedBy(client),
              assertCurrent,
            }),
        ),
    ),
    "secrets.store.allowedHosts": defineValidatedGatewayHandler(
      "secrets.store.allowedHosts",
      validateSecretsStoreAllowedHostsParams,
      (options) =>
        mutateStore(
          "allowedHosts",
          [options.params.name],
          options,
          (requestParams, assertCurrent, client) =>
            updateSecretStoreAllowedHosts({
              scope: teamScope,
              name: requestParams.name,
              allowedHosts: requestParams.allowedHosts,
              expectedEntry: requestParams.expectedEntry,
              updatedBy: params.storeWriteService.resolveUpdatedBy(client),
              assertCurrent,
            }),
        ),
    ),
    "secrets.store.injection": defineValidatedGatewayHandler(
      "secrets.store.injection",
      validateSecretsStoreInjectionParams,
      (options) =>
        mutateStore(
          "injection",
          [options.params.name],
          options,
          (requestParams, assertCurrent, client) =>
            updateSecretStoreInjection({
              scope: teamScope,
              name: requestParams.name,
              injection: requestParams.injection,
              ...(requestParams.allowedHosts !== undefined
                ? { allowedHosts: requestParams.allowedHosts }
                : {}),
              updatedBy: params.storeWriteService.resolveUpdatedBy(client),
              assertCurrent,
            }),
        ),
    ),
    "secrets.store.delete": defineValidatedGatewayHandler(
      "secrets.store.delete",
      validateSecretsStoreDeleteParams,
      (options) =>
        mutateStore("delete", [options.params.name], options, (requestParams, assertCurrent) =>
          deleteSecretStoreEntry({
            scope: teamScope,
            name: requestParams.name,
            assertCurrent,
          }),
        ),
    ),
  };
}
