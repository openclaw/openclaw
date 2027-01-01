import { listBackupScratch } from "./backup-scratch-listing.js";
import { isErrno } from "./errno.js";

try {
  const listing = await listBackupScratch(process.argv[2]!);
  if (listing) {
    process.stdout.write([listing.root, ...listing.names].join("\0"));
  }
} catch (error) {
  if (isErrno(error) && error.code) {
    process.stdout.write(error.code);
  }
  process.exitCode = 1;
}
