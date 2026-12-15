import path from "node:path";

export function fitsBrokerSocketPath(directory: string, socketName: string): boolean {
  return process.platform === "win32" || Buffer.byteLength(path.join(directory, socketName)) <= 103;
}
