import type {
  GetInferenceProfileCommandInput,
  ListInferenceProfilesCommandInput,
} from "@aws-sdk/client-bedrock";
import { buildTimeoutAbortSignal } from "openclaw/plugin-sdk/extension-shared";
import { bedrockCredentialDefaultProvider } from "./aws-credential-refresh.js";

const BEDROCK_CONTROL_PLANE_REQUEST_TIMEOUT_MS = 30_000;

export type BedrockControlPlaneSdk = Awaited<ReturnType<typeof loadBedrockControlPlaneSdk>>;

export async function loadBedrockControlPlaneSdk() {
  const {
    BedrockClient,
    GetInferenceProfileCommand,
    ListFoundationModelsCommand,
    ListInferenceProfilesCommand,
  } = await import("@aws-sdk/client-bedrock");
  return {
    createClient: (region?: string, signal?: AbortSignal) =>
      new BedrockClient({
        ...(region ? { region } : {}),
        credentialDefaultProvider: (init) => bedrockCredentialDefaultProvider(init, signal),
      }),
    createGetInferenceProfileCommand: (input: GetInferenceProfileCommandInput) =>
      new GetInferenceProfileCommand(input),
    createListFoundationModelsCommand: () => new ListFoundationModelsCommand({}),
    createListInferenceProfilesCommand: (input: ListInferenceProfilesCommandInput) =>
      new ListInferenceProfilesCommand(input),
  };
}

export type BedrockControlPlaneRequestScope = {
  signal: AbortSignal;
  track: (signal: AbortSignal) => () => void;
  abort: (reason?: unknown) => void;
};

export function createBedrockControlPlaneRequestScope(): BedrockControlPlaneRequestScope {
  const controller = new AbortController();
  const live = new Set<AbortSignal>();
  const release = (signal: AbortSignal) => {
    if (!live.delete(signal)) {
      return;
    }
    if (signal.aborted && live.size === 0) {
      controller.abort(signal.reason);
    }
  };
  return {
    signal: controller.signal,
    track(signal) {
      if (controller.signal.aborted) {
        return () => {};
      }
      live.add(signal);
      const onAbort = () => release(signal);
      signal.addEventListener("abort", onAbort, { once: true });
      return () => {
        signal.removeEventListener("abort", onAbort);
        release(signal);
      };
    },
    abort(reason) {
      controller.abort(reason);
    },
  };
}

export async function runBedrockControlPlaneRequest<T>(params: {
  operation: string;
  signal?: AbortSignal;
  track?: BedrockControlPlaneRequestScope["track"];
  send: (options: { abortSignal?: AbortSignal }) => Promise<T>;
}): Promise<T> {
  const { signal, cleanup } = buildTimeoutAbortSignal({
    timeoutMs: BEDROCK_CONTROL_PLANE_REQUEST_TIMEOUT_MS,
    signal: params.signal,
    operation: params.operation,
  });
  let release: (() => void) | undefined;
  try {
    signal?.throwIfAborted();
    release = signal && params.track ? params.track(signal) : undefined;
    const response = await params.send({ abortSignal: signal });
    signal?.throwIfAborted();
    return response;
  } finally {
    release?.();
    cleanup();
  }
}
