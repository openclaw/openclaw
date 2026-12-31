import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { encodePngRgba } from "rastermill";
import { resolveDiagnosticProcessEnv } from "../../infra/process-env.js";
import { createDeferredCore } from "../../shared/deferred.js";

export function markerBits(field: string) {
  return Number.parseInt(field.slice(0, 6), 16).toString(2).padStart(24, "0");
}

function markerImage(field: string) {
  const tiles = "C" + markerBits(field) + "C";
  const tileWidth = 16;
  const width = tiles.length * tileWidth;
  const pixels = new Uint8Array(width * 22 * 4).fill(255);
  for (let i = 0; i < pixels.length; i += 4) {
    const tile = tiles[Math.floor(((i / 4) % width) / tileWidth)];
    if (tile !== "0") {
      pixels.fill(0, i, i + (tile === "C" ? 1 : 3));
    }
  }
  return encodePngRgba(pixels, width, 22).toString("base64");
}

const gtk = String.raw`
import base64, ctypes as c, os, select, sys, time
g = c.CDLL('libgtk-3.so.0')
g.gtk_init(None, None)
g.gtk_builder_new_from_string.restype = g.gtk_builder_get_object.restype = c.c_void_p
g.gtk_entry_get_text.restype = c.c_char_p
builder = c.c_void_p(g.gtk_builder_new_from_string(b'''
<interface><object class="GtkWindow" id="window">
  <property name="border-width">20</property>
  <child><object class="GtkBox">
    <property name="orientation">vertical</property>
    <property name="spacing">12</property>
    <child><object class="GtkImage" id="marker"/></child>
    <child><object class="GtkBox">
      <property name="spacing">12</property>
      <child><object class="GtkButton" id="cancel"><property name="label">Cancel</property></object></child>
      <child><object class="GtkEntry" id="entry"/></child>
    </object></child>
  </object></child>
</object></interface>''', -1))
def widget(name): return c.c_void_p(g.gtk_builder_get_object(builder, name))
w, entry = widget(b'window'), widget(b'entry')
g.gdk_pixbuf_loader_new.restype = g.gdk_pixbuf_loader_get_pixbuf.restype = c.c_void_p
loader = c.c_void_p(g.gdk_pixbuf_loader_new())
image = base64.b64decode(sys.argv[3])
g.gdk_pixbuf_loader_write(loader, image, c.c_size_t(len(image)), None)
g.gdk_pixbuf_loader_close(loader, None)
g.gtk_image_set_from_pixbuf(widget(b'marker'), c.c_void_p(g.gdk_pixbuf_loader_get_pixbuf(loader)))
g.g_object_unref(loader)
g.gtk_window_set_title(w, sys.argv[1].encode())
g.gtk_widget_get_accessible.restype = c.c_void_p
g.atk_object_set_name(c.c_void_p(g.gtk_widget_get_accessible(entry)), sys.argv[2].encode())
stop = c.CFUNCTYPE(None)(lambda: g.gtk_main_quit())
g.g_signal_connect_data(w, b'destroy', stop, None, None, 0)
g.g_signal_connect_data(widget(b'cancel'), b'clicked', stop, None, None, 0)
@c.CFUNCTYPE(c.c_int)
def blur():
    g.gtk_main_quit()
    return 0
g.g_signal_connect_data(w, b'focus-out-event', blur, None, None, 0)
g.g_signal_connect_data(entry, b'focus-out-event', blur, None, None, 0)
state = 0
armed = False
pressed = False
@c.CFUNCTYPE(c.c_int)
def press():
    global pressed
    pressed = armed and state == 1 and g.gtk_window_is_active(w)
    return 0
g.g_signal_connect_data(entry, b'button-press-event', press, None, None, 0)
deadline = time.monotonic() + int(sys.argv[4]) / 1000
@c.CFUNCTYPE(c.c_int)
def tick():
    global state, armed
    if select.select([0], [], [], 0)[0]:
        if os.read(0, 1) != b'1' or state != 1 or not g.gtk_window_is_active(w) or not g.gtk_widget_has_focus(widget(b'cancel')):
            return blur()
        armed = True
        print('armed', flush=True)
    if time.monotonic() > deadline: g.gtk_main_quit(); return 0
    if not g.gtk_window_is_active(w): return 1
    if state == 0 and g.gtk_widget_has_focus(widget(b'cancel')):
        print('ready', flush=True); state = 1
    elif state == 1 and g.gtk_widget_has_focus(entry):
        if armed and not pressed: return blur()
        print('focused', flush=True); state = 2
    elif state == 2 and g.gtk_entry_get_text(entry) == b'ok':
        print('verified', flush=True); state = 3
    return 1
g.g_timeout_add(20, tick, None)
g.gtk_widget_show_all(w)
g.gtk_window_present(w)
g.gtk_main()
`;

export function openReadinessWindow(
  {
    title,
    field,
    env: session,
  }: {
    title: string;
    field: string;
    env: NodeJS.ProcessEnv;
  },
  readinessMs: number,
) {
  const windowMs = readinessMs + 5_000;
  const env: NodeJS.ProcessEnv = resolveDiagnosticProcessEnv(session);
  const marker = markerImage(field);
  if (process.platform !== "linux") {
    throw new Error("Unsupported desktop");
  }
  for (const name of [
    "DISPLAY",
    "XAUTHORITY",
    "XDG_RUNTIME_DIR",
    "XDG_SESSION_TYPE",
    "WAYLAND_DISPLAY",
    "DBUS_SESSION_BUS_ADDRESS",
    "GDK_BACKEND",
  ]) {
    env[name] = session[name];
  }
  const child = spawn(
    "/usr/bin/python3",
    ["-I", "-c", gtk, title, field, marker, String(windowMs)],
    { env },
  );
  const lost = new AbortController();
  const ready = createDeferredCore();
  const armed = createDeferredCore();
  const focused = createDeferredCore<boolean>();
  const verified = createDeferredCore();
  const closed = createDeferredCore();
  child.on("error", () => lost.abort());
  child.once("exit", () => lost.abort());
  child.once("close", () => {
    lost.abort();
    closed.resolve();
  });
  child.stdin.on("error", () => lost.abort());
  child.stderr.resume();
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (line === "ready") {
      ready.resolve();
    } else if (line === "armed") {
      armed.resolve();
    } else if (line === "focused" || line === "clicked") {
      focused.resolve(line === "clicked");
    } else if (line === "verified") {
      verified.resolve();
    }
  });
  return {
    ready: ready.promise,
    armClick() {
      child.stdin.write("1");
      return armed.promise;
    },
    focused: focused.promise,
    verified: verified.promise,
    lost: lost.signal,
    async close() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      await closed.promise;
    },
  };
}
