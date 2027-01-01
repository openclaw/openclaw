export function expectedThinking(requestedLevel: string, level: string, supported: boolean) {
  return { requestedLevel, level, supported };
}

export function expectedProfileThinking(requestedLevel: string, level: string, supported: boolean) {
  return { requestedLevel, level, supported, requestedProfileDefault: true };
}
