// SharePoint and OneDrive naming rules for a folder at the root of a document library:
// https://support.microsoft.com/office/64883a5d-228e-48f5-b3d2-eb39e07630fa
// https://learn.microsoft.com/graph/onedrive-addressing-driveitems#path-encoding
const DEFAULT_SHAREPOINT_FOLDER = "OpenClawShared";

// A tenant can disallow `#` and `%` in folder names
// (Set-SPOTenant -SpecialCharactersStateInFileFolderNames).
// SharePoint limits the decoded path, including the library and the file name, to 400 characters.
// Emitted as a JSON Schema `pattern`: no flags, and it must accept the same names with and without
// the Unicode flag.
export const MSTEAMS_SHAREPOINT_FOLDER_PATTERN =
  /^(?![\s\S]*(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]))\s*(?:(?=\S)(?=(?:[\uD800-\uDBFF][\uDC00-\uDFFF]|[^\uD800-\uDBFF]){1,255}\s*$)(?![~\u309B\u1027])(?!(?:\.[lL][oO][cC][kK]|[cC][oO][nN]|[pP][rR][nN]|[aA][uU][xX]|[nN][uU][lL]|[cC][oO][mM][0-9]|[lL][pP][tT][0-9]|[dD][eE][sS][kK][tT][oO][pP]\.[iI][nN][iI]|[fF][oO][rR][mM][sS])\s*$)(?![\s\S]*_[vV][tT][iI]_)(?![\s\S]*\.\s*$)[^"#%*:<>?|/\\]*)?$/;

export const MSTEAMS_SHAREPOINT_FOLDER_ERROR =
  'channels.msteams.sharePointFolder must be one valid SharePoint folder name: no / \\ " # % * : < > ? |, ' +
  "no trailing period, no leading ~, no _vti_, at most 255 characters, and not a reserved name such as CON, desktop.ini or forms. " +
  'Use letters, digits, spaces, hyphens or underscores, for example "Bot Uploads", ' +
  "or clear the setting to use OpenClawShared.";

export const MSTEAMS_SHAREPOINT_FOLDER_HELP =
  'One folder name at the SharePoint document library root for uploaded files, for example "Bot Uploads". ' +
  'It cannot contain / \\ " # % * : < > ? |, end with a period, start with ~ or be longer than 255 characters. ' +
  "Leave it unset or blank to use OpenClawShared. " +
  "The file card opens the file directly, so readers need access through this folder or another SharePoint grant. " +
  "The separate sharing link gives access only to people who open it: the chat members in a group chat, or anyone signed in to the organization in a channel. " +
  "Choose a folder whose permissions fit the chat or channel.";

export function resolveMSTeamsSharePointFolder(folder?: string): string {
  const trimmed = folder?.trim() || DEFAULT_SHAREPOINT_FOLDER;
  if (!MSTEAMS_SHAREPOINT_FOLDER_PATTERN.test(trimmed)) {
    throw new Error(MSTEAMS_SHAREPOINT_FOLDER_ERROR);
  }
  return trimmed;
}
