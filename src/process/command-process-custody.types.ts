export type CommandProcessIdentity = { pid: number; startedAt: number | null };

export type CommandProcessCustody = {
  reserve(argv: readonly string[]): {
    spawned(identity: CommandProcessIdentity): void;
    settled(): void;
  };
};
