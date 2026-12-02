import { defineSettingsPage } from "../define.js";

const advanced = "cloudWorkersPage.advanced";

export const CLOUD_WORKERS_SETTINGS = defineSettingsPage({
  path: "/settings/cloud-workers",
  title: "Cloud environments",
  settings: {
    [advanced]: { label: "Advanced" },
    "cloudWorkers.profiles.*": { label: "Profiles" },
    "cloudWorkersPage.profile.id": { label: "Profile ID" },
    "cloudWorkersPage.profile.backend": { label: "Crabbox backend" },
    "cloudWorkersPage.profile.operatingSystem": { label: "Operating system" },
    "cloudWorkersPage.profile.machineClass": { label: "Device class" },
    "cloudWorkersPage.profile.ttl": { label: "Max lifetime" },
    "cloudWorkersPage.profile.idleTimeout": { label: "Idle stop" },
    "cloudWorkersPage.profile.setup": { label: "Setup command", within: advanced },
    "cloudWorkersPage.profile.desktop": { label: "Desktop", within: advanced },
    "cloudWorkersPage.profile.binary": { label: "Crabbox binary", within: advanced },
    "cloudWorkersPage.profile.warmImage": { label: "Warm images", within: advanced },
    "cloudWorkersPage.profile.setupEnv": { label: "Setup environment names", within: advanced },
    "cloudWorkersPage.profile.readyWorkers": { label: "Ready cloud devices", within: advanced },
    "cloudWorkersPage.profile.suspendAfter": { label: "Suspend after", within: advanced },
    "cloudWorkers.preparedPool.maxTotal": { label: "Pool cap" },
    "cloudWorkersPage.warmImages.refreshAfter": { label: "Refresh after" },
    "cloudWorkersPage.warmImages.retainUnused": { label: "Retain unused" },
    "cloudWorkersPage.warmImages.keepPrevious": { label: "Previous generations" },
  },
});
