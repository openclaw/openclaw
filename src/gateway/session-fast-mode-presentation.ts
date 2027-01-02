import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../packages/gateway-protocol/src/client-info.js";
import type { ModelChoice } from "../../packages/gateway-protocol/src/schema/agents-models-skills.js";
import type { FastMode } from "../auto-reply/thinking.js";
import { isSyntheticGatewayCaller } from "./server-methods/gateway-personal-caller.js";
import type { GatewayClient } from "./server-methods/types.js";

export function prepareSessionFastModePresentation(client?: GatewayClient | null) {
  const supportsUltrafast =
    !client ||
    isSyntheticGatewayCaller(client) ||
    hasGatewayClientCap(client.connect.caps, GATEWAY_CLIENT_CAPS.ULTRAFAST);
  return (mode: FastMode | undefined): FastMode | undefined =>
    mode === "ultrafast" && !supportsUltrafast ? true : mode;
}

export function projectSessionFastModeEntryResult(
  payload: unknown,
  client?: GatewayClient | null,
): unknown {
  if (
    prepareSessionFastModePresentation(client)("ultrafast") !== true ||
    !isRecord(payload) ||
    !isRecord(payload.entry) ||
    payload.entry.fastMode !== "ultrafast"
  ) {
    return payload;
  }
  return { ...payload, entry: { ...payload.entry, fastMode: true } };
}

export function projectModelFastModeCatalog<
  T extends { models?: ModelChoice[]; decisionModels?: ModelChoice[] },
>(payload: T, client?: GatewayClient | null): T {
  const present = prepareSessionFastModePresentation(client);
  const supportsExpiry =
    !client ||
    isSyntheticGatewayCaller(client) ||
    hasGatewayClientCap(client.connect.caps, GATEWAY_CLIENT_CAPS.MODEL_LISTING_EXPIRY);
  const relative = hasGatewayClientCap(client?.connect.caps, GATEWAY_CLIENT_CAPS.MODEL_LISTING_TTL);
  const now = Date.now();
  const visible = (models?: ModelChoice[]) => {
    if (!models?.some((row) => row.listingValidUntil !== undefined)) {
      return models;
    }
    return models.flatMap((model) => {
      if (model.listingValidUntil === undefined) {
        return [model];
      }
      const { listingValidUntil, ...row } = model;
      if (listingValidUntil <= now) {
        return [];
      }
      if (relative) {
        return [{ ...row, listingValidForMs: listingValidUntil - now }];
      }
      return supportsExpiry ? [model] : [];
    });
  };
  const models = visible(payload.models);
  const decisionModels = visible(payload.decisionModels);
  if (
    present("ultrafast") !== true &&
    models === payload.models &&
    decisionModels === payload.decisionModels
  ) {
    return payload;
  }
  const project = (rows: ModelChoice[]) =>
    present("ultrafast") !== true
      ? rows
      : rows.map((model) => {
          const runtimeChoices = model.runtimeChoices?.some(
            (choice) => choice.effectiveFastMode === "ultrafast",
          )
            ? model.runtimeChoices.map((choice) =>
                choice.effectiveFastMode === "ultrafast"
                  ? { ...choice, effectiveFastMode: true }
                  : choice,
              )
            : model.runtimeChoices;
          return model.effectiveFastMode !== "ultrafast" && runtimeChoices === model.runtimeChoices
            ? model
            : {
                ...model,
                ...(model.effectiveFastMode === "ultrafast" ? { effectiveFastMode: true } : {}),
                ...(runtimeChoices ? { runtimeChoices } : {}),
              };
        });
  return {
    ...payload,
    ...(models ? { models: project(models) } : {}),
    ...(decisionModels ? { decisionModels: project(decisionModels) } : {}),
  };
}
