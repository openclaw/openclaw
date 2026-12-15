/** A run failure whose notice was built by a trusted terminal presenter and is shown as is. */
export class AgentRunTerminalNoticeError extends Error {
  override name = "AgentRunTerminalNoticeError";

  constructor(readonly notice: string) {
    super(notice);
  }
}
