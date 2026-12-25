export type HeaderPair = [name: string, value: string];

export type HttpRequestHead = { kind: "http"; method: string; path: string; headers: HeaderPair[] };
export type WsRequestHead = {
  kind: "ws";
  path: string;
  headers: HeaderPair[];
  protocols: string[];
};
export type TunnelRequestHead = HttpRequestHead | WsRequestHead;

export type HttpResponseHead = { status: number; headers: HeaderPair[] };
export type WsAcceptHead = { status: 101; protocol: string | null };
export type TunnelResponseHead = HttpResponseHead | WsAcceptHead;

export type WsMessage =
  | { op: "text"; data: Uint8Array }
  | { op: "binary"; data: Uint8Array }
  | { op: "close"; code: number | null; reason: string };
