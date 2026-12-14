import type { ControlUiBrowserFamily } from "../shared/control-ui-browser-requirements.js";

export type ControlUiBrowserInstallation = {
  family: ControlUiBrowserFamily;
  name: string;
  version: string;
  command: string[];
};

export type ControlUiBrowserDiscovery = {
  defaultBrowser?: ControlUiBrowserInstallation;
  alternatives: ControlUiBrowserInstallation[];
  headless?: boolean;
};
