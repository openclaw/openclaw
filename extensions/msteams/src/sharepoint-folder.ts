// SharePoint and OneDrive naming rules for a folder at the root of a document library:
// https://support.microsoft.com/office/64883a5d-228e-48f5-b3d2-eb39e07630fa
// https://learn.microsoft.com/graph/onedrive-addressing-driveitems#path-encoding
const DEFAULT_SHAREPOINT_FOLDER = "OpenClawShared";

const INVALID_CHARACTERS = /["*:<>?/\\|]/;
const INVALID_LEADING_CHARACTERS = ["~", "゛", "ဧ"];
const RESERVED_NAMES = new Set([
  ".lock",
  "con",
  "prn",
  "aux",
  "nul",
  ...Array.from({ length: 10 }, (_, digit) => `com${digit}`),
  ...Array.from({ length: 10 }, (_, digit) => `lpt${digit}`),
  "desktop.ini",
  "forms",
]);

export const MSTEAMS_SHAREPOINT_FOLDER_ERROR =
  'channels.msteams.sharePointFolder must be one valid SharePoint folder name: no / \\ " * : < > ? |, ' +
  "no trailing period, no leading ~, no _vti_, and not a reserved name such as CON, desktop.ini or forms. " +
  "Use letters, digits, spaces, hyphens or underscores.";

function isValidSharePointFolderName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    !INVALID_CHARACTERS.test(name) &&
    !name.endsWith(".") &&
    !INVALID_LEADING_CHARACTERS.some((prefix) => name.startsWith(prefix)) &&
    !lower.includes("_vti_") &&
    !RESERVED_NAMES.has(lower)
  );
}

/** Blank values select the default folder; surrounding whitespace is ignored. */
export function isValidMSTeamsSharePointFolder(folder: string): boolean {
  const trimmed = folder.trim();
  return !trimmed || isValidSharePointFolderName(trimmed);
}

export function resolveMSTeamsSharePointFolder(folder?: string): string {
  const trimmed = folder?.trim() || DEFAULT_SHAREPOINT_FOLDER;
  if (!isValidSharePointFolderName(trimmed)) {
    throw new Error(MSTEAMS_SHAREPOINT_FOLDER_ERROR);
  }
  return trimmed;
}
