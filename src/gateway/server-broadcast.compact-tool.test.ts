import { expect, it } from "vitest";
import {
  GATEWAY_CLIENT_CAPS,
  GATEWAY_CLIENT_IDS,
} from "../../packages/gateway-protocol/src/client-info.js";
import { broadcastFor, createBroadcastPeer, eventFrame } from "./server-broadcast.test-support.js";
import { createSessionMessageSubscriberRegistry } from "./server-chat-state.js";

it.each(["agent", "session.tool"])(
  "compacts only opted-in %s frames without live-output demand",
  (event) => {
    const key = "agent:main:work";
    const legacy = [
      GATEWAY_CLIENT_IDS.CONTROL_UI,
      GATEWAY_CLIENT_IDS.IOS_APP,
      GATEWAY_CLIENT_IDS.BROWSER_COPILOT,
    ].map((id) =>
      createBroadcastPeer(id, true, {
        client: { id, mode: "ui", version: "test", platform: "test" },
        caps: [GATEWAY_CLIENT_CAPS.TOOL_EVENTS],
      }),
    );
    const compact = createBroadcastPeer("compact", true, {
      caps: [GATEWAY_CLIENT_CAPS.TOOL_EVENTS, GATEWAY_CLIENT_CAPS.COMPACT_TOOL_EVENTS],
    });
    const subscribers = createSessionMessageSubscriberRegistry();
    for (const peer of [...legacy, compact]) {
      subscribers.subscribe(peer.client.connId, key);
    }
    const { broadcast } = broadcastFor([...legacy, compact], {
      sessionMessageSubscribers: subscribers,
    });
    const progress = {
      sessionKey: key,
      runId: "run",
      stream: "tool",
      data: { phase: "update", name: "exec", toolCallId: "call" },
    };
    const payload = {
      ...progress,
      data: { ...progress.data, partialResult: { text: "full output" } },
      label: "Roster metadata",
      session: { key, label: "Roster metadata" },
    };
    broadcast(event, payload);
    for (const peer of legacy) {
      expect(peer.frames).toEqual([eventFrame(event, payload)]);
    }
    expect(compact.frames).toEqual([eventFrame(event, { ...payload, data: progress.data })]);
    const bytes = (frame: unknown) => Buffer.byteLength(JSON.stringify(frame));
    const saved = bytes(legacy[0]!.frames[0]) - bytes(compact.frames[0]);
    // Removing this fixture’s partial result should save at least 30 JSON bytes.
    expect(saved).toBeGreaterThanOrEqual(30);
    const finished = { ...payload, data: { ...payload.data, phase: "result", result: "done" } };
    broadcast(event, finished);
    expect(compact.frames[1]).toEqual(eventFrame(event, finished, 2));
    subscribers.subscribe("compact", key, { includeLiveToolOutput: true });
    broadcast(event, payload);
    expect(compact.frames[2]).toEqual(eventFrame(event, payload, 3));
  },
);
