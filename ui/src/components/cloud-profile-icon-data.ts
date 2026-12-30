export type CloudProfileIdentity = { providerId: string; providerDisplayId?: string };

const CLOUD_PROVIDERS = new Map<string, { label: string; brand?: string }>([
  ["aws", { label: "AWS", brand: "aws" }],
  ["azure", { label: "Azure", brand: "azure" }],
  ["daytona", { label: "Daytona", brand: "daytona" }],
  ["gcp", { label: "Google Cloud", brand: "gcp" }],
  ["hetzner", { label: "Hetzner", brand: "hetzner" }],
  ["machine0", { label: "Machine0" }],
]);
const CLOUD_ALIASES = new Map([
  ["google", "gcp"],
  ["google-cloud", "gcp"],
  ["docker", "local-container"],
  ["local-docker", "local-container"],
  ["podman", "local-container"],
  ["local-podman", "local-container"],
]);

function cloudProfileBackendId(profile?: CloudProfileIdentity): string {
  const raw = (profile?.providerDisplayId ?? profile?.providerId ?? "").trim().toLowerCase();
  return CLOUD_ALIASES.get(raw) ?? raw;
}

export function cloudProfileLabel(profile: CloudProfileIdentity & { id: string }): string {
  const brand = CLOUD_PROVIDERS.get(cloudProfileBackendId(profile));
  return brand && profile.id.trim().toLowerCase() === cloudProfileBackendId(profile)
    ? brand.label
    : profile.id;
}

export function compareCloudProfiles(
  left: CloudProfileIdentity & { id: string },
  right: CloudProfileIdentity & { id: string },
): number {
  return (
    Number(CLOUD_PROVIDERS.has(cloudProfileBackendId(right))) -
      Number(CLOUD_PROVIDERS.has(cloudProfileBackendId(left))) || left.id.localeCompare(right.id)
  );
}

type CloudProfileIconData = {
  label: string;
} & (
  | { providerId: string; iconName?: never }
  | { providerId?: never; iconName: "server" | "box" | "cloud" }
);

export function resolveCloudProfileIconData(profile?: CloudProfileIdentity): CloudProfileIconData {
  const id = cloudProfileBackendId(profile);
  const brand = CLOUD_PROVIDERS.get(id);
  const label =
    brand?.label ?? (profile?.providerDisplayId ?? profile?.providerId ?? "").trim().toLowerCase();
  return brand?.brand
    ? {
        label,
        providerId: brand.brand,
      }
    : {
        label,
        iconName:
          id === "machine0" || id === "incus"
            ? "server"
            : id === "local-container"
              ? "box"
              : "cloud",
      };
}
