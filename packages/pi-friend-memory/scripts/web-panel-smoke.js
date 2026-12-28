/**
 * pi-friend
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Render the memory browser panel against a fake backend in a DOM, without a
 * browser. Borrows the pi-web checkout's happy-dom and lit, like
 * pi-web-session-search's panel smoke.
 *
 *   PI_WEB_ROOT=/data/home/src/pi-web node scripts/web-panel-smoke.js
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.env.PI_WEB_ROOT ?? "/data/home/src/pi-web";
const load = (path) => import(pathToFileURL(join(root, path)).href);

const { Window } = await load("node_modules/happy-dom/lib/index.js");
const window = new Window({ url: "http://localhost/" });
globalThis.window = window;
for (const key of Object.getOwnPropertyNames(window)) {
  if (key in globalThis) continue;
  try {
    globalThis[key] = window[key];
  } catch {
    // Accessors that need a receiver.
  }
}
globalThis.document = window.document;
globalThis.customElements = window.customElements;
globalThis.CSSStyleSheet = window.CSSStyleSheet;
globalThis.Document = window.Document;
globalThis.Element = window.Element;
globalThis.HTMLElement = window.HTMLElement;

const { html, render } = await load("node_modules/lit/index.js");
const { default: plugin } = await import(new URL("../web/browser/pi-web-plugin.js", import.meta.url).href);
const operations = await import(new URL("../web/browser/operations.js", import.meta.url).href);

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

const nodes = [
  {
    slug: "alpha",
    area: "canonical",
    title: "Alpha memory",
    type: "fact",
    status: "active",
    created: "2026-12-01T00:00:00.000Z",
    edited: "2026-12-03T00:00:00.000Z",
    modifiedAt: "2026-12-03T00:00:00.000Z",
    useCount: 2,
    tags: ["one"],
    links: ["beta"],
    speakers: [{ name: "Aria", confident: true }],
    openThread: null,
    excerpt: "Alpha body.",
  },
  {
    slug: "beta",
    area: "canonical",
    title: "Beta memory",
    type: "experience",
    status: "active",
    created: "2026-12-02T00:00:00.000Z",
    edited: null,
    modifiedAt: "2026-12-02T00:00:00.000Z",
    useCount: 0,
    tags: [],
    links: ["alpha"],
    speakers: [],
    openThread: "A thread.",
    excerpt: "Beta body.",
  },
];

const searchResult = {
  slug: "alpha",
  kind: "node",
  title: "Alpha memory",
  type: "fact",
  status: "active",
  modifiedAt: "2026-12-03T00:00:00.000Z",
  snippet: "…Alpha body…",
  score: 1.25,
  tags: ["one"],
  links: ["beta"],
  speaker: [{ name: "Aria", confident: true }],
  relativePath: "nodes/alpha.md",
};

const requests = [];
let failNextSearch = false;
const context = {
  machine: { id: "local", name: "Local", kind: "local" },
  backend: {
    forScope(scope) {
      assert.equal(scope.kind, "machine");
      return {
        async request(operation, input) {
          requests.push({ operation, input });
          if (operation === operations.STATUS_OPERATION) {
            return { root: "/tmp/memory", configPath: "/tmp/config.yml", live: true };
          }
          if (operation === operations.LIST_OPERATION) {
            return { root: "/tmp/memory", generatedAt: "2026-12-27T00:00:00.000Z", live: true, nodes };
          }
          if (operation === operations.NODE_OPERATION) {
            if (input.slug === "alpha") {
              return {
                root: "/tmp/memory",
                node: {
                  slug: "alpha",
                  area: "canonical",
                  frontMatter: {
                    title: "Alpha memory",
                    type: "fact",
                    status: "active",
                    speaker: [{ name: "Aria", confident: true }],
                    agents: ["Airi"],
                    created: "2026-12-01T00:00:00.000Z",
                    edited: "2026-12-03T00:00:00.000Z",
                    use_count: 2,
                    tags: ["one"],
                    links: ["beta"],
                  },
                  body: "\nAlpha body.",
                },
              };
            }
            if (input.slug === "beta") {
              return {
                root: "/tmp/memory",
                node: {
                  slug: "beta",
                  area: "canonical",
                  frontMatter: {
                    title: "Beta memory",
                    type: "experience",
                    status: "active",
                    speaker: [],
                    agents: [],
                    created: "2026-12-02T00:00:00.000Z",
                    use_count: 0,
                    tags: [],
                    links: ["alpha"],
                    open_thread: "A thread.",
                  },
                  body: "\nBeta body.",
                },
              };
            }
            throw new Error(`Memory node not found: ${input.slug}`);
          }
          if (operation === operations.SEARCH_OPERATION) {
            if (failNextSearch) {
              failNextSearch = false;
              throw new Error("No live pi-friend-memory session is available.");
            }
            return { mode: "hybrid", degraded: false, results: [searchResult] };
          }
          throw new Error(`Unexpected operation ${operation}`);
        },
      };
    },
  },
};

const activation = plugin.activate({
  apiVersion: 5,
  pluginId: "pi-friend-memory",
  html,
  svg: html,
  signal: new AbortController().signal,
  lifetimeSignal: new AbortController().signal,
});
const [panel] = activation.contributions.applicationPanels;
assert.equal(panel.id, "memory-browser");
assert.equal(panel.title, "Memory");

const container = document.createElement("div");
document.body.append(container);
render(panel.render(context), container);
await tick();

const element = container.querySelector("memory-browser-panel");
assert.ok(element !== undefined, "the panel element rendered");
const shadow = element.shadowRoot;
assert.ok(shadow !== null, "the panel uses a shadow root");

const statusLine = shadow.querySelector(".status-line");
assert.match(statusLine.textContent, /\/tmp\/memory/);
assert.match(statusLine.textContent, /Live search: available/);
assert.equal(shadow.querySelector(".meta").textContent, "2 canonical · 0 staging");

// Browse: list renders, clicking a node loads its detail, links and graph appear.
shadow.querySelector('[data-tab="browse"]').click();
assert.equal(shadow.querySelector(".browse-view").hidden, false);
const rows = shadow.querySelectorAll(".node-row");
assert.equal(rows.length, 2);
const filterInput = shadow.querySelector(".filter");
filterInput.value = "beta";
filterInput.dispatchEvent(new window.Event("input"));
assert.equal(shadow.querySelectorAll(".node-row").length, 1);
filterInput.value = "";
filterInput.dispatchEvent(new window.Event("input"));
const typeFilter = shadow.querySelector(".type-filter");
typeFilter.value = "fact";
typeFilter.dispatchEvent(new window.Event("change"));
assert.equal(shadow.querySelectorAll(".node-row").length, 1);
typeFilter.value = "";
typeFilter.dispatchEvent(new window.Event("change"));
shadow.querySelectorAll(".node-row")[0].click();
await tick();
assert.equal(shadow.querySelector(".detail-title").textContent, "Alpha memory");
assert.match(shadow.querySelector(".body").textContent, /Alpha body\./);
const linkChips = shadow.querySelectorAll(".link-chip");
assert.ok(linkChips.length >= 2, "outgoing and backlink chips are rendered");
assert.ok(shadow.querySelector("svg.graph") !== null, "the local link graph is rendered");
assert.equal(shadow.querySelectorAll(".graph-node").length, 2, "center plus its one linked neighbour");

// Searching: debounce fires, results render, clicking one opens the node.
shadow.querySelector('[data-tab="search"]').click();
const input = shadow.querySelector(".query");
input.value = "alpha";
input.dispatchEvent(new window.Event("input"));
await tick(400);
assert.match(shadow.querySelector(".search-status").textContent, /1 result · hybrid/);
const results = shadow.querySelectorAll(".result");
assert.equal(results.length, 1);
assert.match(results[0].textContent, /Alpha memory/);
results[0].click();
await tick();
assert.equal(shadow.querySelector(".browse-view").hidden, false);
assert.equal(shadow.querySelector(".detail-title").textContent, "Alpha memory");

// A failed live search shows the error, not an empty-results lie.
shadow.querySelector('[data-tab="search"]').click();
failNextSearch = true;
shadow.querySelector(".query").value = "alpha";
shadow.querySelector(".query").dispatchEvent(new window.Event("input"));
await tick(400);
assert.match(shadow.querySelector(".search-status").textContent, /No live pi-friend-memory session/);

console.log("memory browser panel smoke test passed");
