export type SpawnInitiation = <T>(launch: () => T, settlement?: Promise<unknown>) => T;
