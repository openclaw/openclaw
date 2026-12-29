export function formatOpenClawPathLookupCommand(): string {
  // PowerShell and cmd don't provide which, and PowerShell aliases where to Where-Object.
  return process.platform === "win32" ? "where.exe openclaw" : "which openclaw";
}
