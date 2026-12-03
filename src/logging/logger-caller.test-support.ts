export function forwardLog(logger: { error(message: string): unknown }): void {
  logger.error("forwarded caller probe");
}
