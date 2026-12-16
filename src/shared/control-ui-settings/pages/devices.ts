import { defineSettingsPage } from "../define.js";

export const DEVICES_SETTINGS = defineSettingsPage({
  path: "/settings/devices",
  title: "Devices",
  settings: {
    "devices.gateway": { label: "Computer running OpenClaw" },
    "devices.device.*": { label: "Device" },
    "devices.execApprovals.host": { label: "Device" },
    "devices.execApprovals.defaults": { label: "Defaults" },
    "devices.execApprovals.defaults.*": {
      label: "Default policy",
      within: "devices.execApprovals.defaults",
    },
    "devices.execApprovals.defaults.autoAllowSkills": {
      label: "Auto-allow skill CLIs",
      within: "devices.execApprovals.defaults",
    },
    "devices.execApprovals.agents.*": { label: "Agent policy" },
    "devices.execApprovals.allowlist.*": { label: "Allowed command patterns" },
    "tools.exec.machines": { label: "SSH machines" },
    "tools.exec.machines.*": { label: "SSH machine" },
    "tools.exec.node": { label: "Default binding" },
    "devices.agentBinding.*": { label: "Binding" },
  },
});
