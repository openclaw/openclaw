import photon from "@silvia-odwyer/photon-node";

export function convertBmpToPngWithPhoton(buffer: Uint8Array): Uint8Array {
  let image: InstanceType<typeof photon.PhotonImage> | undefined;
  try {
    image = photon.PhotonImage.new_from_byteslice(buffer);
    return image.get_bytes();
  } finally {
    image?.free();
  }
}
