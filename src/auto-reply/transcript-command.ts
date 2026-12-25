const transcriptCommand = Symbol.for("openclaw.transcriptCommand");

export function markTranscriptCommand(ctx: object, fromTranscript: boolean): void {
  Object.assign(ctx, { [transcriptCommand]: fromTranscript });
}

export function isTranscriptCommand(ctx: object): boolean {
  return Reflect.get(ctx, transcriptCommand) === true;
}
