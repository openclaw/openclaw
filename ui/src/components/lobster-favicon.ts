import { getLobsterdex } from "./lobster-dex.ts";
import { loadLobsterImage } from "./lobster-image.ts";

export async function loadUnlockedLobsterFavicon(
  paletteId: string,
): Promise<HTMLImageElement | null> {
  if (!getLobsterdex().has(paletteId)) {
    return null;
  }
  const image = await loadLobsterImage(paletteId);
  return getLobsterdex().has(paletteId) ? image : null;
}
