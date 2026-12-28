/**
 * pi-friend
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  LIST_OPERATION,
  NODE_OPERATION,
  SEARCH_OPERATION,
  STATUS_OPERATION,
} from "./operations.js";

export const PANEL_TAG = "memory-browser-panel";

const DEBOUNCE_MS = 300;
const MEMORY_TYPES = ["fact", "preference", "event", "person-note", "experience", "dream"];

/** Install the panel element once per page. */
export function defineMemoryBrowserPanel() {
  if (customElements.get(PANEL_TAG) !== undefined) return;
  customElements.define(PANEL_TAG, MemoryBrowserPanel);
}

class MemoryBrowserPanel extends HTMLElement {
  #context;
  #machineId;
  #root;

  #view = "search";
  #status = undefined;
  #statusError = null;

  #nodes = [];
  #nodesLoaded = false;
  #listLoading = false;
  #listError = null;
  #listSeq = 0;

  #searchQuery = "";
  #searchMode = "";
  #searchCorpus = "memory";
  #searchResults = null;
  #searchError = null;
  #searching = false;
  #searchSeq = 0;
  #searchDebounce;
  #searchController;

  #filterText = "";
  #filterType = "";

  #selected = null;
  #detail = null;
  #detailError = null;
  #detailLoading = false;
  #detailSeq = 0;
  #detailController;

  #els = {};

  constructor() {
    super();
    this.#build();
  }

  set context(context) {
    this.#context = context;
    const machineId = context?.machine?.id ?? "local";
    if (this.#machineId !== undefined && this.#machineId !== machineId) {
      this.#resetForMachine();
    }
    this.#machineId = machineId;
    void this.#loadStatus();
    if (!this.#nodesLoaded) void this.#loadList();
    this.#renderAll();
  }

  connectedCallback() {
    if (!this.#nodesLoaded) void this.#loadList();
    void this.#loadStatus();
    this.#renderAll();
  }

  disconnectedCallback() {
    if (this.#searchDebounce !== undefined) clearTimeout(this.#searchDebounce);
    this.#searchController?.abort();
    this.#detailController?.abort();
  }

  #resetForMachine() {
    this.#nodes = [];
    this.#nodesLoaded = false;
    this.#listLoading = false;
    this.#listSeq += 1;
    this.#searchQuery = "";
    this.#searchResults = null;
    this.#searchError = null;
    this.#searchSeq += 1;
    this.#selected = null;
    this.#detail = null;
    this.#detailError = null;
    this.#detailLoading = false;
    this.#detailSeq += 1;
    if (this.#els.searchInput !== undefined) this.#els.searchInput.value = "";
    this.#searchController?.abort();
    this.#detailController?.abort();
  }

  #build() {
    const root = this.attachShadow({ mode: "open" });
    const stylesheet = document.createElement("link");
    stylesheet.rel = "stylesheet";
    const stylesheetUrl = new URL("./panel.css", import.meta.url);
    stylesheetUrl.search = new URL(import.meta.url).search;
    stylesheet.href = stylesheetUrl.href;
    root.append(stylesheet);

    const wrapper = document.createElement("div");
    wrapper.className = "panel";
    wrapper.innerHTML = `
      <header class="header">
        <div class="tabs" role="tablist">
          <button type="button" class="tab" data-tab="search" role="tab">Search</button>
          <button type="button" class="tab" data-tab="browse" role="tab">Browse</button>
        </div>
        <div class="meta"></div>
        <button type="button" class="refresh" title="Reload node list from disk">Refresh</button>
      </header>
      <div class="status-line" role="status" aria-live="polite"></div>
      <section class="view search-view">
        <div class="search-row">
          <input class="query" type="search" autocomplete="off" spellcheck="false"
            placeholder="Search memory (live)" aria-label="Search memory" />
          <select class="corpus" aria-label="Search corpus">
            <option value="memory">memory</option>
            <option value="all">all</option>
            <option value="documents">documents</option>
          </select>
          <select class="mode" aria-label="Search mode">
            <option value="">default mode</option>
            <option value="keyword">keyword</option>
            <option value="hybrid">hybrid</option>
            <option value="semantic">semantic</option>
          </select>
        </div>
        <div class="search-status" role="status" aria-live="polite"></div>
        <div class="results"></div>
      </section>
      <section class="view browse-view">
        <div class="browse-list">
          <div class="filters">
            <input class="filter" type="search" autocomplete="off" spellcheck="false"
              placeholder="Filter nodes" aria-label="Filter nodes" />
            <select class="type-filter" aria-label="Type filter"></select>
          </div>
          <div class="list" role="listbox" aria-label="Memory nodes"></div>
        </div>
        <div class="detail"></div>
      </section>`;
    root.append(wrapper);

    const q = (selector) => wrapper.querySelector(selector);
    this.#els = {
      wrapper,
      tabs: [...wrapper.querySelectorAll(".tab")],
      meta: q(".meta"),
      refresh: q(".refresh"),
      statusLine: q(".status-line"),
      searchView: q(".search-view"),
      browseView: q(".browse-view"),
      searchInput: q(".query"),
      corpusSelect: q(".corpus"),
      modeSelect: q(".mode"),
      searchStatus: q(".search-status"),
      results: q(".results"),
      filterInput: q(".filter"),
      typeFilter: q(".type-filter"),
      list: q(".list"),
      detail: q(".detail"),
    };

    const typeFilter = this.#els.typeFilter;
    const allOption = document.createElement("option");
    allOption.value = "";
    allOption.textContent = "all types";
    typeFilter.append(allOption);
    for (const type of MEMORY_TYPES) {
      const option = document.createElement("option");
      option.value = type;
      option.textContent = type;
      typeFilter.append(option);
    }

    for (const tab of this.#els.tabs) {
      tab.addEventListener("click", () => this.#setView(tab.getAttribute("data-tab")));
    }
    this.#els.refresh.addEventListener("click", () => {
      void this.#loadStatus();
      void this.#loadList(true);
      if (this.#selected !== null) void this.#loadDetail(this.#selected.slug, this.#selected.area);
    });
    this.#els.searchInput.addEventListener("input", () => {
      this.#searchQuery = this.#els.searchInput.value;
      this.#scheduleSearch();
    });
    this.#els.searchInput.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      if (this.#searchDebounce !== undefined) clearTimeout(this.#searchDebounce);
      this.#searchDebounce = undefined;
      void this.#runSearch();
    });
    this.#els.corpusSelect.addEventListener("change", () => {
      this.#searchCorpus = this.#els.corpusSelect.value;
      if (this.#searchQuery.trim() !== "") void this.#runSearch();
    });
    this.#els.modeSelect.addEventListener("change", () => {
      this.#searchMode = this.#els.modeSelect.value;
      if (this.#searchQuery.trim() !== "") void this.#runSearch();
    });
    this.#els.filterInput.addEventListener("input", () => {
      this.#filterText = this.#els.filterInput.value;
      this.#renderList();
    });
    this.#els.typeFilter.addEventListener("change", () => {
      this.#filterType = this.#els.typeFilter.value;
      this.#renderList();
    });
    this.#els.results.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target.closest("[data-result-index]") : null;
      if (target === null) return;
      const index = Number(target.getAttribute("data-result-index"));
      const result = this.#searchResults?.results?.[index];
      if (result === undefined) return;
      this.#openResult(result);
    });
    this.#els.list.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target.closest("[data-slug]") : null;
      if (target === null) return;
      void this.#selectNode(target.getAttribute("data-slug"), target.getAttribute("data-area") ?? "canonical");
    });
    this.#els.detail.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target.closest("[data-open-slug]") : null;
      if (target === null) return;
      void this.#selectNode(target.getAttribute("data-open-slug"), target.getAttribute("data-open-area") ?? "canonical");
    });
  }

  // ---------------------------------------------------------------- requests

  #backend() {
    const backend = this.#context?.backend;
    if (backend === undefined || typeof backend.forScope !== "function") return undefined;
    const peer = backend.forScope({ kind: "machine" });
    return peer !== undefined && typeof peer.request === "function" ? peer : undefined;
  }

  async #loadStatus() {
    const backend = this.#backend();
    if (backend === undefined) {
      this.#status = undefined;
      this.#statusError = "This PI WEB host does not expose the memory browser backend.";
      this.#renderStatusLine();
      return;
    }
    try {
      const status = await backend.request(STATUS_OPERATION, {});
      this.#status = status;
      this.#statusError = typeof status?.error === "string" ? status.error : null;
    } catch (error) {
      this.#status = undefined;
      this.#statusError = messageOf(error);
    }
    this.#renderStatusLine();
  }

  async #loadList(force = false) {
    if (this.#listLoading) return;
    if (this.#nodesLoaded && !force) return;
    const backend = this.#backend();
    if (backend === undefined) return;
    const seq = ++this.#listSeq;
    this.#listLoading = true;
    this.#listError = null;
    this.#renderStatusLine();
    try {
      const response = await backend.request(LIST_OPERATION, {});
      if (seq !== this.#listSeq) return;
      this.#nodes = Array.isArray(response?.nodes) ? response.nodes : [];
      this.#nodesLoaded = true;
      if (this.#status === undefined && typeof response?.root === "string") {
        this.#status = { root: response.root, live: response.live === true };
      } else if (this.#status !== undefined) {
        this.#status = { ...this.#status, live: response?.live === true };
      }
      this.#renderMeta();
      this.#renderList();
      if (this.#selected !== null) this.#renderDetail();
    } catch (error) {
      if (seq !== this.#listSeq) return;
      this.#listError = messageOf(error);
    } finally {
      if (seq === this.#listSeq) {
        this.#listLoading = false;
        this.#renderStatusLine();
        this.#renderList();
      }
    }
  }

  #scheduleSearch() {
    if (this.#searchDebounce !== undefined) clearTimeout(this.#searchDebounce);
    this.#searchDebounce = setTimeout(() => {
      this.#searchDebounce = undefined;
      void this.#runSearch();
    }, DEBOUNCE_MS);
  }

  async #runSearch() {
    const query = this.#searchQuery.trim();
    if (query === "") {
      this.#searchResults = null;
      this.#searchError = null;
      this.#searching = false;
      this.#searchController?.abort();
      this.#renderSearch();
      return;
    }
    const backend = this.#backend();
    if (backend === undefined) {
      this.#searchError = "This PI WEB host does not expose the memory browser backend.";
      this.#searchResults = null;
      this.#renderSearch();
      return;
    }
    this.#searchController?.abort();
    const controller = new AbortController();
    this.#searchController = controller;
    const seq = ++this.#searchSeq;
    this.#searching = true;
    this.#searchError = null;
    this.#renderSearch();
    try {
      const input = { query, corpus: this.#searchCorpus, limit: 50 };
      if (this.#searchMode !== "") input.mode = this.#searchMode;
      const response = await backend.request(SEARCH_OPERATION, input, { signal: controller.signal });
      if (seq !== this.#searchSeq) return;
      this.#searchResults = response;
      this.#searchError = null;
    } catch (error) {
      if (seq !== this.#searchSeq || controller.signal.aborted) return;
      this.#searchError = messageOf(error);
      this.#searchResults = null;
    } finally {
      if (seq === this.#searchSeq) {
        this.#searching = false;
        this.#renderSearch();
      }
    }
  }

  async #selectNode(slug, area) {
    if (typeof slug !== "string" || slug === "") return;
    this.#selected = { slug, area };
    this.#detail = null;
    this.#renderList();
    this.#renderDetail();
    await this.#loadDetail(slug, area);
  }

  async #loadDetail(slug, area) {
    const backend = this.#backend();
    if (backend === undefined) {
      this.#detailError = "This PI WEB host does not expose the memory browser backend.";
      this.#detail = null;
      this.#renderDetail();
      return;
    }
    this.#detailController?.abort();
    const controller = new AbortController();
    this.#detailController = controller;
    const seq = ++this.#detailSeq;
    this.#detailLoading = true;
    this.#detailError = null;
    this.#renderDetail();
    try {
      const response = await backend.request(NODE_OPERATION, { slug, area }, { signal: controller.signal });
      if (seq !== this.#detailSeq) return;
      this.#detail = response?.node ?? null;
      this.#detailError = this.#detail === null ? "The backend returned no node." : null;
    } catch (error) {
      if (seq !== this.#detailSeq || controller.signal.aborted) return;
      this.#detail = null;
      this.#detailError = messageOf(error);
    } finally {
      if (seq === this.#detailSeq) {
        this.#detailLoading = false;
        this.#renderDetail();
      }
    }
  }

  #openResult(result) {
    if (typeof result?.slug !== "string" || result.slug === "") {
      return;
    }
    const area = result.kind === "staging-candidate" ? "staging" : "canonical";
    this.#setView("browse");
    void this.#selectNode(result.slug, area);
  }

  // ------------------------------------------------------------------ state

  #setView(view) {
    this.#view = view === "browse" ? "browse" : "search";
    this.#renderAll();
  }

  // ------------------------------------------------------------------ render

  #renderAll() {
    this.#els.searchView.hidden = this.#view !== "search";
    this.#els.browseView.hidden = this.#view !== "browse";
    for (const tab of this.#els.tabs) {
      const active = tab.getAttribute("data-tab") === this.#view;
      tab.setAttribute("aria-selected", active ? "true" : "false");
      tab.classList.toggle("active", active);
    }
    this.#renderStatusLine();
    this.#renderMeta();
    this.#renderSearch();
    this.#renderList();
    this.#renderDetail();
  }

  #renderStatusLine() {
    const line = this.#els.statusLine;
    if (line === undefined) return;
    const parts = [];
    if (this.#statusError !== null) parts.push(`Store: ${this.#statusError}`);
    else if (typeof this.#status?.root === "string") parts.push(this.#status.root);
    if (this.#status !== undefined) {
      parts.push(this.#status.live === true
        ? "Live search: available"
        : "Live search: unavailable — open a conversation with pi-friend-memory loaded");
    }
    if (this.#listLoading) parts.push("Loading nodes…");
    if (this.#listError !== null) parts.push(`List failed: ${this.#listError}`);
    line.textContent = parts.join(" · ");
    line.classList.toggle("live", this.#status?.live === true);
  }

  #renderMeta() {
    const meta = this.#els.meta;
    if (meta === undefined) return;
    const canonical = this.#nodes.filter((node) => node.area === "canonical").length;
    const staging = this.#nodes.filter((node) => node.area === "staging").length;
    meta.textContent = this.#nodesLoaded
      ? `${canonical} canonical · ${staging} staging`
      : "";
  }

  #renderSearch() {
    const status = this.#els.searchStatus;
    const results = this.#els.results;
    if (status === undefined || results === undefined) return;
    const parts = [];
    if (this.#searching) parts.push("Searching…");
    if (this.#searchError !== null) parts.push(this.#searchError);
    if (!this.#searching && this.#searchError === null && this.#searchQuery.trim() === "") {
      parts.push("Type to search memory and indexed documents.");
      parts.push("Search uses the live memory extension; browsing works from disk when it is unavailable.");
    }
    if (this.#searchResults !== null && !this.#searching) {
      const count = Array.isArray(this.#searchResults.results) ? this.#searchResults.results.length : 0;
      const mode = typeof this.#searchResults.mode === "string" ? this.#searchResults.mode : "";
      parts.push(`${count} result${count === 1 ? "" : "s"}${mode === "" ? "" : ` · ${mode}`}`);
      if (this.#searchResults.degraded === true) {
        parts.push("embeddings unavailable, searched with keyword");
      }
    }
    status.textContent = parts.join(" · ");

    results.replaceChildren();
    const list = Array.isArray(this.#searchResults?.results) ? this.#searchResults.results : [];
    if (list.length === 0) {
      if (
        !this.#searching &&
        this.#searchError === null &&
        this.#searchResults !== null &&
        this.#searchQuery.trim() !== ""
      ) {
        const empty = document.createElement("p");
        empty.className = "empty";
        empty.textContent = "No matches.";
        results.append(empty);
      }
      return;
    }
    for (const [index, result] of list.entries()) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "result";
      row.setAttribute("data-result-index", String(index));
      const openable = typeof result.slug === "string" && result.slug !== "";
      row.disabled = !openable;
      if (!openable) row.title = "Indexed documents open from the Files panel";

      const heading = document.createElement("div");
      heading.className = "result-heading";
      const title = document.createElement("span");
      title.className = "result-title";
      title.textContent = result.title ?? result.slug ?? result.relativePath ?? "(untitled)";
      heading.append(title);

      const kind = kindLabel(result);
      if (kind !== "") heading.append(chip(kind));
      if (typeof result.type === "string") heading.append(chip(result.type));
      const score = typeof result.score === "number" ? `score ${result.score.toFixed(2)}` : "";
      const when = typeof result.modifiedAt === "string" ? result.modifiedAt.slice(0, 10) : "";
      const tail = [score, when].filter(Boolean).join(" · ");
      if (tail !== "") {
        const meta = document.createElement("span");
        meta.className = "result-meta";
        meta.textContent = tail;
        heading.append(meta);
      }
      row.append(heading);

      if (typeof result.snippet === "string" && result.snippet !== "") {
        const snippet = document.createElement("div");
        snippet.className = "snippet";
        snippet.textContent = result.snippet;
        row.append(snippet);
      }
      const extra = [];
      if (Array.isArray(result.speaker) && result.speaker.length > 0) {
        extra.push(result.speaker.map((entry) => entry?.name).filter(Boolean).join(", "));
      }
      if (Array.isArray(result.tags) && result.tags.length > 0) {
        extra.push(result.tags.slice(0, 6).map((tag) => `#${tag}`).join(" "));
      }
      if (typeof result.relativePath === "string") extra.push(result.relativePath);
      if (extra.length > 0) {
        const meta = document.createElement("div");
        meta.className = "result-extra";
        meta.textContent = extra.join(" · ");
        row.append(meta);
      }
      results.append(row);
    }
  }

  #filteredNodes() {
    const needle = this.#filterText.trim().toLowerCase();
    return this.#nodes.filter((node) => {
      if (this.#filterType !== "") {
        const type = node.type ?? "";
        if (type !== this.#filterType) return false;
      }
      if (needle === "") return true;
      const haystack = [
        node.title,
        node.slug,
        node.type,
        node.excerpt,
        ...(Array.isArray(node.tags) ? node.tags : []),
        ...(Array.isArray(node.speakers) ? node.speakers.map((entry) => entry?.name ?? "") : []),
      ]
        .filter((part) => typeof part === "string")
        .join("\n")
        .toLowerCase();
      return haystack.includes(needle);
    });
  }

  #renderList() {
    const list = this.#els.list;
    if (list === undefined) return;
    list.replaceChildren();
    if (!this.#nodesLoaded) {
      const message = document.createElement("p");
      message.className = "empty";
      message.textContent = this.#listLoading ? "Loading…" : this.#listError ?? "No nodes loaded.";
      list.append(message);
      return;
    }
    const nodes = this.#filteredNodes();
    if (nodes.length === 0) {
      const message = document.createElement("p");
      message.className = "empty";
      message.textContent = this.#nodes.length === 0 ? "No memory nodes found." : "No nodes match the filter.";
      list.append(message);
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const node of nodes) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "node-row";
      row.setAttribute("data-slug", node.slug);
      row.setAttribute("data-area", node.area);
      row.setAttribute("role", "option");
      const selected = this.#selected?.slug === node.slug && this.#selected?.area === node.area;
      row.setAttribute("aria-selected", selected ? "true" : "false");
      row.classList.toggle("selected", selected);

      const title = document.createElement("span");
      title.className = "node-title";
      title.textContent = node.title ?? node.slug;
      row.append(title);

      const meta = document.createElement("span");
      meta.className = "node-meta";
      const bits = [];
      if (typeof node.type === "string") bits.push(node.type);
      if (node.area === "staging") bits.push("candidate");
      if (typeof node.modifiedAt === "string") bits.push(node.modifiedAt.slice(0, 10));
      meta.textContent = bits.join(" · ");
      row.append(meta);
      fragment.append(row);
    }
    list.append(fragment);
  }

  #renderDetail() {
    const detail = this.#els.detail;
    if (detail === undefined) return;
    detail.replaceChildren();
    if (this.#selected === null) {
      const hint = document.createElement("p");
      hint.className = "empty detail-hint";
      hint.textContent = "Select a node from the list or from search results.";
      detail.append(hint);
      return;
    }
    if (this.#detailLoading && this.#detail === null) {
      const message = document.createElement("p");
      message.className = "empty";
      message.textContent = "Loading node…";
      detail.append(message);
      return;
    }
    if (this.#detailError !== null) {
      const message = document.createElement("p");
      message.className = "detail-error";
      message.textContent = this.#detailError;
      detail.append(message);
      return;
    }
    const node = this.#detail;
    if (node === null) return;
    const fm = node.frontMatter !== null && typeof node.frontMatter === "object" ? node.frontMatter : {};

    const heading = document.createElement("h2");
    heading.className = "detail-title";
    heading.textContent = typeof fm.title === "string" ? fm.title : node.slug;
    detail.append(heading);

    const badges = document.createElement("div");
    badges.className = "detail-badges";
    if (typeof fm.type === "string") badges.append(chip(fm.type));
    if (typeof fm.status === "string") badges.append(chip(fm.status));
    badges.append(chip(node.area === "staging" ? "staging" : "canonical"));
    if (typeof fm.use_count === "number") badges.append(chip(`used ${fm.use_count}×`));
    detail.append(badges);

    const slugLine = document.createElement("div");
    slugLine.className = "detail-slug";
    slugLine.textContent = node.slug;
    detail.append(slugLine);

    if (typeof node.error === "string" && node.error !== "") {
      const error = document.createElement("p");
      error.className = "detail-error";
      error.textContent = node.error;
      detail.append(error);
    }

    const dates = [];
    if (typeof fm.created === "string") dates.push(`created ${formatTimestamp(fm.created)}`);
    if (typeof fm.edited === "string") dates.push(`edited ${formatTimestamp(fm.edited)}`);
    if (dates.length > 0) {
      const line = document.createElement("div");
      line.className = "detail-dates";
      line.textContent = dates.join(" · ");
      detail.append(line);
    }

    if (Array.isArray(fm.speaker) && fm.speaker.length > 0) {
      const speakers = document.createElement("div");
      speakers.className = "detail-line";
      const label = document.createElement("span");
      label.className = "detail-label";
      label.textContent = "Heard from";
      speakers.append(label, document.createTextNode(speakerText(fm.speaker)));
      detail.append(speakers);
    }
    if (Array.isArray(fm.agents) && fm.agents.length > 0) {
      const agents = document.createElement("div");
      agents.className = "detail-line";
      const label = document.createElement("span");
      label.className = "detail-label";
      label.textContent = "Agents";
      agents.append(label, document.createTextNode(fm.agents.filter((entry) => typeof entry === "string").join(", ")));
      detail.append(agents);
    }
    if (Array.isArray(fm.tags) && fm.tags.length > 0) {
      const tags = document.createElement("div");
      tags.className = "chips";
      for (const tag of fm.tags) {
        if (typeof tag !== "string") continue;
        const tagChip = chip(`#${tag}`);
        tagChip.classList.add("tag-chip");
        tags.append(tagChip);
      }
      detail.append(tags);
    }
    if (typeof fm.open_thread === "string" && fm.open_thread !== "") {
      const thread = document.createElement("blockquote");
      thread.className = "open-thread";
      const label = document.createElement("strong");
      label.textContent = "Left open: ";
      thread.append(label, document.createTextNode(fm.open_thread));
      detail.append(thread);
    }

    const body = document.createElement("div");
    body.className = "body";
    body.textContent = typeof node.body === "string" ? node.body : "";
    detail.append(body);

    const links = Array.isArray(fm.links) ? fm.links.filter((entry) => typeof entry === "string") : [];
    const backlinks = this.#backlinksFor(node.slug, node.area);
    const linkSection = document.createElement("section");
    linkSection.className = "links-section";
    const linksHeading = document.createElement("h3");
    linksHeading.textContent = `Links (${links.length})`;
    linkSection.append(linksHeading, this.#renderLinkChips(links));
    const backlinksHeading = document.createElement("h3");
    backlinksHeading.textContent = `Backlinks (${backlinks.length})`;
    linkSection.append(backlinksHeading, this.#renderLinkChips(backlinks.map((entry) => entry.slug), backlinks));
    detail.append(linkSection);

    this.#renderLocalGraph(detail, node, links, backlinks);
  }

  #nodeIndex() {
    const map = new Map();
    for (const node of this.#nodes) {
      const key = `${node.area}:${node.slug}`;
      map.set(key, node);
    }
    return map;
  }

  #resolveNode(slug) {
    return (
      this.#nodes.find((node) => node.area === "canonical" && node.slug === slug) ??
      this.#nodes.find((node) => node.slug === slug) ??
      null
    );
  }

  #backlinksFor(slug, area) {
    const result = [];
    const seen = new Set();
    for (const node of this.#nodes) {
      if (node.slug === slug && node.area === area) continue;
      const links = Array.isArray(node.links) ? node.links : [];
      if (!links.includes(slug)) continue;
      const key = `${node.area}:${node.slug}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(node);
    }
    return result;
  }

  #renderLinkChips(slugs, resolvedNodes) {
    const container = document.createElement("div");
    container.className = "chips";
    if (slugs.length === 0) {
      const none = document.createElement("span");
      none.className = "empty-inline";
      none.textContent = "none";
      container.append(none);
      return container;
    }
    for (const [index, slug] of slugs.entries()) {
      const resolved = resolvedNodes?.[index] ?? this.#resolveNode(slug);
      if (resolved === null || resolved === undefined) {
        const missing = chip(slug);
        missing.classList.add("missing-link");
        missing.title = "No node with this slug in the loaded list";
        container.append(missing);
        continue;
      }
      const button = document.createElement("button");
      button.type = "button";
      button.className = "chip link-chip";
      button.setAttribute("data-open-slug", resolved.slug);
      button.setAttribute("data-open-area", resolved.area);
      button.textContent = resolved.title ?? resolved.slug;
      button.title = resolved.slug;
      container.append(button);
    }
    return container;
  }

  #renderLocalGraph(container, node, links, backlinks) {
    const section = document.createElement("section");
    section.className = "graph-section";
    const heading = document.createElement("h3");
    heading.textContent = "Link graph";
    section.append(heading);

    const neighbours = new Map();
    for (const slug of links) {
      const resolved = this.#resolveNode(slug);
      const key = resolved === null ? `missing:${slug}` : `${resolved.area}:${resolved.slug}`;
      if (key === `${node.area}:${node.slug}`) continue;
      neighbours.set(key, { slug, area: resolved?.area ?? null, title: resolved?.title ?? slug, out: true, in: false, missing: resolved === null });
    }
    for (const entry of backlinks) {
      const key = `${entry.area}:${entry.slug}`;
      const existing = neighbours.get(key);
      if (existing !== undefined) {
        existing.in = true;
        continue;
      }
      neighbours.set(key, { slug: entry.slug, area: entry.area, title: entry.title ?? entry.slug, out: false, in: true, missing: false });
    }

    if (neighbours.size === 0) {
      const none = document.createElement("p");
      none.className = "empty";
      none.textContent = "No links recorded in either direction.";
      section.append(none);
      container.append(section);
      return;
    }

    const list = [...neighbours.values()].slice(0, 12);
    const overflow = neighbours.size - list.length;
    const SVG_NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 420 300");
    svg.setAttribute("class", "graph");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "Nodes linked to the selected node");

    const cx = 210;
    const cy = 150;
    const radius = 100;
    const make = (name, attrs) => {
      const element = document.createElementNS(SVG_NS, name);
      for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
      return element;
    };

    for (const [index, neighbour] of list.entries()) {
      const angle = -Math.PI / 2 + (index * 2 * Math.PI) / list.length;
      const x = cx + Math.cos(angle) * radius;
      const y = cy + Math.sin(angle) * radius;
      svg.append(make("line", { x1: cx, y1: cy, x2: x.toFixed(1), y2: y.toFixed(1), class: "graph-edge" }));
      const group = make("g", { class: `graph-node${neighbour.missing ? " missing" : ""}${neighbour.in && !neighbour.out ? " in-only" : ""}` });
      if (!neighbour.missing && neighbour.area !== null) {
        group.setAttribute("data-open-slug", neighbour.slug);
        group.setAttribute("data-open-area", neighbour.area);
        group.setAttribute("tabindex", "0");
        group.setAttribute("role", "button");
      }
      const tooltip = make("title", {});
      tooltip.textContent = `${neighbour.title}${neighbour.in && neighbour.out ? "" : neighbour.in ? " (links here)" : " (linked from here)"}`;
      group.append(tooltip);
      group.append(make("circle", { cx: x.toFixed(1), cy: y.toFixed(1), r: 7 }));
      const label = make("text", {
        x: x.toFixed(1),
        y: (y + 22).toFixed(1),
        "text-anchor": "middle",
        class: "graph-label",
      });
      label.textContent = truncate(neighbour.title, 18);
      group.append(label);
      svg.append(group);
    }

    const centre = make("g", { class: "graph-node centre" });
    centre.append(make("circle", { cx, cy, r: 9 }));
    const centreLabel = make("text", { x: cx, y: cy + 24, "text-anchor": "middle", class: "graph-label centre-label" });
    centreLabel.textContent = truncate(typeof node.frontMatter?.title === "string" ? node.frontMatter.title : node.slug, 22);
    centre.append(centreLabel);
    svg.append(centre);

    section.append(svg);
    if (overflow > 0) {
      const more = document.createElement("p");
      more.className = "empty";
      more.textContent = `…and ${overflow} more linked node${overflow === 1 ? "" : "s"}.`;
      section.append(more);
    }
    container.append(section);
  }
}

// ------------------------------------------------------------------ helpers

function chip(text) {
  const span = document.createElement("span");
  span.className = "chip";
  span.textContent = text;
  return span;
}

function kindLabel(result) {
  switch (result.kind) {
    case "node":
      return "memory";
    case "staging-candidate":
      return "candidate";
    case "document":
      return "document";
    default:
      return typeof result.kind === "string" ? result.kind : "";
  }
}

function speakerText(speakers) {
  return speakers
    .map((entry) => {
      if (entry === null || typeof entry !== "object") return "";
      const name = typeof entry.name === "string" ? entry.name : "";
      if (name === "") return "";
      const note = typeof entry.note === "string" && entry.note !== "" ? ` (${entry.note})` : "";
      const uncertain = entry.confident === false ? " — not certain" : "";
      return `${name}${uncertain}${note}`;
    })
    .filter(Boolean)
    .join("; ");
}

function formatTimestamp(value) {
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return value;
  return new Date(parsed).toISOString().replace("T", " ").replace(/\.\d+Z$/u, "Z");
}

function truncate(text, max) {
  const codePoints = [...String(text)];
  return codePoints.length <= max ? String(text) : `${codePoints.slice(0, max - 1).join("")}…`;
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}
