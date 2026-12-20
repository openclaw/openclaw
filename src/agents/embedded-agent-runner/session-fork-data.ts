export const isRawJson =
  "isRawJSON" in JSON && typeof JSON.isRawJSON === "function" ? JSON.isRawJSON : undefined;

const isPlainContainer = (value: unknown): value is Record<string, unknown> | unknown[] =>
  Array.isArray(value) ||
  (typeof value === "object" &&
    value !== null &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)));

const isTransportHandle = (value: unknown) =>
  typeof value === "function" ||
  (typeof value === "object" && value !== null && !isPlainContainer(value));

// Copy mutable request data for policy and fork boundaries. A fork keeps its
// own transport handles. A policy working copy keeps those of the source.
export function replayData(sent: unknown, own: unknown): unknown {
  // Raw JSON values are immutable. Spreading one destroys its serialization brand.
  if (isRawJson?.(sent)) {
    return sent;
  }
  if (isTransportHandle(sent)) {
    return own;
  }
  if (!isPlainContainer(sent)) {
    return sent;
  }
  const ownRecord: Record<string, unknown> = isPlainContainer(own) ? Object(own) : {};
  if (Array.isArray(sent)) {
    return sent.map((item, index) => replayData(item, sent === own ? item : ownRecord[index]));
  }
  const copy: Record<string, unknown> = { ...sent };
  for (const name of Object.keys(copy)) {
    const value = copy[name];
    const replayed = replayData(value, sent === own ? value : ownRecord[name]);
    if (replayed === undefined && sent !== own) {
      delete copy[name];
    } else {
      copy[name] = replayed;
    }
  }
  if (sent === own) {
    return copy;
  }
  for (const [name, value] of Object.entries(ownRecord)) {
    if (!(name in copy) && isTransportHandle(value)) {
      copy[name] = value;
    }
  }
  return copy;
}
