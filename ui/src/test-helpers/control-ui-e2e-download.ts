import { buffer } from "node:stream/consumers";
import type { Download } from "playwright";

export async function readControlUiE2eDownload(download: Download): Promise<Buffer> {
  return buffer(await download.createReadStream());
}
