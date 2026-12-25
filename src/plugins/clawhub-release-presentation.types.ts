export type ClawHubReleaseArtwork = {
  packageIcon?: string;
  publisherIcon?: string;
  // Exact pins do not need a package read unless the icon route needs fallback art.
  packageLookup?: { verifiedVersion?: string };
};
