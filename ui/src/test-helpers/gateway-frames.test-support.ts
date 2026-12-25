export function gatewayEventFrame<T>(event: string, payload: T) {
  return { type: "event" as const, event, payload };
}

export function gatewaySuccessFrame<T>(id: string, payload: T) {
  return { type: "res" as const, id, ok: true as const, payload };
}

export function gatewayErrorFrame<T>(id: string, error: T) {
  return { type: "res" as const, id, ok: false as const, error };
}
