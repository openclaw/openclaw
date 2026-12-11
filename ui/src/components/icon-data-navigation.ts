import { strokeIconData, type IconData } from "./icon-data-types.ts";

// Navigation section icons: outline at rest, `*Filled` for the current page.
// Drawn on a 24 grid, stroke 2, round caps and joins. `users` reuses the
// existing Lucide outline. Mask ids are scoped per rendered instance by Icon.
export const navigationIconData = {
  usersFilled: strokeIconData([
    [
      "path",
      {
        d: "M17 18.991V21c-.01.28-.112.541-.32.733A1.03 1.03 0 0 1 16 22H2a1.02 1.02 0 0 1-.733-.32A1.03 1.03 0 0 1 1 21l.001-2.107c.016-.543.11-1.078.294-1.59a5.04 5.04 0 0 1 1.73-2.322 5 5 0 0 1 2.026-.891c.311-.06.624-.084.94-.09h6.018c.387.008.767.045 1.145.134a5.01 5.01 0 0 1 3.67 3.547c.117.429.167.866.176 1.31m6 0V21c-.01.28-.112.541-.32.733A1.03 1.03 0 0 1 22 22h-3.483c-.184-.012-.34-.139-.35-.332-.005-.096.034-.192.05-.286.021-.127.029-.253.033-.382l-.002-2.142a6.3 6.3 0 0 0-.983-3.226 6.4 6.4 0 0 0-.7-.901c-.097-.104-.208-.186-.229-.333-.02-.15.061-.3.197-.364a.4.4 0 0 1 .15-.034h1.326c.387.008.767.045 1.145.134a5.01 5.01 0 0 1 3.67 3.547c.117.429.167.866.176 1.31M15.207 2.004c.32.019.634.056.947.13a5 5 0 0 1 3.421 2.846c.335.757.475 1.596.409 2.421a5.04 5.04 0 0 1-2.009 3.618 5.03 5.03 0 0 1-4.135.845c-.06-.014-.127-.027-.182-.058a.354.354 0 0 1-.145-.459c.051-.104.172-.209.233-.281q.08-.093.157-.191.387-.49.67-1.045a6.3 6.3 0 0 0 .673-2.626 6.28 6.28 0 0 0-1.559-4.339c-.067-.076-.15-.143-.187-.24a.354.354 0 0 1 .146-.425c.116-.069.28-.086.408-.11a5.5 5.5 0 0 1 1.153-.086m-5.889.006a4.99 4.99 0 0 1 2.424.809A5.04 5.04 0 0 1 14 7.02a5.04 5.04 0 0 1-1.659 3.7 5.04 5.04 0 0 1-3.659 1.27 5.04 5.04 0 0 1-3.595-1.877 5.04 5.04 0 0 1-1.049-3.729A5.04 5.04 0 0 1 6.81 2.505a5 5 0 0 1 1.713-.482c.266-.026.529-.023.795-.013",
        fill: "currentColor",
        "fill-rule": "evenodd",
        stroke: "none",
      },
    ],
  ]),
  dashboards: strokeIconData([
    ["rect", { width: "7", height: "9", x: "3", y: "3", rx: "1" }],
    ["rect", { width: "7", height: "5", x: "14", y: "3", rx: "1" }],
    ["rect", { width: "7", height: "9", x: "14", y: "12", rx: "1" }],
    ["rect", { width: "7", height: "5", x: "3", y: "16", rx: "1" }],
  ]),
  dashboardsFilled: strokeIconData([
    [
      "rect",
      { width: "9", height: "11", x: "2", y: "2", rx: "2", fill: "currentColor", stroke: "none" },
    ],
    [
      "rect",
      { width: "9", height: "7", x: "13", y: "2", rx: "2", fill: "currentColor", stroke: "none" },
    ],
    [
      "rect",
      { width: "9", height: "11", x: "13", y: "11", rx: "2", fill: "currentColor", stroke: "none" },
    ],
    [
      "rect",
      { width: "9", height: "7", x: "2", y: "15", rx: "2", fill: "currentColor", stroke: "none" },
    ],
  ]),
  usage: strokeIconData([
    ["path", { d: "m12 14 4-4" }],
    ["path", { d: "M3.34 19a10 10 0 1 1 17.32 0" }],
  ]),
  usageFilled: strokeIconData([
    [
      "mask",
      { id: "cu-gauge" },
      [
        ["rect", { width: "24", height: "24", fill: "#fff", stroke: "none" }],
        [
          "path",
          {
            d: "m12 14 4.2-4.2",
            stroke: "#000",
            "stroke-width": "2.2",
            "stroke-linecap": "round",
            fill: "none",
          },
        ],
      ],
    ],
    [
      "path",
      {
        mask: "url(#cu-gauge)",
        fill: "currentColor",
        stroke: "none",
        d: "M2.474 19.5a11 11 0 1 1 19.052 0A1 1 0 0 1 20.66 20H3.34a1 1 0 0 1-.866-.5z",
      },
    ],
  ]),
  automations: strokeIconData([
    ["circle", { cx: "12", cy: "12", r: "10" }],
    ["path", { d: "M12 6v6l4 2" }],
  ]),
  automationsFilled: strokeIconData([
    [
      "mask",
      { id: "cu-clock" },
      [
        ["rect", { width: "24", height: "24", fill: "#fff", stroke: "none" }],
        [
          "path",
          {
            d: "M12 6.5V12l3.6 1.8",
            stroke: "#000",
            "stroke-width": "2",
            "stroke-linecap": "round",
            "stroke-linejoin": "round",
            fill: "none",
          },
        ],
      ],
    ],
    [
      "circle",
      {
        mask: "url(#cu-clock)",
        fill: "currentColor",
        stroke: "none",
        cx: "12",
        cy: "12",
        r: "11",
      },
    ],
  ]),
  sessions: strokeIconData([
    [
      "path",
      {
        d: "M19.95 10.05A7 7 0 0 1 21.093 18.447L21.6 21.6L18.447 21.093A7 7 0 0 1 10.05 19.95",
      },
    ],
    [
      "path",
      {
        d: "M2.907 12.447A7 7 0 1 1 5.553 15.093L2.4 15.6Z",
      },
    ],
  ]),
  sessionsFilled: strokeIconData([
    [
      "path",
      {
        d: "M18.42 7.768A8 8 0 0 1 22.134 18.621L22.587 21.441A1 1 0 0 1 21.441 22.587L18.621 22.134A8 8 0 0 1 7.768 18.42A9.5 9.5 0 0 0 18.42 7.768Z",
        fill: "currentColor",
        stroke: "none",
      },
    ],
    [
      "path",
      {
        d: "M1.866 12.621A8 8 0 1 1 5.379 16.134L2.559 16.587A1 1 0 0 1 1.413 15.441Z",
        fill: "currentColor",
        stroke: "none",
      },
    ],
  ]),
  systems: strokeIconData([
    ["rect", { width: "20", height: "8", x: "2", y: "2", rx: "2", ry: "2" }],
    ["rect", { width: "20", height: "8", x: "2", y: "14", rx: "2", ry: "2" }],
    ["line", { x1: "6", x2: "6.01", y1: "6", y2: "6" }],
    ["line", { x1: "6", x2: "6.01", y1: "18", y2: "18" }],
  ]),
  systemsFilled: strokeIconData([
    [
      "mask",
      { id: "cu-srv" },
      [
        ["rect", { width: "24", height: "24", fill: "#fff", stroke: "none" }],
        ["circle", { cx: "6", cy: "6", r: "1.3", fill: "#000", stroke: "none" }],
        ["circle", { cx: "6", cy: "18", r: "1.3", fill: "#000", stroke: "none" }],
      ],
    ],
    [
      "g",
      { mask: "url(#cu-srv)", fill: "currentColor", stroke: "none" },
      [
        ["rect", { width: "22", height: "10", x: "1", y: "1", rx: "3" }],
        ["rect", { width: "22", height: "10", x: "1", y: "13", rx: "3" }],
      ],
    ],
  ]),
  meetings: strokeIconData([
    ["path", { d: "m16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5" }],
    ["rect", { x: "2", y: "6", width: "14", height: "12", rx: "2" }],
  ]),
  meetingsFilled: strokeIconData([
    [
      "path",
      {
        fill: "currentColor",
        stroke: "none",
        d: "m17 10.1 3.74-2.36A1.5 1.5 0 0 1 23 9v6a1.5 1.5 0 0 1-2.26 1.26L17 13.9z",
      },
    ],
    [
      "rect",
      {
        fill: "currentColor",
        stroke: "none",
        x: "1",
        y: "5",
        width: "15",
        height: "14",
        rx: "3",
      },
    ],
  ]),
  customize: {
    attributes: { viewBox: "0 0 256 256" },
    children: [
      [
        "mask",
        { id: "cu-storefront" },
        [
          [
            "path",
            {
              d: "M232,96a7.89,7.89,0,0,0-.3-2.2L217.35,43.6A16.07,16.07,0,0,0,202,32H54A16.07,16.07,0,0,0,38.65,43.6L24.31,93.8A7.89,7.89,0,0,0,24,96h0v16a40,40,0,0,0,16,32v72a8,8,0,0,0,8,8H208a8,8,0,0,0,8-8V144a40,40,0,0,0,16-32V96ZM54,48H202l11.42,40H42.61Zm50,56h48v8a24,24,0,0,1-48,0Zm-16,0v8a24,24,0,0,1-35.12,21.26,7.88,7.88,0,0,0-1.82-1.06A24,24,0,0,1,40,112v-8ZM200,208H56V151.2a40.57,40.57,0,0,0,8,.8,40,40,0,0,0,32-16,40,40,0,0,0,64,0,40,40,0,0,0,32,16,40.57,40.57,0,0,0,8-.8Zm4.93-75.8a8.08,8.08,0,0,0-1.8,1.05A24,24,0,0,1,168,112v-8h48v8A24,24,0,0,1,204.93,132.2Z",
              fill: "#fff",
              stroke: "#fff",
              "stroke-width": "5.333333333333332",
              "stroke-linejoin": "round",
            },
          ],
        ],
      ],
      [
        "rect",
        {
          width: "256",
          height: "256",
          fill: "currentColor",
          stroke: "none",
          mask: "url(#cu-storefront)",
        },
      ],
    ],
  },
  customizeFilled: {
    attributes: { viewBox: "0 0 256 256" },
    children: [
      [
        "path",
        {
          d: "M231.69,93.81,217.35,43.6A16.07,16.07,0,0,0,202,32H54A16.07,16.07,0,0,0,38.65,43.6L24.31,93.81A7.94,7.94,0,0,0,24,96v16a40,40,0,0,0,16,32v72a8,8,0,0,0,8,8H208a8,8,0,0,0,8-8V144a40,40,0,0,0,16-32V96A7.94,7.94,0,0,0,231.69,93.81ZM88,112a24,24,0,0,1-35.12,21.26,7.88,7.88,0,0,0-1.82-1.06A24,24,0,0,1,40,112v-8H88Zm64,0a24,24,0,0,1-48,0v-8h48Zm64,0a24,24,0,0,1-11.07,20.2,8.08,8.08,0,0,0-1.8,1.05A24,24,0,0,1,168,112v-8h48Z",
          fill: "currentColor",
          stroke: "none",
        },
      ],
    ],
  },
  portals: strokeIconData([
    ["path", { d: "M4 21v-9a8 8 0 0 1 16 0v9" }],
    ["path", { d: "M9 21v-8.5a3 3 0 0 1 6 0V21" }],
  ]),
  portalsFilled: strokeIconData([
    [
      "mask",
      { id: "cu-portal" },
      [
        ["rect", { width: "24", height: "24", fill: "#fff", stroke: "none" }],
        [
          "path",
          {
            d: "M9 23v-10.5a3 3 0 0 1 6 0V23",
            stroke: "#000",
            "stroke-width": "1.8",
            fill: "none",
          },
        ],
      ],
    ],
    [
      "path",
      {
        mask: "url(#cu-portal)",
        fill: "currentColor",
        stroke: "none",
        d: "M3 21v-9a9 9 0 0 1 18 0v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z",
      },
    ],
  ]),
  workboard: strokeIconData([
    ["rect", { width: "18", height: "18", x: "3", y: "3", rx: "2" }],
    ["path", { d: "M8 7v7" }],
    ["path", { d: "M12 7v4" }],
    ["path", { d: "M16 7v9" }],
  ]),
  workboardFilled: strokeIconData([
    [
      "mask",
      { id: "cu-kb" },
      [
        ["rect", { width: "24", height: "24", fill: "#fff", stroke: "none" }],
        [
          "path",
          {
            d: "M8 7v7M12 7v4M16 7v9",
            stroke: "#000",
            "stroke-width": "2",
            "stroke-linecap": "round",
            fill: "none",
          },
        ],
      ],
    ],
    [
      "rect",
      {
        mask: "url(#cu-kb)",
        fill: "currentColor",
        stroke: "none",
        width: "20",
        height: "20",
        x: "2",
        y: "2",
        rx: "3",
      },
    ],
  ]),
  clawrouter: strokeIconData([
    ["circle", { cx: "5", cy: "12", r: "2" }],
    ["circle", { cx: "19", cy: "6", r: "2" }],
    ["circle", { cx: "19", cy: "18", r: "2" }],
    ["path", { d: "M7 12h2c3.5 0 3.5-6 8-6" }],
    ["path", { d: "M7 12h2c3.5 0 3.5 6 8 6" }],
  ]),
  clawrouterFilled: strokeIconData([
    [
      "mask",
      { id: "cu-router" },
      [
        ["rect", { width: "24", height: "24", fill: "#fff", stroke: "none" }],
        ["circle", { cx: "5", cy: "12", r: "3", fill: "#000", stroke: "none" }],
        ["circle", { cx: "19", cy: "6", r: "3", fill: "#000", stroke: "none" }],
        ["circle", { cx: "19", cy: "18", r: "3", fill: "#000", stroke: "none" }],
      ],
    ],
    ["circle", { cx: "5", cy: "12", r: "3", fill: "currentColor", stroke: "none" }],
    ["circle", { cx: "19", cy: "6", r: "3", fill: "currentColor", stroke: "none" }],
    ["circle", { cx: "19", cy: "18", r: "3", fill: "currentColor", stroke: "none" }],
    ["path", { mask: "url(#cu-router)", d: "M7 12h2c3.5 0 3.5-6 8-6M7 12h2c3.5 0 3.5 6 8 6" }],
  ]),
  knowledge: strokeIconData([
    [
      "path",
      {
        d: "M12 .75c.55 2.6 1.65 3.7 4.25 4.25-2.6.55-3.7 1.65-4.25 4.25-.55-2.6-1.65-3.7-4.25-4.25 2.6-.55 3.7-1.65 4.25-4.25z",
        fill: "currentColor",
        stroke: "none",
      },
    ],
    [
      "path",
      {
        d: "M2 10.5c3.2-1 6.7-.6 10 1.5 3.3-2.1 6.8-2.5 10-1.5v9c-3.2-1-6.7-.6-10 1.5-3.3-2.1-6.8-2.5-10-1.5z",
      },
    ],
    ["path", { d: "M12 12v9" }],
  ]),
  knowledgeFilled: strokeIconData([
    [
      "path",
      {
        d: "M12 .75c.55 2.6 1.65 3.7 4.25 4.25-2.6.55-3.7 1.65-4.25 4.25-.55-2.6-1.65-3.7-4.25-4.25 2.6-.55 3.7-1.65 4.25-4.25z",
        fill: "currentColor",
        stroke: "none",
      },
    ],
    [
      "mask",
      { id: "cu-book2" },
      [
        ["rect", { width: "24", height: "24", fill: "#fff", stroke: "none" }],
        ["path", { d: "M12 11.4v11.6", stroke: "#000", "stroke-width": "1.7", fill: "none" }],
      ],
    ],
    [
      "path",
      {
        mask: "url(#cu-book2)",
        fill: "currentColor",
        stroke: "none",
        d: "M1.7 9.55c3.35-1.05 6.95-.65 10.3 1.4 3.35-2.05 6.95-2.45 10.3-1.4a1 1 0 0 1 .7.95v9a1 1 0 0 1-1.3.95c-3.05-.95-6.35-.6-9.45 1.38a.5.5 0 0 1-.5 0c-3.1-1.98-6.4-2.33-9.45-1.38A1 1 0 0 1 1 19.5v-9a1 1 0 0 1 .7-.95z",
      },
    ],
  ]),
  atSign: strokeIconData([
    ["circle", { cx: "12", cy: "12", r: "4" }],
    ["path", { d: "M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" }],
  ]),
  atSignFilled: strokeIconData([
    [
      "mask",
      { id: "cu-at" },
      [
        ["rect", { width: "24", height: "24", fill: "#fff", stroke: "none" }],
        [
          "g",
          {
            transform: "translate(12 12) scale(.6) translate(-12 -12)",
            fill: "none",
            stroke: "#000",
            "stroke-width": "2.8",
            "stroke-linecap": "round",
          },
          [
            ["circle", { cx: "12", cy: "12", r: "4" }],
            ["path", { d: "M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" }],
          ],
        ],
      ],
    ],
    [
      "circle",
      { mask: "url(#cu-at)", fill: "currentColor", stroke: "none", cx: "12", cy: "12", r: "11" },
    ],
  ]),
  access: strokeIconData([
    [
      "path",
      {
        d: "M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z",
      },
    ],
    ["circle", { cx: "16.5", cy: "7.5", r: ".5", fill: "currentColor" }],
  ]),
  accessFilled: strokeIconData([
    [
      "mask",
      { id: "cu-key" },
      [
        ["rect", { width: "24", height: "24", fill: "#fff", stroke: "none" }],
        ["circle", { cx: "16.5", cy: "7.5", r: "1.7", fill: "#000", stroke: "none" }],
      ],
    ],
    [
      "path",
      {
        mask: "url(#cu-key)",
        fill: "currentColor",
        stroke: "none",
        d: "M1.88 16.71A3 3 0 0 0 1 18.83V21a2 2 0 0 0 2 2h3a2 2 0 0 0 2-2v-1h1a2 2 0 0 0 2-2v-1h.17a3 3 0 0 0 2.12-.88l.55-.55a7.5 7.5 0 1 0-5.41-5.41z",
      },
    ],
  ]),
} as const satisfies Record<string, IconData>;

/** Navigation icons swap to these filled forms while their page is current. */
export const navigationFilledIconNames = {
  access: "accessFilled",
  atSign: "atSignFilled",
  automations: "automationsFilled",
  clawrouter: "clawrouterFilled",
  customize: "customizeFilled",
  dashboards: "dashboardsFilled",
  knowledge: "knowledgeFilled",
  meetings: "meetingsFilled",
  portals: "portalsFilled",
  sessions: "sessionsFilled",
  systems: "systemsFilled",
  usage: "usageFilled",
  users: "usersFilled",
  workboard: "workboardFilled",
} as const satisfies Record<string, keyof typeof navigationIconData>;
