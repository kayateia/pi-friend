/**
 * pi-friend-memory
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from "node:path";
import { stringify } from "yaml";
import type { MemoryFileKind } from "./paths.ts";
import { MemoryPathError, validateSlug } from "./paths.ts";
import {
  parseYamlRecord,
  splitMarkdownFrontMatter,
} from "./frontmatter.ts";

/**
 * Approved semantic categories for memory nodes.
 *
 * `experience` is a moment lived from the inside — written by someone who was
 * there, in the present of it, with what it was like and what it left open —
 * as distinct from a `fact` (true whether or not anyone was in the room) and
 * an `event` (something that happened, observed from outside). It is written
 * by hand: auto-capture never produces one.
 */
export const MEMORY_TYPES = [
  "dream",
  "fact",
  "preference",
  "event",
  "person-note",
  "experience",
] as const;

/** One approved memory node type. */
export type MemoryType = (typeof MEMORY_TYPES)[number];

/**
 * Returns true for synthesized memories that must not enter factual RAG,
 * automated capture, or dream-source selection as ordinary canon.
 */
export function isQuarantinedMemoryType(type: MemoryType): boolean {
  return type === "dream";
}

/** Lifecycle states for memory nodes. */
export const MEMORY_STATUSES = [
  "active",
  "candidate",
  "archived",
] as const;

/** One approved memory node lifecycle state. */
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

/** One attributed speaker in a memory node. */
export interface MemorySpeaker {
  name: string;
  confident: boolean;
  note?: string;
}

/** Operations that record where a memory's content came from. */
export const SOURCE_ACTIONS = ["add", "edit", "merge"] as const;

/** One approved origin action. */
export type SourceAction = (typeof SOURCE_ACTIONS)[number];

/**
 * One recorded origin of a change to a memory.
 *
 * Optional keys rather than a discriminated union: the record is written by
 * different callers (a tool, a capture pass, a sweep) and each supplies what it
 * knows. `sessionId` and `entryId` travel together — a session without the user
 * message that began the run identifies nothing a reader can open. `sweepRunId`
 * is the alternative for work that ran in a sweep, and the two are mutually
 * exclusive. `other` is the last resort, used only by the migration that
 * converted the single free-text `source` field this replaced.
 */
export interface MemorySource {
  action: SourceAction;
  /** Session the change happened in. */
  sessionId?: string;
  /** User-message entry that began the run which made the change. */
  entryId?: string;
  /** Sweep run that made the change. */
  sweepRunId?: string;
  /** Migrated free text that fits none of the identifying fields. */
  other?: string;
}

/** The keys a source record may carry; anything else is a typo. */
const SOURCE_KEYS = new Set([
  "action",
  "sessionId",
  "entryId",
  "sweepRunId",
  "other",
]);

/** Strict front matter stored at the top of every memory node. */
export interface MemoryNodeFrontMatter {
  title: string;
  type: MemoryType;
  speaker: MemorySpeaker[];
  agents: string[];
  created: string;
  last_used: string;
  use_count: number;
  decay_weight: number;
  status: MemoryStatus;
  emotional_flavour: string;
  tags: string[];
  links: string[];
  sources: MemorySource[];
  edited?: string;
  /**
   * The thread a moment left open, in one sentence, when it left one.
   *
   * An experience is not a closed claim: it has a place in time it came from
   * and something it still owes. Kept as its own field rather than folded into
   * the body so the renderer can show it under the scene and a reader can find
   * it without reading past the excerpt cap.
   */
  open_thread?: string;
  /**
   * History-only fields, present in files under `history/` and never expected
   * on a live node. See {@link HISTORY_FRONT_MATTER_KEYS}.
   */
  history_reason?: string;
  history_conflict?: string;
  history_children?: string[];
}

/** A fully parsed memory node, including its exact Markdown body. */
export interface ParsedMemoryNode {
  slug: string;
  frontMatter: MemoryNodeFrontMatter;
  /** Exact text after the closing front-matter delimiter. */
  body: string;
}

/** Storage location information used for location-aware validation. */
export interface MemoryNodeLocation {
  kind: MemoryFileKind;
  relativePath: string;
}

/** Error raised when a memory node has invalid or inconsistent metadata. */
export class MemorySchemaError extends Error {
  readonly field: string | undefined;

  constructor(
    message: string,
    options: { field?: string; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = "MemorySchemaError";
    this.field = options.field;
  }
}

const TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** Front-matter key holding the memory's tone. British spelling, since 2026-11. */
export const EMOTIONAL_FLAVOUR_KEY = "emotional_flavour";

/**
 * The spelling before the rename.
 *
 * Nothing writes it. It is named here so the unknown-field error can recognise a
 * file that predates the migration and say so, instead of reporting a typo.
 */
export const LEGACY_EMOTIONAL_FLAVOR_KEY = "emotional_flavor";

const FRONT_MATTER_KEYS = new Set([
  "title",
  "type",
  "speaker",
  "agents",
  "created",
  "last_used",
  "use_count",
  "decay_weight",
  "status",
  "emotional_flavour",
  "tags",
  "links",
  "sources",
  "edited",
  "open_thread",
]);

/**
 * Front-matter keys that only a history entry carries.
 *
 * A history file is a memory as it was, plus what the operation that ended that
 * version knew: why it was edited, whether a merge found a conflict, which nodes
 * a split produced. They are accepted only under `history/`, so a live node
 * carrying one is a defect rather than a style choice.
 */
export const HISTORY_FRONT_MATTER_KEYS = [
  "history_reason",
  "history_conflict",
  "history_children",
] as const;

const REQUIRED_FRONT_MATTER_KEYS = [
  "title",
  "type",
  "speaker",
  "agents",
  "created",
  "last_used",
  "use_count",
  "decay_weight",
  "status",
  "emotional_flavour",
  "tags",
  "links",
] as const;

const SPEAKER_KEYS = new Set(["name", "confident", "note"]);

/**
 * Parses and validates a memory node from its complete Markdown text.
 *
 * The returned body is an exact suffix of the source and is never normalized.
 */
export function parseMemoryNode(
  text: string,
  slug: string,
  location?: MemoryNodeLocation,
  options: { allowHistoryFields?: boolean } = {},
): ParsedMemoryNode {
  const validSlug = validateSlugForSchema(slug, "slug");
  const sections = splitFrontMatter(text, validSlug);
  const parsedYaml = parseYamlRecord(sections.frontMatter);
  if (!parsedYaml.ok) {
    throw new MemorySchemaError(
      `Invalid YAML front matter for ${validSlug}: ${parsedYaml.error}`,
    );
  }

  const frontMatter = validateMemoryNodeFrontMatter(parsedYaml.value, validSlug, {
    allowHistoryFields:
      options.allowHistoryFields === true ||
      (location !== undefined && location.relativePath.startsWith("history/")),
  });
  const node: ParsedMemoryNode = {
    slug: validSlug,
    frontMatter,
    body: sections.body,
  };

  if (location) {
    validateMemoryNodeLocation(node, location);
  }

  return node;
}

/** Parses a node file and derives its slug from the filename. */
export function parseMemoryNodeFile(
  text: string,
  location: MemoryNodeLocation,
): ParsedMemoryNode {
  if (location.kind === "document") {
    throw new MemorySchemaError(
      `${location.relativePath} is a plain document, not a memory node.`,
    );
  }
  if (!location.relativePath.endsWith(".md")) {
    throw new MemorySchemaError(
      `${location.relativePath} must use the .md extension.`,
    );
  }

  const slug = path.posix.basename(location.relativePath, ".md");
  return parseMemoryNode(text, slug, location);
}

/** Validates an already-decoded front-matter value. */
export function validateMemoryNodeFrontMatter(
  value: unknown,
  slug: string,
  options: { allowHistoryFields?: boolean } = {},
): MemoryNodeFrontMatter {
  validateSlugForSchema(slug, "slug");

  if (!isRecord(value)) {
    throw new MemorySchemaError(
      `Front matter for ${slug} must be a YAML object.`,
    );
  }

  const allowed = options.allowHistoryFields === true
    ? new Set<string>([...FRONT_MATTER_KEYS, ...HISTORY_FRONT_MATTER_KEYS])
    : FRONT_MATTER_KEYS;
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      // A store migrated from before the spelling change has been rewritten in
      // place, so this is not a supported alias — it is a file that predates the
      // rename (a restore from an old snapshot, or a copy from another
      // instance). Say what to do rather than accept a key nobody writes again.
      const hint =
        key === LEGACY_EMOTIONAL_FLAVOR_KEY
          ? ` This file predates the ${LEGACY_EMOTIONAL_FLAVOR_KEY} → ${EMOTIONAL_FLAVOUR_KEY} rename; re-run scripts/migrate-flavour.ts to convert it.`
          : "";
      throw new MemorySchemaError(
        `Unknown front-matter field "${key}" in ${slug}.${hint}`,
        { field: key },
      );
    }
  }

  for (const key of REQUIRED_FRONT_MATTER_KEYS) {
    if (!(key in value)) {
      throw new MemorySchemaError(
        `Missing required front-matter field "${key}" in ${slug}.`,
        { field: key },
      );
    }
  }

  const title = requireNonEmptyString(value.title, "title", slug);
  const type = requireEnum(value.type, MEMORY_TYPES, "type", slug);
  const speaker = parseSpeakers(value.speaker, slug);
  const agents = parseStringList(value.agents, "agents", slug);
  const created = requireTimestamp(value.created, "created", slug);
  const lastUsed = requireTimestamp(value.last_used, "last_used", slug);
  const useCount = requireNonNegativeInteger(value.use_count, "use_count", slug);
  const decayWeight = requireDecayWeight(value.decay_weight, slug);
  const status = requireEnum(value.status, MEMORY_STATUSES, "status", slug);
  const emotionalFlavour = requireString(
    value.emotional_flavour,
    "emotional_flavour",
    slug,
  ).trim();
  const tags = parseStringList(value.tags, "tags", slug);
  const links = parseSlugList(value.links, "links", slug);
  const sources =
    value.sources === undefined ? [] : parseSources(value.sources, slug);
  const edited =
    value.edited === undefined
      ? undefined
      : requireTimestamp(value.edited, "edited", slug);
  const historyReason =
    value.history_reason === undefined
      ? undefined
      : requireString(value.history_reason, "history_reason", slug).trim();
  const historyConflict =
    value.history_conflict === undefined
      ? undefined
      : requireString(value.history_conflict, "history_conflict", slug).trim();
  const historyChildren =
    value.history_children === undefined
      ? undefined
      : parseSlugList(value.history_children, "history_children", slug);
  const openThread =
    value.open_thread === undefined
      ? undefined
      : requireNonEmptyString(value.open_thread, "open_thread", slug);

  if (Date.parse(lastUsed) < Date.parse(created)) {
    throw new MemorySchemaError(
      `last_used must not be earlier than created in ${slug}.`,
      { field: "last_used" },
    );
  }
  if (edited !== undefined && Date.parse(edited) < Date.parse(created)) {
    throw new MemorySchemaError(
      `edited must not be earlier than created in ${slug}.`,
      { field: "edited" },
    );
  }

  return {
    title,
    type,
    speaker,
    agents,
    created,
    last_used: lastUsed,
    use_count: useCount,
    decay_weight: decayWeight,
    status,
    emotional_flavour: emotionalFlavour,
    tags,
    links,
    sources,
    ...(edited === undefined ? {} : { edited }),
    ...(openThread === undefined ? {} : { open_thread: openThread }),
    ...(historyReason === undefined ? {} : { history_reason: historyReason }),
    ...(historyConflict === undefined
      ? {}
      : { history_conflict: historyConflict }),
    ...(historyChildren === undefined
      ? {}
      : { history_children: historyChildren }),
  };
}

/** Enforces status and type rules implied by a node's storage location. */
export function validateMemoryNodeLocation(
  node: ParsedMemoryNode,
  location: MemoryNodeLocation,
): void {
  if (location.kind === "document") {
    throw new MemorySchemaError(
      `${location.relativePath} is a plain document, not a memory node.`,
    );
  }

  const normalizedPath = location.relativePath.split(path.sep).join("/");
  if (
    location.kind === "staging-candidate" &&
    !normalizedPath.startsWith("staging/")
  ) {
    throw new MemorySchemaError(
      `Staging candidate location must be under staging/: ${location.relativePath}`,
    );
  }
  if (location.kind === "node" && !normalizedPath.startsWith("nodes/")) {
    throw new MemorySchemaError(
      `Canonical node location must be under nodes/: ${location.relativePath}`,
    );
  }

  if (
    location.kind === "staging-candidate" &&
    node.frontMatter.status !== "candidate"
  ) {
    throw new MemorySchemaError(
      `Staging node ${node.slug} must have status "candidate".`,
      { field: "status" },
    );
  }

  // A candidate is never edited: there is no tool that edits one, and a
  // restored candidate is copied rather than amended. `edited` on a staging
  // file therefore dates nothing, and it is not harmless, because
  // `edited ?? created` is the content timestamp a sync compares — an inherited
  // value would let a draft claim to be newer than it is.
  if (
    location.kind === "staging-candidate" &&
    node.frontMatter.edited !== undefined
  ) {
    throw new MemorySchemaError(
      `"edited" must be absent from front matter for staging node ${node.slug}; only canonical memories can be edited.`,
      { field: "edited" },
    );
  }

  if (location.kind === "node" && node.frontMatter.status === "candidate") {
    throw new MemorySchemaError(
      `Canonical node ${node.slug} must not retain candidate status.`,
      { field: "status" },
    );
  }

  if (
    location.kind === "staging-candidate" &&
    isQuarantinedMemoryType(node.frontMatter.type)
  ) {
    throw new MemorySchemaError(
      `${node.frontMatter.type} node ${node.slug} cannot be a staging candidate; a dream is synthesized from canonical memories and is never captured.`,
      { field: "type" },
    );
  }

  // History fields describe what ended a version. On a live node they are a
  // leaked record, and a restore that forgot to strip them should fail here
  // rather than store them silently.
  const carriesHistoryFields = HISTORY_FRONT_MATTER_KEYS.filter(
    (key) => node.frontMatter[key] !== undefined,
  );
  if (carriesHistoryFields.length > 0 && !normalizedPath.startsWith("history/")) {
    throw new MemorySchemaError(
      `${node.slug} carries history-only front matter outside history/: ${carriesHistoryFields.join(", ")}.`,
    );
  }
}

/** Serializes a parsed node with deterministic front matter and exact body. */
export function serializeMemoryNode(node: ParsedMemoryNode): string {
  const validSlug = validateSlugForSchema(node.slug, "slug");
  const frontMatter = validateMemoryNodeFrontMatter(node.frontMatter, validSlug, {
    allowHistoryFields: true,
  });
  if (node.body.trim() === "") {
    throw new MemorySchemaError(`Memory node ${validSlug} must have a body.`, {
      field: "body",
    });
  }

  const orderedFrontMatter: MemoryNodeFrontMatter = {
    title: frontMatter.title,
    type: frontMatter.type,
    speaker: frontMatter.speaker,
    agents: frontMatter.agents,
    created: frontMatter.created,
    last_used: frontMatter.last_used,
    use_count: frontMatter.use_count,
    decay_weight: frontMatter.decay_weight,
    status: frontMatter.status,
    emotional_flavour: frontMatter.emotional_flavour,
    tags: frontMatter.tags,
    links: frontMatter.links,
    sources: frontMatter.sources,
    ...(frontMatter.edited === undefined ? {} : { edited: frontMatter.edited }),
    ...(frontMatter.open_thread === undefined
      ? {}
      : { open_thread: frontMatter.open_thread }),
    ...(frontMatter.history_reason === undefined
      ? {}
      : { history_reason: frontMatter.history_reason }),
    ...(frontMatter.history_conflict === undefined
      ? {}
      : { history_conflict: frontMatter.history_conflict }),
    ...(frontMatter.history_children === undefined
      ? {}
      : { history_children: frontMatter.history_children }),
  };

  const yamlSource = stringify(orderedFrontMatter, {
    lineWidth: 0,
    version: "1.2",
  });

  return `---\n${yamlSource}---\n${node.body}`;
}

/** Splits delimiters from YAML and preserves the remaining body exactly. */
function splitFrontMatter(
  text: string,
  slug: string,
): { frontMatter: string; body: string } {
  const sections = splitMarkdownFrontMatter(text);
  if (!sections) {
    throw new MemorySchemaError(
      `Memory node ${slug} must start with strict YAML front matter.`,
    );
  }

  const body = sections.body;
  if (body.trim() === "") {
    throw new MemorySchemaError(`Memory node ${slug} must have a body.`, {
      field: "body",
    });
  }

  return {
    frontMatter: sections.frontMatter,
    body,
  };
}

/** Parses ordered speaker attribution records. */
function parseSpeakers(value: unknown, slug: string): MemorySpeaker[] {
  if (!Array.isArray(value)) {
    throw fieldTypeError("speaker", "an array", slug);
  }

  return value.map((speakerValue, index) => {
    const field = `speaker[${index}]`;
    if (!isRecord(speakerValue)) {
      throw fieldTypeError(field, "an object", slug);
    }

    for (const key of Object.keys(speakerValue)) {
      if (!SPEAKER_KEYS.has(key)) {
        throw new MemorySchemaError(
          `Unknown field "${key}" in ${field} for ${slug}.`,
          { field: `${field}.${key}` },
        );
      }
    }

    if (!("name" in speakerValue) || !("confident" in speakerValue)) {
      throw new MemorySchemaError(
        `${field} in ${slug} requires name and confident.`,
        { field },
      );
    }

    const name = requireNonEmptyString(
      speakerValue.name,
      `${field}.name`,
      slug,
    );
    if (typeof speakerValue.confident !== "boolean") {
      throw fieldTypeError(`${field}.confident`, "a boolean", slug);
    }

    const note =
      speakerValue.note === undefined
        ? undefined
        : requireString(speakerValue.note, `${field}.note`, slug).trim();

    return {
      name,
      confident: speakerValue.confident,
      ...(note === undefined ? {} : { note }),
    };
  });
}

/** Parses a unique, non-empty string list while preserving order. */
function parseStringList(
  value: unknown,
  field: string,
  slug: string,
): string[] {
  if (!Array.isArray(value)) {
    throw fieldTypeError(field, "an array", slug);
  }

  const items = value.map((item, index) => {
    if (typeof item !== "string") {
      throw fieldTypeError(`${field}[${index}]`, "a string", slug);
    }

    const normalized = item.trim();
    if (normalized === "") {
      throw new MemorySchemaError(
        `${field}[${index}] in ${slug} must not be empty.`,
        { field: `${field}[${index}]` },
      );
    }
    return normalized;
  });

  rejectDuplicates(items, field, slug);
  return items;
}

/** Parses and validates a unique list of memory slugs. */
/**
 * Parses the recorded origins of a memory.
 *
 * Every property is checked rather than trusted: a record is a claim about
 * where something came from, so a half-filled one is worse than none. The
 * grouping rules — session with the entry that began the run, sweep run on its
 * own, at least one identifying field — are what make a record usable by a
 * reader later; without them it would be a timestamp with no way to follow it.
 */
function parseSources(value: unknown, slug: string): MemorySource[] {
  if (!Array.isArray(value)) {
    throw fieldTypeError("sources", "an array", slug);
  }

  return value.map((item, index) => {
    const field = `sources[${index}]`;
    if (!isRecord(item)) {
      throw new MemorySchemaError(
        `${field} in ${slug} must be an object.`,
        { field },
      );
    }
    for (const key of Object.keys(item)) {
      if (!SOURCE_KEYS.has(key)) {
        throw new MemorySchemaError(
          `Unknown key "${key}" in ${field} for ${slug}.`,
          { field },
        );
      }
    }

    const action = requireEnum(item.action, SOURCE_ACTIONS, `${field}.action`, slug);
    const sessionId = optionalSourceString(item.sessionId, `${field}.sessionId`, slug);
    const entryId = optionalSourceString(item.entryId, `${field}.entryId`, slug);
    const sweepRunId = optionalSourceString(item.sweepRunId, `${field}.sweepRunId`, slug);
    const other = optionalSourceString(item.other, `${field}.other`, slug);

    // The entry narrows a session to the run that made the change, and is
    // written whenever it can be resolved. A session on its own is still a
    // place a reader can open, so it is allowed; an entry with no session names
    // nothing at all.
    if (entryId !== undefined && sessionId === undefined) {
      throw new MemorySchemaError(
        `${field} in ${slug} must carry sessionId with entryId.`,
        { field },
      );
    }
    if (sweepRunId !== undefined && sessionId !== undefined) {
      throw new MemorySchemaError(
        `${field} in ${slug} must not carry a sweepRunId beside a sessionId.`,
        { field },
      );
    }
    if (
      sessionId === undefined &&
      sweepRunId === undefined &&
      other === undefined
    ) {
      throw new MemorySchemaError(
        `${field} in ${slug} must identify a session, a sweep run, or an origin note.`,
        { field },
      );
    }

    return {
      action,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(entryId === undefined ? {} : { entryId }),
      ...(sweepRunId === undefined ? {} : { sweepRunId }),
      ...(other === undefined ? {} : { other }),
    };
  });
}

/** Requires an optional non-empty trimmed string. */
function optionalSourceString(
  value: unknown,
  field: string,
  slug: string,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw fieldTypeError(field, "a string", slug);
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    throw new MemorySchemaError(`${field} in ${slug} must not be empty.`, {
      field,
    });
  }
  return trimmed;
}

function parseSlugList(
  value: unknown,
  field: string,
  slug: string,
): string[] {
  const items = parseStringList(value, field, slug).map((item) =>
    validateSlugForSchema(item, field, slug),
  );
  rejectDuplicates(items, field, slug);
  return items;
}

/** Rejects duplicate values in a normalized list. */
function rejectDuplicates(
  values: string[],
  field: string,
  slug: string,
): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) {
      throw new MemorySchemaError(
        `Duplicate value "${value}" in ${field} for ${slug}.`,
        { field },
      );
    }
    seen.add(value);
  }
}

/**
 * Validates a slug reference using the shared path-safety rules.
 *
 * The message names the offending value and the node it was found in: without
 * them a failure reports that *a* link was wrong, which costs a search through
 * the store to find out which one.
 */
function validateSlugForSchema(
  value: string,
  field: string,
  contextSlug?: string,
): string {
  try {
    return validateSlug(value);
  } catch (error) {
    if (error instanceof MemoryPathError) {
      const where =
        contextSlug === undefined ? "" : ` for ${contextSlug}`;
      throw new MemorySchemaError(
        `Invalid slug "${value}" in ${field}${where}: ${error.message}`,
        { field, cause: error },
      );
    }
    throw error;
  }
}

/** Requires a non-empty trimmed string. */
function requireNonEmptyString(
  value: unknown,
  field: string,
  slug: string,
): string {
  const text = requireString(value, field, slug).trim();
  if (text === "") {
    throw new MemorySchemaError(`${field} in ${slug} must not be empty.`, {
      field,
    });
  }
  return text;
}

/** Requires a string value without trimming it. */
function requireString(value: unknown, field: string, slug: string): string {
  if (typeof value !== "string") {
    throw fieldTypeError(field, "a string", slug);
  }
  return value;
}

/** Requires a value from one of the approved constant lists. */
function requireEnum<T extends string>(
  value: unknown,
  choices: readonly T[],
  field: string,
  slug: string,
): T {
  if (typeof value !== "string") {
    throw new MemorySchemaError(
      `${field} in ${slug} must be one of: ${choices.join(", ")}.`,
      { field },
    );
  }

  const selected = choices.find((choice) => choice === value);
  if (selected === undefined) {
    throw new MemorySchemaError(
      `${field} in ${slug} must be one of: ${choices.join(", ")}.`,
      { field },
    );
  }

  return selected;
}

/** Requires a valid ISO-8601 timestamp with an explicit timezone. */
function requireTimestamp(
  value: unknown,
  field: string,
  slug: string,
): string {
  if (typeof value !== "string") {
    throw fieldTypeError(field, "an ISO-8601 timestamp string", slug);
  }

  const match = TIMESTAMP_PATTERN.exec(value);
  if (!match || !isValidCalendarTimestamp(match)) {
    throw new MemorySchemaError(
      `${field} in ${slug} must be a valid ISO-8601 timestamp with a timezone.`,
      { field },
    );
  }

  return value;
}

/** Confirms calendar components before relying on Date.parse. */
function isValidCalendarTimestamp(match: RegExpExecArray): boolean {
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();

  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= daysInMonth &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59 &&
    Number.isFinite(Date.parse(match[0]))
  );
}

/** Requires a nonnegative integer. */
function requireNonNegativeInteger(
  value: unknown,
  field: string,
  slug: string,
): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0
  ) {
    throw fieldTypeError(field, "a nonnegative integer", slug);
  }
  return value;
}

/** Requires a finite decay weight between zero and one. */
function requireDecayWeight(value: unknown, slug: string): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > 1
  ) {
    throw new MemorySchemaError(
      `decay_weight in ${slug} must be a finite number from 0 to 1.`,
      { field: "decay_weight" },
    );
  }
  return value;
}

/** Creates a consistent type error for a schema field. */
function fieldTypeError(
  field: string,
  expected: string,
  slug: string,
): MemorySchemaError {
  return new MemorySchemaError(`${field} in ${slug} must be ${expected}.`, {
    field,
  });
}

/** Narrows unknown YAML values to string-keyed records. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
