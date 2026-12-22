export function compressCoreTarball(
  path: string,
  tarballName: string,
  gzip?: (tar: Buffer) => Uint8Array,
): void;
