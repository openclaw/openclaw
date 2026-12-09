import fs from "node:fs";

const append = (filePath, value) => {
  fs.appendFileSync(filePath, `${JSON.stringify(value)}\n`);
};

export default {
  id: "qa-voice-call-runtime",
  register(api, sendReceipt) {
    // This fixture observes receipts issued by the actual voice service. It never
    // creates a receipt, supplies requester facts, or turns a locator into authority.
    api.registerGatewayMethod("qa.voiceCall.custody", async ({ params, respond }) => {
      const coordinator = globalThis[Symbol.for("openclaw.voice-call.runtimeCoordinator")];
      const runtime = await coordinator?.current?.ensureRuntime();
      const manager = runtime?.manager;
      const callId = typeof params?.callId === "string" ? params.callId : "";
      const accepted = manager?.acceptedCalls;
      if (!callId || !accepted) {
        respond(false, undefined, {
          code: "UNAVAILABLE",
          message: "Voice Call accepted-work owner unavailable",
        });
        return;
      }
      const identity = await accepted.lookupCall(callId);
      if (!identity) {
        respond(true, { status: "missing" });
        return;
      }
      if (params?.dropLocator === true) {
        const call = manager.getCall(callId);
        if (!call) {
          throw new Error("Voice Call fixture cannot change an inactive call");
        }
        await manager.updateCallMetadata(
          call,
          (metadata) => {
            const { placementOperationId: _locator, ...retained } = metadata ?? {};
            return retained;
          },
          { persist: true },
        );
      }
      const outstanding = await accepted.enumerateOutstanding();
      const selected = await manager.withAcceptedCallRecoverySelection(identity, async (row) => ({
        retention: row.kind,
        providerCallId: row.call?.providerCallId,
        placementLocator: row.call?.metadata?.placementOperationId,
        sessionKey: row.call?.sessionKey,
      }));
      respond(true, {
        status: "accepted",
        identity,
        ...selected,
        outstanding: outstanding.some(
          (row) =>
            row.callId === identity.callId &&
            row.placementOperationId === identity.placementOperationId,
        ),
      });
    });
    api.registerRealtimeVoiceProvider({
      id: "qa-voice-call-realtime",
      label: "QA Voice Call Realtime",
      isConfigured: () => true,
      createBrowserSession() {
        throw new Error("Voice Call fixture is bridge-only");
      },
      createBridge(request) {
        append(process.env.OPENCLAW_QA_VOICE_BRIDGE_CALLS_PATH, {
          instructions: request.instructions,
          tools: request.tools?.map((tool) => tool.name) ?? [],
        });
        let connected = false;
        return {
          supportsToolResultContinuation: true,
          async connect() {
            connected = true;
            request.onReady?.();
            request.onTranscript?.("user", "Caller partial transcript context", false);
            setTimeout(() => {
              request.onToolCall?.({
                itemId: "qa-consult-item",
                callId: "qa-consult-call",
                name: "openclaw_agent_consult",
                args: {
                  question: "Use the embedded agent context to identify the caller request.",
                  context: "Realtime provider context marker: VOICE-CONSULT-42",
                },
              });
            }, 10);
          },
          sendAudio() {},
          setMediaTimestamp() {},
          submitToolResult(callId, result, options) {
            const filePath = process.env.OPENCLAW_QA_VOICE_TOOL_RESULTS_PATH;
            append(filePath, { callId, result, options });
            // Media closure can beat the receipt; keep its durable result authoritative.
            sendReceipt(filePath, "tool result appended");
          },
          acknowledgeMark() {},
          close() {
            connected = false;
          },
          isConnected() {
            return connected;
          },
          triggerGreeting() {},
        };
      },
    });
    api.registerGatewayMethod("qa.voiceCall.streamSession", async ({ params, respond }) => {
      const coordinator = globalThis[Symbol.for("openclaw.voice-call.runtimeCoordinator")];
      const runtime = await coordinator?.current?.ensureRuntime();
      const callId = typeof params?.callId === "string" ? params.callId : "";
      const call = runtime?.manager?.getCall?.(callId);
      const issue = runtime?.manager?.streamSessionIssuer;
      if (!runtime || !call || typeof issue !== "function" || !call.providerCallId) {
        respond(false, undefined, {
          code: "UNAVAILABLE",
          message: "Voice Call runtime stream issuer unavailable",
        });
        return;
      }
      const session = issue({
        providerName: "twilio",
        callId,
        from: call.from,
        to: call.to,
        direction: call.direction,
      });
      respond(true, {
        ...session,
        providerCallId: call.providerCallId,
        webhookUrl: runtime.webhookUrl,
      });
    });
  },
};
