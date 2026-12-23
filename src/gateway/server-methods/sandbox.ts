import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import {
  recreateSandboxRuntimes,
  type SandboxRecreateScope,
} from "../../agents/sandbox/recreate.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlers } from "./types.js";

const SANDBOX_RECREATE_PARAM_KEYS = new Set(["sessionKey", "agent", "all", "browser"]);

type ParsedSandboxRecreateParams = {
  scope: SandboxRecreateScope;
  browser: boolean;
};

function parseOptionalNonEmptyString(
  value: unknown,
  field: string,
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    return { ok: false, error: `${field} must be a non-empty string` };
  }
  return { ok: true, value: value.trim() };
}

function parseOptionalBoolean(
  value: unknown,
  field: string,
): { ok: true; value: boolean } | { ok: false; error: string } {
  if (value === undefined) {
    return { ok: true, value: false };
  }
  if (typeof value !== "boolean") {
    return { ok: false, error: `${field} must be a boolean` };
  }
  return { ok: true, value };
}

function parseSandboxRecreateParams(
  params: Record<string, unknown> | undefined,
): { ok: true; value: ParsedSandboxRecreateParams } | { ok: false; error: string } {
  if (
    params !== undefined &&
    (params === null || typeof params !== "object" || Array.isArray(params))
  ) {
    return { ok: false, error: "params must be an object" };
  }
  const record = params ?? {};
  const unknownKeys = Object.keys(record).filter((key) => !SANDBOX_RECREATE_PARAM_KEYS.has(key));
  if (unknownKeys.length > 0) {
    return {
      ok: false,
      error: `unknown sandbox.recreate parameter(s): ${unknownKeys.join(", ")}`,
    };
  }
  const sessionKey = parseOptionalNonEmptyString(record.sessionKey, "sessionKey");
  if (!sessionKey.ok) {
    return sessionKey;
  }
  const agent = parseOptionalNonEmptyString(record.agent, "agent");
  if (!agent.ok) {
    return agent;
  }
  const all = parseOptionalBoolean(record.all, "all");
  if (!all.ok) {
    return all;
  }
  const browser = parseOptionalBoolean(record.browser, "browser");
  if (!browser.ok) {
    return browser;
  }

  const selectedScopes = [Boolean(sessionKey.value), Boolean(agent.value), all.value].filter(
    Boolean,
  ).length;
  if (selectedScopes !== 1) {
    return { ok: false, error: "choose exactly one sandbox scope: sessionKey, agent, or all" };
  }

  const scope: SandboxRecreateScope = all.value
    ? { all: true }
    : sessionKey.value
      ? { sessionKey: sessionKey.value }
      : { agent: agent.value! };

  return { ok: true, value: { scope, browser: browser.value } };
}

export const sandboxHandlers: GatewayRequestHandlers = {
  "sandbox.recreate": async (options) => {
    const { params, respond, context } = options;
    const parsed = parseSandboxRecreateParams(params);
    if (!parsed.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, parsed.error));
      return;
    }

    const { assertCurrent } = readGatewayRequestMutationAuthority(options);
    const result = await recreateSandboxRuntimes({
      scope: parsed.value.scope,
      browser: parsed.value.browser,
      config: context.getRuntimeConfig(),
      assertCurrent,
    });

    respond(true, result, undefined);
  },
};
