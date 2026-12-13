export class InboundDedupePendingError extends Error {
  constructor() {
    super("Inbound message is still owned by a pending dispatch");
  }
}
