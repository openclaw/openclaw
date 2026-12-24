export type LegacyDeviceIdentitySource = {
  identityKey: "primary" | "node" | "shareExtension";
  sourcePath: string;
  claimPath: string;
  nativeClaimPath: string;
  consumed?: boolean;
  hasLegacy: boolean;
  hasInvalidCanonical: boolean;
};

export type LegacyDeviceIdentityDetection = {
  sources: LegacyDeviceIdentitySource[];
  hasLegacy: boolean;
  hasInvalidCanonical: boolean;
};
