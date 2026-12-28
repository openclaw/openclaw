import type { AcpxRuntime as UpstreamRuntime } from "acpx/runtime";
import { createLazyRuntimeMethodBinder } from "openclaw/plugin-sdk/lazy-runtime";
import type {
  AcpRuntime,
  AcpRuntimeCapabilities,
  AcpRuntimeHandle,
  AcpRuntimeTurn,
  AcpRuntimeTurnInput,
} from "../runtime-api.js";

export type CompleteAcpRuntimeTurn = AcpRuntimeTurn &
  Required<Pick<AcpRuntimeTurn, "promptStarted">>;

export type CompleteAcpRuntime = Omit<
  AcpRuntime,
  | "ensureSession"
  | "startTurn"
  | "getStatus"
  | "setConfigOption"
  | "prepareFreshSession"
  | "getCapabilities"
> &
  Required<Pick<AcpRuntime, "setMode" | "doctor">> & {
    ensureSession(
      input: Parameters<AcpRuntime["ensureSession"]>[0] & {
        onPreflightRelease?: (release: () => Promise<void>) => void;
        sessionOptions?: { systemPrompt?: { append: string } };
      },
    ): ReturnType<AcpRuntime["ensureSession"]>;
    startTurn(input: AcpRuntimeTurnInput): CompleteAcpRuntimeTurn;
    getCapabilities(
      input?: Parameters<NonNullable<AcpRuntime["getCapabilities"]>>[0],
    ): Promise<AcpRuntimeCapabilities & { steer?: boolean }>;
    steerTurn: UpstreamRuntime["steerTurn"];
    getStatus: UpstreamRuntime["getStatus"];
    setModel: UpstreamRuntime["setModel"];
    setConfigOption(
      input: Parameters<NonNullable<AcpRuntime["setConfigOption"]>>[0] &
        Parameters<UpstreamRuntime["setConfigOption"]>[0],
    ): ReturnType<NonNullable<AcpRuntime["setConfigOption"]>>;
    prepareFreshSession(
      input:
        | Parameters<NonNullable<AcpRuntime["prepareFreshSession"]>>[0]
        | Parameters<UpstreamRuntime["prepareFreshSession"]>[0],
    ): Promise<void>;
    findSession(input: {
      sessionKey: string;
      agent: string;
      agentId?: string;
    }): ReturnType<UpstreamRuntime["findSession"]>;
    findSessionLaunch(input: {
      sessionKey: string;
      agentId: string;
    }): Promise<string[] | undefined>;
    advertisesHttpMcp(input: { handle: AcpRuntimeHandle }): Promise<boolean>;
    advertisesAntigravity(input: { handle: AcpRuntimeHandle }): Promise<boolean>;
    advertisesSystemPromptAppend(input: { handle: AcpRuntimeHandle }): Promise<boolean>;
    shutdown(): Promise<void>;
  };

function lazyStartRuntimeTurn(
  resolveRuntime: () => Promise<CompleteAcpRuntime>,
  input: AcpRuntimeTurnInput,
): CompleteAcpRuntimeTurn {
  const turnPromise = resolveRuntime().then((runtime) => runtime.startTurn(input));
  return {
    requestId: input.requestId,
    get promptStarted() {
      return turnPromise.then((turn) => turn.promptStarted);
    },
    events: {
      async *[Symbol.asyncIterator]() {
        yield* (await turnPromise).events;
      },
    },
    result: turnPromise.then((turn) => turn.result),
    cancel(inputArgs) {
      return turnPromise.then((turn) => turn.cancel(inputArgs));
    },
    closeStream(inputArgs) {
      return turnPromise.then((turn) => turn.closeStream(inputArgs));
    },
  };
}

export function createLazyAcpRuntimeProxy(
  resolveRuntime: () => Promise<CompleteAcpRuntime>,
): CompleteAcpRuntime {
  const bind = createLazyRuntimeMethodBinder(resolveRuntime);
  return {
    ownerAwareSessions: 1,
    findSession: bind((runtime) => runtime.findSession.bind(runtime)),
    findSessionLaunch: bind((runtime) => runtime.findSessionLaunch.bind(runtime)),
    advertisesHttpMcp: bind((runtime) => runtime.advertisesHttpMcp.bind(runtime)),
    advertisesAntigravity: bind((runtime) => runtime.advertisesAntigravity.bind(runtime)),
    advertisesSystemPromptAppend: bind((runtime) =>
      runtime.advertisesSystemPromptAppend.bind(runtime),
    ),
    shutdown: bind((runtime) => runtime.shutdown.bind(runtime)),
    ensureSession: bind((runtime) => runtime.ensureSession.bind(runtime)),
    startTurn(input) {
      return lazyStartRuntimeTurn(resolveRuntime, input);
    },
    async *runTurn(input) {
      yield* (await resolveRuntime()).runTurn(input);
    },
    getCapabilities: bind((runtime) => runtime.getCapabilities.bind(runtime)),
    steerTurn: bind((runtime) => runtime.steerTurn.bind(runtime)),
    getStatus: bind((runtime) => runtime.getStatus.bind(runtime)),
    setMode: bind((runtime) => runtime.setMode.bind(runtime)),
    setModel: bind((runtime) => runtime.setModel.bind(runtime)),
    setConfigOption: bind((runtime) => runtime.setConfigOption.bind(runtime)),
    doctor: bind((runtime) => runtime.doctor.bind(runtime)),
    prepareFreshSession: bind((runtime) => runtime.prepareFreshSession.bind(runtime)),
    cancel: bind((runtime) => runtime.cancel.bind(runtime)),
    close: bind((runtime) => runtime.close.bind(runtime)),
  };
}
