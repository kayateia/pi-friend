/**
 * pi-friend
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstat, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";
import { parseDocument } from "yaml";

/**
 * Disk-only memory reading for the PI WEB plugin.
 *
 * This lives in plain JavaScript because pi-web imports a server module
 * directly (it does not compile TypeScript for server entries), while the
 * extension itself is TypeScript. It mirrors the extension's layout and config
 * resolution rather than importing them, so the two must stay in step when
 * the on-disk shape changes.
 */

const FRONT_MATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u;
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const MAX_SLUG_LENGTH = 120;
const EXCERPT_CHARS = 220;
const CONFIG_FILENAME = "pi-friend-memory.yml";
const FRIEND_DIR = "pi-friend";

/** Areas the browser reads nodes from. History is not a live node area. */
export const NODE_AREAS = Object.freeze(["canonical", "staging"]);

/** Resolves Pi's agent directory (`PI_CODING_AGENT_DIR` or `~/.pi/agent`). */
export function defaultAgentDir(env = process.env, home = homedir()) {
  const configured = env.PI_CODING_AGENT_DIR?.trim();
  if (configured !== undefined && configured !== "") {
    return expandHome(configured, home);
  }
  return path.join(home, ".pi", "agent");
}

/**
 * Resolves the memory root from `pi-friend-memory.yml`, mirroring the
 * extension's `loadMemoryConfig`: missing file or absent `memory.root` means
 * `<agentDir>/pi-friend/memory`; `~` expands against the home directory and a
 * relative path resolves against the config directory.
 */
export async function resolveMemoryRoot(options = {}) {
  const home = options.homeDir ?? homedir();
  const agentDir = options.agentDir ?? defaultAgentDir(process.env, home);
  const configDir = path.join(agentDir, FRIEND_DIR);
  const configPath = path.join(configDir, CONFIG_FILENAME);
  const defaultRoot = path.join(configDir, "memory");

  let source;
  try {
    source = await readFile(configPath, "utf8");
  } catch (error) {
    if (getErrorCode(error) === "ENOENT") {
      return { root: defaultRoot, configPath, configDir };
    }
    throw new Error(`Could not read ${configPath}: ${errorMessage(error)}`);
  }

  let document;
  try {
    document = parseDocument(source, { prettyErrors: true, version: "1.2" });
  } catch (error) {
    throw new Error(`Could not parse ${configPath}: ${errorMessage(error)}`);
  }
  if (document.errors.length > 0) {
    throw new Error(`Could not parse ${configPath}: ${document.errors[0].message}`);
  }
  const value = document.toJS({ maxAliasCount: 50 });
  if (!isRecord(value)) {
    throw new Error(`${configPath} must contain a YAML object.`);
  }
  const memory = value.memory;
  if (memory === undefined) {
    return { root: defaultRoot, configPath, configDir };
  }
  if (!isRecord(memory)) {
    throw new Error(`${configPath}: memory must be a YAML object.`);
  }
  const configuredRoot = memory.root;
  if (configuredRoot === undefined) {
    return { root: defaultRoot, configPath, configDir };
  }
  if (typeof configuredRoot !== "string" || configuredRoot.trim() === "") {
    throw new Error(`${configPath}: memory.root must be a non-empty string.`);
  }
  const expanded = expandHome(configuredRoot.trim(), home);
  const root = path.isAbsolute(expanded)
    ? path.normalize(expanded)
    : path.resolve(configDir, expanded);
  return { root, configPath, configDir };
}

/**
 * Reads every canonical node and staging candidate under a memory root and
 * returns list summaries, newest first.
 *
 * A file that fails YAML parsing is still listed, with an `error` field, so a
 * broken node is visible instead of silently absent. Slug validation matches
 * the extension's so no stray filename can address a path outside the tree.
 */
export async function listMemoryNodes(root) {
  const entries = [];
  for (const area of NODE_AREAS) {
    const directory = area === "canonical" ? path.join(root, "nodes") : path.join(root, "staging");
    let dirents;
    try {
      dirents = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (getErrorCode(error) === "ENOENT") continue;
      throw new Error(`Could not list ${directory}: ${errorMessage(error)}`);
    }
    for (const dirent of dirents) {
      // The extension skips symlinks in the store; mirror that so a planted
      // link cannot make the browser read a file outside the memory tree.
      if (!dirent.isFile() || dirent.isSymbolicLink()) continue;
      if (dirent.name.endsWith(".md") === false) continue;
      const slug = dirent.name.slice(0, -3);
      if (!isValidSlug(slug)) continue;
      entries.push({ area, slug, file: path.join(directory, dirent.name) });
    }
  }

  const summaries = await Promise.all(
    entries.map(async ({ area, slug, file }) => {
      try {
        const text = await readFile(file, "utf8");
        return summarizeNode(slug, area, text);
      } catch (error) {
        return {
          slug,
          area,
          title: slug,
          type: null,
          status: area === "staging" ? "candidate" : "active",
          created: null,
          edited: null,
          modifiedAt: null,
          useCount: 0,
          tags: [],
          links: [],
          speakers: [],
          openThread: null,
          excerpt: "",
          error: `Could not read ${slug}.md: ${errorMessage(error)}`,
        };
      }
    }),
  );

  return summaries.sort(compareSummaries);
}

/**
 * Reads one node from disk, with its parsed front matter and exact body.
 * `area` is `canonical` (nodes/) or `staging` (staging/).
 */
export async function readMemoryNode(root, slug, area = "canonical") {
  if (!isValidSlug(slug)) {
    throw new Error("Slug must use lowercase letters, digits, and single hyphens.");
  }
  if (!NODE_AREAS.includes(area)) {
    throw new Error(`Unknown memory area: ${String(area)}`);
  }
  const directory = area === "canonical" ? path.join(root, "nodes") : path.join(root, "staging");
  const file = path.join(directory, `${slug}.md`);
  const relative = path.relative(root, file);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Memory node path escapes the configured root.");
  }
  let text;
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error(`Memory node ${slug} is not a regular file (${area}).`);
    }
    text = await readFile(file, "utf8");
  } catch (error) {
    if (getErrorCode(error) === "ENOENT") {
      throw new Error(`Memory node not found: ${slug} (${area})`);
    }
    if (error instanceof Error && error.message.startsWith("Memory node ")) throw error;
    throw new Error(`Could not read memory node ${slug}: ${errorMessage(error)}`);
  }

  const parts = splitFrontMatter(text);
  if (parts === null) {
    return {
      slug,
      area,
      frontMatter: {},
      body: text,
      error: "File has no YAML front matter.",
    };
  }
  const parsed = parseFrontMatter(parts.frontMatter);
  if (!parsed.ok) {
    return {
      slug,
      area,
      frontMatter: {},
      body: parts.body,
      error: `Invalid YAML front matter: ${parsed.error}`,
    };
  }
  return {
    slug,
    area,
    frontMatter: parsed.value,
    body: parts.body,
  };
}

/** Builds the summary the browser list displays, from one node file's text. */
export function summarizeNode(slug, area, text) {
  const parts = splitFrontMatter(text);
  if (parts === null) {
    return {
      slug,
      area,
      title: slug,
      type: null,
      status: area === "staging" ? "candidate" : "active",
      created: null,
      edited: null,
      modifiedAt: null,
      useCount: 0,
      tags: [],
      links: [],
      speakers: [],
      openThread: null,
      excerpt: excerptOf(text),
      error: "File has no YAML front matter.",
    };
  }
  const parsed = parseFrontMatter(parts.frontMatter);
  if (!parsed.ok) {
    return {
      slug,
      area,
      title: slug,
      type: null,
      status: area === "staging" ? "candidate" : "active",
      created: null,
      edited: null,
      modifiedAt: null,
      useCount: 0,
      tags: [],
      links: [],
      speakers: [],
      openThread: null,
      excerpt: excerptOf(parts.body),
      error: `Invalid YAML front matter: ${parsed.error}`,
    };
  }
  const fm = parsed.value;
  const created = stringOrNull(fm.created);
  const edited = stringOrNull(fm.edited);
  return {
    slug,
    area,
    title: stringOrNull(fm.title) ?? slug,
    type: stringOrNull(fm.type),
    status: stringOrNull(fm.status) ?? (area === "staging" ? "candidate" : "active"),
    created,
    edited,
    modifiedAt: edited ?? created,
    useCount: typeof fm.use_count === "number" && Number.isFinite(fm.use_count) ? fm.use_count : 0,
    tags: stringArray(fm.tags),
    links: stringArray(fm.links),
    speakers: speakerList(fm.speaker),
    openThread: stringOrNull(fm.open_thread),
    excerpt: excerptOf(parts.body),
  };
}

/** Splits leading strict front matter from the exact remaining body. */
export function splitFrontMatter(text) {
  const match = FRONT_MATTER_PATTERN.exec(text);
  if (match === null) return null;
  return {
    frontMatter: match[1] ?? "",
    body: text.slice(match[0].length),
  };
}

function parseFrontMatter(source) {
  let document;
  try {
    document = parseDocument(source, { prettyErrors: true, uniqueKeys: true, version: "1.2" });
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
  if (document.errors.length > 0 || document.warnings.length > 0) {
    const issue = document.errors[0] ?? document.warnings[0];
    return { ok: false, error: issue?.message ?? "unknown YAML error" };
  }
  const value = document.toJS({ maxAliasCount: 50 });
  if (!isRecord(value)) {
    return { ok: false, error: "Front matter must be a YAML object." };
  }
  return { ok: true, value };
}

/** Whitespace-normalised opening of a body, cut on a code-point boundary. */
function excerptOf(body) {
  const normalised = body.replace(/\s+/gu, " ").trim();
  const codePoints = [...normalised];
  if (codePoints.length <= EXCERPT_CHARS) return normalised;
  return `${codePoints.slice(0, EXCERPT_CHARS).join("")}…`;
}

function compareSummaries(left, right) {
  const leftAt = left.modifiedAt ?? "";
  const rightAt = right.modifiedAt ?? "";
  if (leftAt !== rightAt) return leftAt < rightAt ? 1 : -1;
  if (left.area !== right.area) return left.area === "canonical" ? -1 : 1;
  return left.slug.localeCompare(right.slug);
}

function isValidSlug(slug) {
  return slug.length > 0 && slug.length <= MAX_SLUG_LENGTH && SLUG_PATTERN.test(slug);
}

function speakerList(value) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const name = stringOrNull(entry.name);
    if (name === null) return [];
    return [{ name, confident: entry.confident === true }];
  });
}

function stringArray(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((entry) => typeof entry === "string");
}

function stringOrNull(value) {
  return typeof value === "string" ? value : null;
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expandHome(value, home) {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(home, value.slice(2));
  }
  return value;
}

function getErrorCode(error) {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
