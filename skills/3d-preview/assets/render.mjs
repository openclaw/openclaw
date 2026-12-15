export const views = {
  preview: [Math.PI / 5, Math.PI / 7],
  front: [0, 0],
  side: [Math.PI / 2, 0],
  top: [0, Math.PI / 2],
};

export function render(positions, width, height, [yaw, pitch], zoom = 1) {
  const px = new Uint8ClampedArray(width * height * 4);
  const depth = new Float32Array(width * height).fill(-Infinity);
  const cos = Math.cos(yaw),
    sin = Math.sin(yaw);
  const up = Math.cos(pitch),
    tilt = Math.sin(pitch);
  const projected = new Float32Array(positions.length);
  let halfWidth = 0,
    halfHeight = 0;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i],
      y = positions[i + 1],
      z = positions[i + 2];
    const forward = sin * x - cos * y;
    projected[i] = cos * x + sin * y;
    projected[i + 1] = tilt * forward - up * z;
    projected[i + 2] = up * forward + tilt * z;
    halfWidth = Math.max(halfWidth, Math.abs(projected[i]));
    halfHeight = Math.max(halfHeight, Math.abs(projected[i + 1]));
  }
  const scale = 0.39 * zoom * Math.min(width / halfWidth, height / halfHeight);
  for (let i = 0; i < projected.length; i += 3) {
    projected[i] = projected[i] * scale + width / 2;
    projected[i + 1] = projected[i + 1] * scale + height / 2;
    projected[i + 2] *= scale;
  }
  let remainingPixels = 100_000_000;
  for (let i = 0; i < projected.length; i += 9) {
    const ax = projected[i],
      ay = projected[i + 1],
      az = projected[i + 2];
    const bx = projected[i + 3],
      by = projected[i + 4],
      bz = projected[i + 5];
    const cx = projected[i + 6],
      cy = projected[i + 7],
      cz = projected[i + 8];
    const ux = bx - ax,
      uy = by - ay,
      uz = bz - az;
    const vx = cx - ax,
      vy = cy - ay,
      vz = cz - az;
    const nx = uy * vz - uz * vy,
      ny = uz * vx - ux * vz,
      nz = ux * vy - uy * vx;
    if (Math.abs(nz) < 1e-6) continue;
    const light = Math.max(
      0,
      (Math.sign(nz) * (-0.45 * nx - 0.74 * ny + 0.5 * nz)) / Math.hypot(nx, ny, nz),
    );
    const left = Math.max(0, Math.ceil(Math.min(ax, bx, cx)));
    const right = Math.min(width - 1, Math.floor(Math.max(ax, bx, cx)));
    const bottom = Math.min(height - 1, Math.floor(Math.max(ay, by, cy)));
    const top = Math.max(0, Math.ceil(Math.min(ay, by, cy)));
    if (right < left || bottom < top) continue;
    remainingPixels -= (right - left + 1) * (bottom - top + 1);
    if (remainingPixels < 0) throw new Error("Too much overlapping geometry. Simplify the mesh.");
    for (let y = top; y <= bottom; y++) {
      for (let x = left; x <= right; x++) {
        const u = ((x - ax) * vy - (y - ay) * vx) / nz;
        const v = (ux * (y - ay) - uy * (x - ax)) / nz;
        if (u < 0 || v < 0 || u + v > 1) continue;
        const p = y * width + x;
        const z = az + u * uz + v * vz;
        if (z <= depth[p]) continue;
        depth[p] = z;
        px[p * 4] = 21 + 87 * light;
        px[p * 4 + 1] = 58 + 149 * light;
        px[p * 4 + 2] = 100 + 137 * light;
        px[p * 4 + 3] = 255;
      }
    }
  }
  return px;
}
