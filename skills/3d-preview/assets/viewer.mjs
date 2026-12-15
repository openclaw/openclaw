import { render, views } from "./render.mjs";

const canvas = document.querySelector("canvas");
const hint = document.querySelector("#hint");
const presets = document.querySelectorAll("[data-view]");

async function start() {
  const metadata = await (await fetch("./metadata.json")).json();
  const mesh = new Float32Array(await (await fetch("./mesh.bin")).arrayBuffer());
  if (mesh.length !== metadata.triangles * 9) throw new Error("Incomplete geometry");
  document.querySelector("#summary").textContent =
    `${metadata.format} · ${metadata.triangles.toLocaleString()} triangles`;
  document.querySelector("#dimensions").textContent = metadata.dimensions
    .map((x, i) => `${"XYZ"[i]} ${Number(x.toPrecision(6))}`)
    .join("  ×  ");
  let angles = views.preview,
    zoom = 1,
    frame;
  const pointers = new Map();
  const context = canvas.getContext("2d");
  function draw() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      const ratio = Math.min(
        devicePixelRatio,
        (pointers.size ? 720 : 1800) / Math.max(canvas.clientWidth, canvas.clientHeight),
      );
      canvas.width = Math.max(1, Math.round(canvas.clientWidth * ratio));
      canvas.height = Math.max(1, Math.round(canvas.clientHeight * ratio));
      try {
        const pixels = render(mesh, canvas.width, canvas.height, angles, zoom);
        context.putImageData(new ImageData(pixels, canvas.width, canvas.height), 0, 0);
        hint.textContent = "Drag to orbit · Scroll or pinch to zoom";
        document.querySelector("img").hidden = true;
      } catch {
        document.querySelector("img").hidden = false;
        hint.textContent = "View too complex. Zoom out or choose another angle.";
      }
      for (const button of presets)
        button.setAttribute("aria-pressed", String(angles === views[button.dataset.view]));
    });
  }
  function orbit(dx, dy) {
    angles = [angles[0] - dx, Math.max(-Math.PI / 2, Math.min(Math.PI / 2, angles[1] + dy))];
    draw();
  }
  function resize(value) {
    zoom = Math.min(6, Math.max(0.2, value));
    draw();
  }
  for (const button of presets) {
    button.onclick = () => {
      angles = views[button.dataset.view];
      resize(1);
    };
  }
  document.querySelector("#in").onclick = () => resize(zoom * 1.25);
  document.querySelector("#out").onclick = () => resize(zoom / 1.25);
  document.querySelector("#fit").onclick = () => resize(1);
  canvas.onwheel = (event) => {
    event.preventDefault();
    resize(zoom * Math.exp(-event.deltaY / 600));
  };
  canvas.onkeydown = (event) => {
    const moves = {
      ArrowLeft: [-0.1, 0],
      ArrowRight: [0.1, 0],
      ArrowUp: [0, 0.1],
      ArrowDown: [0, -0.1],
    };
    if (Object.hasOwn(moves, event.key)) orbit(...moves[event.key]);
    else if (event.key === "+" || event.key === "=") resize(zoom * 1.25);
    else if (event.key === "-") resize(zoom / 1.25);
    else if (event.key === "Home") presets[0].click();
    else return;
    event.preventDefault();
  };
  canvas.onpointerdown = (event) => {
    canvas.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, event);
  };
  canvas.onpointermove = (event) => {
    const last = pointers.get(event.pointerId);
    if (!last) return;
    pointers.set(event.pointerId, event);
    const other = [...pointers.values()].find((p) => p !== event);
    if (other) {
      const distance = (p) => Math.hypot(other.clientX - p.clientX, other.clientY - p.clientY);
      resize((zoom * distance(event)) / Math.max(1, distance(last)));
    } else {
      orbit((event.clientX - last.clientX) / 120, (event.clientY - last.clientY) / 120);
    }
  };
  canvas.onlostpointercapture = (event) => {
    pointers.delete(event.pointerId);
    draw();
  };
  canvas.hidden = false;
  new ResizeObserver(draw).observe(canvas);
}

start().catch(() => {
  hint.textContent = "Interactive view unavailable. Showing preview image.";
});
