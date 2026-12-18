import type { Page } from "playwright";
import type {
  ControlUiMockGateway,
  ControlUiMockGatewayInstallOptions,
  MockGatewayControls,
  MockGatewayWindow,
} from "./control-ui-e2e-contract.ts";
import {
  captureControlUiE2eFailureDiagnostics,
  type ControlUiE2eDiagnosticEvent,
} from "./control-ui-e2e-diagnostics.ts";
import { controlUiE2eWaitTimeoutMs } from "./control-ui-e2e-readiness.ts";

let mockRequestBindingSequence = 0;

type GatewayMethod = {
  [K in keyof ControlUiMockGateway]: ControlUiMockGateway[K] extends (...args: never[]) => unknown
    ? K
    : never;
}[keyof ControlUiMockGateway];

export async function installMockGatewayScript(
  page: Page,
  script: string,
  options: ControlUiMockGatewayInstallOptions = {},
): Promise<void> {
  const handlers = options.requestHandlers;
  let content = script + (options.afterInitScript ?? "");
  if (handlers) {
    const binding = `__openclawMockRequest${++mockRequestBindingSequence}`;
    await page.exposeBinding(binding, (_source, method: string, params: unknown) =>
      handlers[method]!(params),
    );
    content += `;for (const method of ${JSON.stringify(Object.keys(handlers))}) {
      window.openclawControlUiE2eGateway.setRequestHandler(method, ({ params, respond }) => {
        window[${JSON.stringify(binding)}](method, params).then(respond, (error) => respond({
          __mockError: { code: "MOCK_REQUEST_HANDLER_FAILED", message: String(error) }
        }));
      });
    }`;
  }
  await page.addInitScript({ content });
}

export function createMockGatewayControls(
  page: Page,
  defaultSessionKey: string,
  diagnosticEvents: ControlUiE2eDiagnosticEvent[],
  methodResponses: Record<string, unknown>,
): MockGatewayControls {
  const invoke = async <K extends GatewayMethod>(
    method: K,
    ...args: Parameters<ControlUiMockGateway[K]>
  ): Promise<ReturnType<ControlUiMockGateway[K]>> => {
    const operation: { method: GatewayMethod; args: unknown[] } = { method, args };
    return (await page.evaluate(({ method: targetMethod, args: values }) => {
      const gateway = (window as MockGatewayWindow).openclawControlUiE2eGateway;
      if (!gateway) {
        throw new Error("Mock Gateway is not installed");
      }
      return Reflect.apply(
        gateway[targetMethod] as (...params: unknown[]) => unknown,
        gateway,
        values,
      );
    }, operation)) as ReturnType<ControlUiMockGateway[K]>;
  };
  const emitGatewayEvent: MockGatewayControls["emitGatewayEvent"] = (...args) =>
    invoke("emit", ...args);

  const getRequests = async (
    method?: string,
    match?: Record<string, unknown>,
    options?: { exactParams?: boolean },
  ) =>
    page.evaluate(
      ({ targetMethod, requestMatch, requestOptions }) => {
        const gateway = (window as MockGatewayWindow).openclawControlUiE2eGateway;
        return gateway?.findRequests(targetMethod, requestMatch, requestOptions) ?? [];
      },
      { targetMethod: method, requestMatch: match, requestOptions: options },
    );

  return {
    closeLatest: (...args) => invoke("closeLatest", ...args),
    deliverLatest: (...args) => invoke("deliverLatest", ...args),
    deferNext: (...args) => invoke("deferNext", ...args),
    async emitChatFinal(params) {
      await emitGatewayEvent("chat", {
        message: {
          content: [{ text: params.text, type: "text" }],
          role: "assistant",
          timestamp: Date.now(),
        },
        runId: params.runId,
        sessionKey: params.sessionKey ?? defaultSessionKey,
        state: "final",
      });
    },
    emitGatewayEvent,
    getRequests,
    getSessionRow: (...args) => invoke("getSessionRow", ...args),
    setSessionRow: (...args) => invoke("setSessionRow", ...args),
    getSocketCount: () =>
      page.evaluate(
        () => (window as MockGatewayWindow).openclawControlUiE2eGateway?.socketCount() ?? 0,
      ),
    getSocketUrls: () =>
      page.evaluate(
        () => (window as MockGatewayWindow).openclawControlUiE2eGateway?.socketUrls() ?? [],
      ),
    rejectDeferred: (...args) => invoke("rejectDeferred", ...args),
    resolveDeferred: (...args) => invoke("resolveDeferred", ...args),
    suspendLatest: () => invoke("suspendLatest"),
    setOnline: (...args) => invoke("setOnline", ...args),
    setGatewayBootId: (...args) => invoke("setGatewayBootId", ...args),
    setServerBuildId: (...args) => invoke("setServerBuildId", ...args),
    setOperatorScopes: (...args) => invoke("setOperatorScopes", ...args),
    setHistoryMessages: (...args) => invoke("setHistoryMessages", ...args),
    setMethodDelay: (...args) => invoke("setMethodDelay", ...args),
    async setMethodResponse(method, payload) {
      methodResponses[method] = payload;
      await invoke("setMethodResponse", method, payload);
    },
    setSessionsListResponse: (...args) => invoke("setSessionsListResponse", ...args),
    setSessionSharingPolicy: (...args) => invoke("setSessionSharingPolicy", ...args),
    async waitForRequest(method, options) {
      const deadline = Date.now() + controlUiE2eWaitTimeoutMs;
      const { after, match, exactParams } = options ?? {};
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await page.waitForFunction(
            ({ targetMethod, priorCount, requestMatch, requestOptions }) => {
              const gateway = (window as MockGatewayWindow).openclawControlUiE2eGateway;
              const matching =
                gateway?.findRequests(targetMethod, requestMatch, requestOptions) ?? [];
              return matching.length > priorCount;
            },
            {
              targetMethod: method,
              priorCount: after ?? 0,
              requestMatch: match,
              requestOptions: { exactParams },
            },
            { polling: 25, timeout: Math.max(1, deadline - Date.now()) },
          );
          const request = await page.evaluate(
            ({ targetMethod, requestMatch, requestOptions, index }) => {
              const gateway = (window as MockGatewayWindow).openclawControlUiE2eGateway;
              const matching =
                gateway?.findRequests(targetMethod, requestMatch, requestOptions) ?? [];
              return matching.at(index ?? -1);
            },
            {
              targetMethod: method,
              requestMatch: match,
              requestOptions: { exactParams },
              index: after,
            },
          );
          if (request) {
            return request;
          }
        } catch (error) {
          const contextReset =
            error instanceof Error &&
            (error.message.includes("Execution context was destroyed") ||
              error.message.includes("Cannot find context with specified id"));
          if (contextReset && attempt === 0 && !page.isClosed()) {
            continue;
          }
          if (error instanceof Error && error.name === "TimeoutError") {
            await captureControlUiE2eFailureDiagnostics(page, {
              error,
              label: method,
              pageEvents: diagnosticEvents,
            });
          }
          throw error;
        }
      }
      throw new Error(`No mock Gateway request found for ${method}`);
    },
  };
}
