import { hasEmbedderTransport } from "../../app/remote-ingress.ts";

export function openDesktopSocket(url: string): WebSocket {
  const carried = hasEmbedderTransport()
    ? window["__openclawTransport"]?.createWebSocket(url)
    : undefined;
  if (!carried) {
    return new WebSocket(url);
  }
  const send = carried.send.bind(carried);
  carried.send = (data) =>
    send(
      ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice()
        : data,
    );
  return carried;
}
