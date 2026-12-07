import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { getRpcSourceForGateway } from "../../sessions/session-controller.rpc-sources.js";
import {
  acceptGatewayDeviceSourceAuthority,
  bindGatewayDeviceRevocation,
  readGatewayDeviceSourceAuthority,
  retainGatewayDeviceRevocation,
} from "../device-revocation.js";
import { admitOperatorTurnModel } from "../operator-admission.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import { retainGatewayOperatorRun } from "../operator-run-cancellation.js";
import type { GatewayRequestHandlerOptions } from "../server-methods/types.js";

/** Retain the authenticated source at ingress; audio replacement is not revocation. */
export async function retainTalkClientRunAuthority(
  params: Pick<GatewayRequestHandlerOptions, "client" | "context" | "hasCurrentClientAuthority">,
) {
  const captured = await prepareGatewayOperatorRunAuthority({
    ...params,
    client: params.client ?? null,
  });
  let releaseDevice: ReturnType<typeof retainGatewayDeviceRevocation>;
  try {
    releaseDevice = retainGatewayDeviceRevocation(params.hasCurrentClientAuthority);
  } catch (error) {
    captured?.release();
    throw error;
  }
  const sourceCurrent = readGatewayDeviceSourceAuthority(params.hasCurrentClientAuthority);
  const committedSource =
    sourceCurrent && bindGatewayDeviceRevocation(sourceCurrent, params.hasCurrentClientAuthority);
  const client =
    params.client && captured
      ? {
          ...params.client,
          internal: { ...params.client.internal, operatorRunAuthority: captured.authority },
        }
      : params.client;
  let released = false;
  return {
    operatorAuthority: captured?.authority,
    admitProviderModel(resolution: TalkProviderModelResolution, requested: TalkModelRequest) {
      const authority = captured?.authority;
      if (authority?.modelPolicy) {
        const model =
          normalizeOptionalString(resolution.providerConfig.model) ??
          resolution.provider.defaultModel;
        admitOperatorTurnModel(
          authority,
          model
            ? {
                provider: resolution.provider.id,
                model,
                configuredDefault: !requested.provider?.trim() && !requested.model?.trim(),
              }
            : undefined,
        );
      }
    },
    assertCurrent() {
      if (released || sourceCurrent?.() === false) {
        throw new Error("Talk caller source ended or changed. Start a new request.");
      }
    },
    accept() {
      // Retention during provider setup is not acceptance. The logical voice
      // owner calls this only after its final request/target commit checks.
      if (released || params.hasCurrentClientAuthority?.() === false) {
        throw new Error("Talk caller source is no longer current for admission");
      }
      acceptGatewayDeviceSourceAuthority(params.hasCurrentClientAuthority);
    },
    async retainRun(runId: string) {
      if (released || sourceCurrent?.() === false) {
        throw new Error("Talk caller source ended or changed. Start a new request.");
      }
      const retained = await retainGatewayOperatorRun({
        client: client ?? null,
        context: params.context,
        hasCurrentClientAuthority: committedSource,
        runId,
        entry: getRpcSourceForGateway(runId, params.context.resolveGatewayContext),
      });
      const assertSourceCurrent = () => {
        retained.authority?.signal?.throwIfAborted();
      };
      try {
        assertSourceCurrent();
        retained.armCancellation();
        return { ...retained, assertSourceCurrent };
      } catch (error) {
        retained.release();
        throw error;
      }
    },
    release() {
      if (!released) {
        released = true;
        captured?.release();
        releaseDevice?.();
      }
    },
  };
}

export type TalkClientRunAuthority = Awaited<ReturnType<typeof retainTalkClientRunAuthority>>;

type TalkModelRequest = { provider?: string; model?: string };
type TalkProviderModelResolution = {
  provider: { id: string; defaultModel?: string };
  providerConfig: Record<string, unknown>;
};

export async function admitTalkTranscriptionModel(
  params: Parameters<typeof retainTalkClientRunAuthority>[0],
  resolution: TalkProviderModelResolution | { file: unknown },
  requested: TalkModelRequest,
) {
  if ("provider" in resolution) {
    const authority = await retainTalkClientRunAuthority(params);
    try {
      authority.admitProviderModel(resolution, requested);
    } finally {
      authority.release();
    }
  }
}
