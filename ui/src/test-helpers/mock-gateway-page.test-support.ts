import { expectDefined } from "@openclaw/normalization-core";
import { JSDOM } from "jsdom";
import { it } from "vitest";
import type { MockGatewayWindow } from "./control-ui-e2e-contract.ts";
import {
  createControlUiMockGatewayInitScript,
  type ControlUiMockGatewayScenario,
} from "./control-ui-e2e.ts";

type ResponseFrame = {
  type: "res";
  id: string;
  event?: never;
  ok: boolean;
  payload?: unknown;
  error?: { message: string };
};

type GatewayFrame = ResponseFrame | { type: "event"; event: string; id?: never; payload?: unknown };

type RecordedSocket = {
  frames: GatewayFrame[];
  send: (id: string, method: string, params?: unknown) => void;
  request: (id: string, method: string, params: unknown) => Promise<Record<string, unknown>>;
};

type MockGatewayPage = {
  window: Window & typeof globalThis;
  execute: (script: string) => void;
  connect: (url?: string) => RecordedSocket;
  responses: ResponseFrame[];
  close: () => void;
};

export function flushMockTimers(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

export async function connectMockGateway(
  page: MockGatewayPage,
  scenario: ControlUiMockGatewayScenario = {},
  url?: string,
) {
  page.execute(createControlUiMockGatewayInitScript(scenario));
  const socket = page.connect(url);
  await flushMockTimers();
  const gateway = expectDefined(
    (page.window as MockGatewayWindow).openclawControlUiE2eGateway,
    "Mock Gateway was not installed",
  );
  return { ...socket, gateway };
}

export const mockGatewayTest = it.extend<{ gatewayPage: MockGatewayPage }>({
  gatewayPage: async ({ task }, use) => {
    const dom = new JSDOM("", { url: "http://mock-control-ui/", runScripts: "outside-only" });
    dom.window.structuredClone = structuredClone;
    dom.window.addEventListener = dom.window.addEventListener.bind(undefined);
    const responses: ResponseFrame[] = [];
    try {
      await use({
        window: dom.window as unknown as Window & typeof globalThis,
        execute: (script) => {
          dom.window.eval(`${script}\n//# sourceURL=mock-gateway:${encodeURIComponent(task.name)}`);
        },
        connect: (url = "ws://mock-gateway") => {
          const socket = new dom.window.WebSocket(url);
          const frames: GatewayFrame[] = [];
          socket.addEventListener("message", (event) => {
            const frame = JSON.parse(String(event.data)) as GatewayFrame;
            frames.push(frame);
            if (frame.type === "res") {
              responses.push(frame);
            }
          });
          const send = (id: string, method: string, params?: unknown) =>
            socket.send(JSON.stringify({ type: "req", id, method, params }));
          return {
            frames,
            send,
            request: async (id, method, params) => {
              send(id, method, params);
              await flushMockTimers();
              const response = frames.find((frame) => frame.type === "res" && frame.id === id);
              if (!response) {
                throw new Error(`No mock response for ${method}`);
              }
              return response.payload as Record<string, unknown>;
            },
          };
        },
        responses,
        close: () => dom.window.close(),
      });
    } finally {
      dom.window.close();
    }
  },
});
