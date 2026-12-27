import type {
  RealtimeVoiceAgentConsultRunner,
  RealtimeVoiceCloseOptions,
  RealtimeVoiceGatewayControl,
} from "openclaw/plugin-sdk/realtime-voice";
import { extractErrorCode, readErrorName } from "openclaw/plugin-sdk/realtime-voice-provider";
import { readResponseWithLimit } from "openclaw/plugin-sdk/response-limit-runtime";
import { truncateUtf8Prefix } from "openclaw/plugin-sdk/text-utility-runtime";
import { WebSocket } from "openclaw/plugin-sdk/websocket-runtime";
import type {
  OpenAIQuicksilverSocket,
  OpenAIQuicksilverSocketFactory,
} from "./realtime-quicksilver-socket.shared.js";

export async function createAgentCall(params: {
  endpoint: string;
  apiKey: string;
  model: string;
  sdp: string;
  voice?: string;
  instructions?: string;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<{ answerSdp: string; controlUrl: string }> {
  const endpoint = new URL(params.endpoint);
  endpoint.searchParams.set("model", params.model);
  const instructions = params.instructions ?? "";
  if (Buffer.byteLength(instructions) > 8192) {
    throw new Error("Agent call instructions exceed the 8 KiB limit");
  }
  const body = new FormData();
  body.set("sdp", params.sdp);
  body.set("session", JSON.stringify({ mode: "agent", instructions, voice: params.voice }));
  const response = await (params.fetchImpl ?? fetch)(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${params.apiKey}` },
    body,
    signal: params.signal,
    redirect: "error",
  });
  const handlePath = response.headers.get("location");
  const prefix = `${endpoint.pathname}/`;
  if (
    response.status !== 200 ||
    response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
      "application/sdp" ||
    !handlePath?.startsWith(prefix) ||
    !/^[A-Za-z0-9_-]+$/u.test(handlePath.slice(prefix.length))
  ) {
    await response.body?.cancel();
    throw new Error(
      `Realtime agent call did not return an SDP answer and a local call handle (${response.status})`,
    );
  }
  const control = new URL(endpoint.origin);
  control.protocol = "wss:";
  control.pathname = `${handlePath}/control`;
  const answerSdp = (
    await readResponseWithLimit(response, 256 * 1024, { signal: params.signal })
  ).toString("utf8");
  if (!answerSdp.trim()) {
    throw new Error("Realtime agent call returned an empty SDP answer");
  }
  return { answerSdp, controlUrl: control.href };
}

export function attachAgentCallControl(params: {
  controlUrl: string;
  apiKey: string;
  runAgentConsult: RealtimeVoiceAgentConsultRunner;
  handleDelegationInput?: RealtimeVoiceGatewayControl["handleDelegationInput"];
  onReady: () => void;
  onUnavailable?: () => void;
  onError: (error: Error) => void;
  onClose: () => void;
  initialContext?: string;
  createSocket?: OpenAIQuicksilverSocketFactory;
}) {
  const consultations = new AbortController();
  let closed = false;
  const answers = new Map<string, { task: string; result?: string; acknowledged?: boolean }>();
  const context = params.initialContext?.trim();
  let contextSent = false;
  const openSocket = params.createSocket ?? ((url, opts) => new WebSocket(url, opts));
  let socket: OpenAIQuicksilverSocket;
  let retryCount = 0;
  let reconnect: NodeJS.Timeout | undefined;
  let readyDeadline: NodeJS.Timeout | undefined;
  let ready = false;
  let registered = false;
  const send = (frame: Record<string, string>) => {
    if (!closed && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(frame));
    }
  };
  const close = (options?: RealtimeVoiceCloseOptions) => {
    if (closed) {
      return;
    }
    clearTimeout(reconnect);
    clearTimeout(readyDeadline);
    send({ type: "session.close" });
    closed = true;
    ready = false;
    // Hangup and voice replacement detach accepted work. Only an explicit stop cancels it.
    if (options?.disposition === "abort") {
      consultations.abort();
    }
    answers.clear();
    socket.close();
  };
  const fail = () => {
    if (closed) {
      return;
    }
    close();
    params.onError(new Error("Realtime agent control connection failed"));
    params.onClose();
  };
  const startReadyDeadline = () => {
    clearTimeout(readyDeadline);
    readyDeadline = setTimeout(fail, 15_000).unref();
  };
  const markUnavailable = () => {
    if (ready) {
      ready = false;
      startReadyDeadline();
      params.onUnavailable?.();
    }
  };
  function connect() {
    if (closed) {
      return;
    }
    socket = openSocket(params.controlUrl, {
      headers: { Authorization: `Bearer ${params.apiKey}` },
      maxPayload: 128 * 1024,
    });
    const current = socket;
    registered = false;
    startReadyDeadline();
    // ws reports a transport error before its close event. The close code owns recovery.
    current.on("error", () => {});
    current.on("close", (code) => {
      if (closed || current !== socket) {
        return;
      }
      markUnavailable();
      clearTimeout(readyDeadline);
      if ([1001, 1006, 1012, 1013].includes(code) && retryCount < 2) {
        retryCount += 1;
        reconnect = setTimeout(connect, retryCount * 250).unref();
        return;
      }
      if (code !== 1000) {
        fail();
        return;
      }
      close();
      params.onClose();
    });
    current.on("message", (data, binary) => {
      if (closed || current !== socket) {
        return;
      }
      let event: Record<string, unknown>;
      try {
        if (binary) {
          throw new Error();
        }
        const message: unknown = JSON.parse(
          (Array.isArray(data)
            ? Buffer.concat(data)
            : Buffer.isBuffer(data)
              ? data
              : Buffer.from(data)
          ).toString(),
        );
        if (!message || typeof message !== "object" || !("type" in message)) {
          throw new Error();
        }
        event = message as Record<string, unknown>;
      } catch {
        fail();
        return;
      }
      switch (event.type) {
        case "controller.registered":
          registered = true;
          break;
        case "agent.ready":
          if (!registered) {
            fail();
            return;
          }
          if (!ready) {
            clearTimeout(readyDeadline);
            ready = true;
            if (context && !contextSent) {
              send({ type: "session.context.append", text: truncateUtf8Prefix(context, 16384) });
              contextSent = true;
            }
            for (const [id, entry] of answers) {
              if (entry.result !== undefined && !entry.acknowledged) {
                send({ type: "delegation.result", request_id: id, text: entry.result });
              }
            }
            params.onReady();
          }
          break;
        case "provider.unavailable":
          markUnavailable();
          break;
        case "delegation.created": {
          const id = event.request_id;
          if (
            !ready ||
            typeof id !== "string" ||
            !id ||
            typeof event.task !== "string" ||
            !event.task.trim()
          ) {
            fail();
            return;
          }
          const task = event.task;
          const existing = answers.get(id);
          if (existing) {
            if (task !== existing.task) {
              fail();
              return;
            }
            if (existing.result !== undefined) {
              send({ type: "delegation.result", request_id: id, text: existing.result });
            }
            return;
          }
          if (answers.size >= 32) {
            fail();
            return;
          }
          const entry: { task: string; result?: string } = { task };
          answers.set(id, entry);
          const respond = (text: string) => {
            if (closed || entry.result !== undefined) {
              return;
            }
            if (!text.trim()) {
              fail();
              return;
            }
            entry.result = truncateUtf8Prefix(text, 16384);
            if (ready) {
              send({ type: "delegation.result", request_id: id, text: entry.result });
            }
          };
          void Promise.resolve()
            .then(async () => {
              if (closed) {
                return;
              }
              const admission = params.handleDelegationInput?.(task, respond);
              if (admission === "control" || closed) {
                return;
              }
              try {
                const { text } = await params.runAgentConsult({
                  prompt: task,
                  signal: consultations.signal,
                });
                respond(text);
              } catch (error) {
                // A spoken stop cancels the Gateway's run, not the voice call.
                if (
                  readErrorName(error) !== "AbortError" &&
                  extractErrorCode(error) !== "ABORT_ERR"
                ) {
                  throw error;
                }
                respond("The request was canceled.");
              }
            })
            .catch(fail);
          break;
        }
        case "delegation.ack": {
          if (typeof event.request_id === "string") {
            const entry = answers.get(event.request_id);
            if (entry) {
              entry.acknowledged = true;
            }
          }
          break;
        }
        case "error":
          if (event.code === "provider_busy") {
            // A previous controller may still be settling its write. Reattach and let the router
            // replay any unacknowledged delegation against this call's cached answer.
            current.close(1001, "reattach");
            break;
          }
          if (event.code === "provider_unavailable") {
            markUnavailable();
            break;
          }
          fail();
          break;
      }
    });
  }
  connect();
  return {
    close,
    sendUserMessage(text: string) {
      if (!ready) {
        throw new Error("Realtime agent is not ready");
      }
      send({ type: "session.context.append", text: truncateUtf8Prefix(text, 16384) });
    },
  };
}
