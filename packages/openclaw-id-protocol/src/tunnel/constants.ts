export const TUNNEL_ALPN = "openclaw/tunnel/1";

export const FRAME_HEADER_BYTES = 4;
export const MAX_FRAME_BYTES = 32 * 1024 * 1024;
export const MAX_HTTP_DATA_FRAME_BYTES = 1024 * 1024;
export const MAX_HEAD_FRAME_BYTES = 64 * 1024;

export const MAX_CONCURRENT_STREAMS = 64;
export const HEAD_TIMEOUT_MS = 10_000;
export const HTTP_STREAM_IDLE_TIMEOUT_MS = 120_000;

export const CLIENT_KEEP_ALIVE_MS = 1_000;
export const LIVENESS_SILENCE_MS = 3_000;
export const LIVENESS_PROBE_TIMEOUT_MS = 5_000;
export const LIVENESS_REPROBE_MS = 5_000;
export const ADMISSION_WAIT_MS = 500;
export const RELAY_DENIAL_BACKOFF_INITIAL_MS = 10_000;
export const RELAY_DENIAL_BACKOFF_MAX_MS = 120_000;
export const SHUTDOWN_GRACE_MS = 2_000;

export const CONNECTION_CLOSE = {
  shutdown: 0,
  not_a_member: 1,
  revoked: 2,
  claw_lost: 10,
} as const;

export const STREAM_RESET = {
  gateway_unreachable: 3,
  bad_request: 4,
} as const;

export const WS_OPCODE = {
  text: 1,
  binary: 2,
  close: 8,
} as const;

export const SYNTHETIC_PEER_PREFIX = "fd69:726f:6800";
