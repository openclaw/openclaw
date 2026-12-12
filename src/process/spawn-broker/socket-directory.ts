import path from "node:path";

/** Darwin's shorter sockaddr_un budget also covers Linux output/resource sockets. */
export const BROKER_SOCKET_PATH_LIMIT_BYTES = 103;

export function fitsBrokerSocketPath(directory: string, socketName: string): boolean {
  return (
    process.platform === "win32" ||
    Buffer.byteLength(path.join(directory, socketName)) <= BROKER_SOCKET_PATH_LIMIT_BYTES
  );
}

export function socketFallbackAllocationError(
  kind: string,
  configuredTempDirectory: string,
  cause: unknown,
): Error {
  const detail = cause instanceof Error ? cause.message : String(cause);
  const error = new Error(
    `${kind} cannot be created: the configured temp directory ${configuredTempDirectory} is ` +
      `${Buffer.byteLength(configuredTempDirectory)} bytes, too long for a Unix socket path ` +
      `(at most ${BROKER_SOCKET_PATH_LIMIT_BYTES} bytes including the socket name), and the ` +
      `/tmp fallback failed: ${detail}. Set TMPDIR to a shorter directory.`,
    { cause },
  );
  if (cause instanceof Error && typeof (cause as NodeJS.ErrnoException).code === "string") {
    (error as NodeJS.ErrnoException).code = (cause as NodeJS.ErrnoException).code;
  }
  return error;
}
