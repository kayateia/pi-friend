/**
 * pi-friend-memory
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IndexedMarkdownFile } from "./indexer.ts";
import type { MemoryFileKind } from "./paths.ts";
import type { MemorySpeaker } from "./schema.ts";
import type {
  MemoryStatus,
  MemoryType,
} from "./schema.ts";

/** Supported search modes for the initial implementation. */
export type MemorySearchMode = "keyword" | "semantic" | "hybrid";

/**
 * Which part of the index a search should consider.
 *
 * `memory` is what recall injects — nodes and staging candidates. `documents` is
 * everything else that is searchable: imported Markdown and the store's own
 * ordinary documents. `all` is both, and remains the default so a plain search
 * behaves as it always has.
 */
export type MemorySearchCorpus = "all" | "memory" | "documents";

/** Maps a corpus to the file kinds it covers. */
export function kindsForCorpus(
  corpus: MemorySearchCorpus,
): readonly MemoryFileKind[] {
  switch (corpus) {
    case "memory":
      return ["node", "staging-candidate"];
    case "documents":
      return ["document"];
    case "all":
      return ["node", "staging-candidate", "document"];
  }
}

/**
 * Restrictions on which files a search or a listing may consider.
 *
 * They are metadata conditions, evaluated before any text is compared, so the
 * query only ever ranks what the caller asked to look at.
 */
export interface MemoryFilterOptions {
  type?: MemoryType;
  kind?: IndexedMarkdownFile["kind"];
  kinds?: readonly MemoryFileKind[];
  /** Convenience alternative to `kinds`; supplying both is an error. */
  corpus?: MemorySearchCorpus;
  status?: MemoryStatus;
  statuses?: readonly MemoryStatus[];
  /** Types to admit, for a caller that means "everything except …". */
  types?: readonly MemoryType[];
  /**
   * Restrict to these slugs. The caller has already decided the pool — the
   * recency section does — and this only stops the scorer considering the rest.
   *
   * A set, not a list: the predicate runs once per file and a linear scan of a
   * hundred-entry pool would make the filter cost more than the ranking.
   */
  slugs?: ReadonlySet<string>;
  /**
   * Inclusive lower bound on the file's modification date.
   *
   * A UTC ISO instant, resolved from whatever the caller supplied: a memory is
   * dated by `edited ?? created`, a document by its file modification time.
   */
  since?: string;
  /** Inclusive upper bound, in the same form. */
  until?: string;
}

/** Input for a keyword search over indexed Markdown files. */
export interface MemorySearchOptions extends MemoryFilterOptions {
  query: string;
  mode?: MemorySearchMode;
  limit?: number;
  /**
   * Include files that match no query term, at score zero.
   *
   * Ordinary search drops a non-match: it is what the query was asked to find,
   * and an unrelated row at zero reads as a result. The recency section is the
   * exception — it ranks a fixed pool of recent memories, and an unrelated
   * recent memory is the case that section exists for — so it opts in and
   * sorts the zero-scored entries afterwards.
   */
  includeUnmatched?: boolean;
  /**
   * Names that arrived in a speaker tag. They are not part of the query text —
   * a tag is not something that was said — but a memory attributed to one of
   * them is more relevant to the person speaking, so it scores once for each.
   */
  speakerNames?: readonly string[];
}

/** One ranked search result with a match-centered snippet. */
export interface MemorySearchResult {
  relativePath: string;
  kind: IndexedMarkdownFile["kind"];
  slug?: string;
  title?: string;
  type?: MemoryType;
  status?: MemoryStatus;
  decayWeight?: number;
  /** Attribution recorded on the node; absent for documents. */
  speaker?: readonly MemorySpeaker[];
  /** Keywords recorded on the node; empty for documents. */
  tags: string[];
  /** Outgoing links recorded on the node; empty for documents. */
  links: string[];
  modifiedAt?: string;
  provenance?: string;
  snippet: string;
  /**
   * Offset in the whitespace-normalised body where the keyword-side snippet
   * anchor begins — the highest-scoring sentence for the query's terms.
   * Absent when no query token matched in the body.
   */
  snippetAnchor?: number;
  /**
   * Offset in the whitespace-normalised body where the semantically matched
   * chunk begins. Absent for keyword-only results.
   */
  semanticAnchor?: number;
  score: number;
  matchedFields: SearchField[];
  /** Raw keyword score before hybrid fusion; absent for semantic-only results. */
  keywordScore?: number;
  /** How that score was earned, in points per field, largest first. */
  keywordContributions?: ReadonlyArray<{ field: SearchField; points: number }>;
  /** Semantic similarity (1 − distance); absent for keyword-only results. */
  semanticScore?: number;
  schemaError?: string;
  /** One-based keyword rank when the result also appeared in keyword search. */
  keywordRank?: number;
  /** One-based semantic rank when vector search returned the result. */
  semanticRank?: number;
}

/** Indexed fields that can contribute to a keyword result. */
export type SearchField =
  | "slug"
  | "path"
  | "title"
  | "tags"
  | "speaker"
  | "body"
  | "semantic";

const DEFAULT_LIMIT = 5;
/**
 * The most results a search or listing returns.
 *
 * Exported because callers that clamp a request owe the caller a line saying
 * so: an answer that is silently shorter than the question reads as complete.
 */
export const MAX_LIMIT = 25;

/** Searches one in-memory index using deterministic keyword ranking. */
export function searchIndexedFiles(
  files: readonly IndexedMarkdownFile[],
  options: MemorySearchOptions,
): MemorySearchResult[] {
  const query = normalize(options.query);
  if (query === "") {
    throw new Error("Search query must not be empty.");
  }

  const queryTokens = tokenize(query);
  const limit = clampLimit(options.limit);
  const taggedNames = new Set((options.speakerNames ?? []).map(normalize));
  const includeUnmatched = options.includeUnmatched === true;

  // Corpus statistics describe the files that passed the metadata filters:
  // they are the corpus this query is ranking within. Both the tokenized
  // fields (per file) and the statistics (per filtered view) are cached by
  // object identity, so an unchanged corpus pays for them once instead of on
  // every search — see `fileFieldsFor` and `corpusStatsFor` below.
  const prepared = files
    .filter((file) => matchesSearchFilters(file, options))
    .map((file) => ({ file, fields: fileFieldsFor(file) }));
  const stats = corpusStatsFor(
    files,
    prepared.map((entry) => entry.fields),
    options,
  );

  const results: MemorySearchResult[] = [];

  for (const { file, fields } of prepared) {
    const score = scoreFile(file, fields, query, queryTokens, stats, taggedNames);
    if (score.value === 0 && !includeUnmatched) {
      continue;
    }

    const snippet = makeSnippet(file, queryTokens, stats);
    results.push({
      ...baseResult(file, snippet.text),
      ...(snippet.anchor === undefined
        ? {}
        : { snippetAnchor: snippet.anchor }),
      score: score.value,
      matchedFields: score.fields,
      keywordScore: score.value,
      keywordContributions: score.contributions,
    });
  }

  return results
    .sort((left, right) => {
      if (left.score !== right.score) {
        return right.score - left.score;
      }
      return left.relativePath < right.relativePath
        ? -1
        : left.relativePath > right.relativePath
          ? 1
          : 0;
    })
    .slice(0, limit)
    .map((result, index) => ({
      ...result,
      keywordRank: index + 1,
    }));
}

/** Explains the retrieval signals behind one model-facing search result. */
/**
 * Returns whether an indexed file satisfies the metadata filters.
 *
 * One predicate, used by keyword search, by semantic search as a guard, and by
 * the listing path, so the three cannot disagree about what is eligible.
 */
export function matchesSearchFilters(
  file: IndexedMarkdownFile,
  options: MemoryFilterOptions,
): boolean {
  if (options.type !== undefined && file.type !== options.type) {
    return false;
  }
  if (options.kind !== undefined && file.kind !== options.kind) {
    return false;
  }
  if (options.kinds !== undefined && !options.kinds.includes(file.kind)) {
    return false;
  }
  if (options.types !== undefined) {
    if (file.type === undefined || !options.types.includes(file.type)) {
      return false;
    }
  }
  if (options.status !== undefined && file.status !== options.status) {
    return false;
  }
  if (
    options.statuses !== undefined &&
    (file.status === undefined || !options.statuses.includes(file.status))
  ) {
    return false;
  }
  if (options.slugs !== undefined) {
    if (file.slug === undefined || !options.slugs.has(file.slug)) {
      return false;
    }
  }
  return isWithinDateWindow(file, options.since, options.until);
}

/**
 * Returns whether a file's date falls inside an inclusive window.
 *
 * A file with no date cannot satisfy a bound: a filter is a requirement, and
 * answering "nothing is known about when this changed" with a result would
 * misrepresent what was asked. With no bound at all, it is only ever excluded
 * from ordering, not from the results.
 */
export function isWithinDateWindow(
  file: IndexedMarkdownFile,
  since: string | undefined,
  until: string | undefined,
): boolean {
  if (since === undefined && until === undefined) {
    return true;
  }
  const modified = file.modifiedAt;
  if (modified === undefined) {
    return false;
  }
  if (since !== undefined && modified < since) {
    return false;
  }
  if (until !== undefined && modified > until) {
    return false;
  }
  return true;
}

/** Builds the fields every result shares, independent of how it was found. */
function baseResult(
  file: IndexedMarkdownFile,
  snippet: string,
): Omit<MemorySearchResult, "score" | "matchedFields"> {
  return {
    relativePath: file.relativePath,
    kind: file.kind,
    ...(file.slug === undefined ? {} : { slug: file.slug }),
    ...(file.title === undefined ? {} : { title: file.title }),
    ...(file.type === undefined ? {} : { type: file.type }),
    ...(file.status === undefined ? {} : { status: file.status }),
    ...(file.decayWeight === undefined
      ? {}
      : { decayWeight: file.decayWeight }),
    ...(file.speaker === undefined ? {} : { speaker: file.speaker }),
    tags: [...file.tags],
    links: [...(file.links ?? [])],
    ...(file.modifiedAt === undefined ? {} : { modifiedAt: file.modifiedAt }),
    ...(file.provenance === undefined ? {} : { provenance: file.provenance }),
    snippet,
    ...(file.schemaError === undefined ? {} : { schemaError: file.schemaError }),
  };
}

export function formatRetrievalExplanation(
  result: MemorySearchResult,
): string {
  const details: string[] = [];
  if (result.semanticRank !== undefined) {
    details.push(`semantic rank #${result.semanticRank}`);
  }
  if (result.keywordRank !== undefined) {
    details.push(`keyword rank #${result.keywordRank}`);
  }

  const keywordFields = result.matchedFields.filter(
    (field) => field !== "semantic",
  );
  if (keywordFields.length > 0) {
    details.push(`matched fields: ${keywordFields.join(", ")}`);
  } else if (
    result.matchedFields.includes("semantic") &&
    result.semanticRank === undefined
  ) {
    details.push("semantic match");
  }

  details.push(`score ${result.score.toFixed(4)}`);

  return `Why recalled: ${details.join(" · ")}`;
}

/**
 * Text fields the keyword scorer ranks with BM25F.
 *
 * `semantic` is a search-field label for results that came from vector search;
 * it is never tokenized or scored here.
 */
type KeywordField = Exclude<SearchField, "semantic">;

/** Fixed order used for deterministic tie-breaking between equal fields. */
const KEYWORD_FIELDS: readonly KeywordField[] = [
  "slug",
  "path",
  "title",
  "tags",
  "speaker",
  "body",
];

/**
 * BM25F parameters.
 *
 * `k1` is term-frequency saturation: each further occurrence of a term adds
 * less to its score. Each field has its own weight and length-normalisation
 * strength `b` (0 ignores length, 1 penalises in proportion to it). The field
 * weights preserve the priority the scorer has always had — slug, title, tags,
 * speaker, body — while the statistics underneath (term rarity, term
 * frequency, field length) let a rare word in a body outrank a common word in
 * a tag, which fixed point awards could not express. Structural fields are
 * short by construction, so they are only softly length-normalised; prose is
 * normalised fully.
 */
const BM25_K1 = 1.2;

const BM25_FIELD_SETTINGS: Record<
  KeywordField,
  { weight: number; b: number }
> = {
  slug: { weight: 4.5, b: 0.3 },
  title: { weight: 3.5, b: 0.4 },
  tags: { weight: 2.5, b: 0.4 },
  speaker: { weight: 2.0, b: 0.3 },
  path: { weight: 1.25, b: 0.75 },
  body: { weight: 1.0, b: 0.75 },
};

/**
 * Anchors a whole-query exact slug or title match above any BM25F sum.
 *
 * A BM25F total is a sum of term IDFs — tens, not hundreds, on this store —
 * so these awards keep `memory_search "<exact slug>"` at the top no matter how
 * many terms the body happened to match, which is what that call is for.
 */
const EXACT_SLUG_BONUS = 1_000;
const EXACT_TITLE_BONUS = 900;

/**
 * Bonus for a memory attributed to a speaker tag in the query.
 *
 * A tag is not query text, so the name never becomes a search term; it scores
 * the attribution once for each distinct name it shares with the tag.
 */
const SPEAKER_TAG_BONUS = 2.0;

/** One field of one file, tokenized and counted. */
interface FieldTokens {
  /** Number of meaningful tokens in the field, after stop-word removal. */
  length: number;
  /** Term frequency per token. */
  counts: Map<string, number>;
}

/** All scored fields of one indexed file. */
type FileFieldTokens = Record<KeywordField, FieldTokens>;

/** Corpus-wide statistics over the files a search is ranking within. */
interface CorpusStats {
  documentCount: number;
  averageLengths: Record<KeywordField, number>;
  /** How many documents contain a term in any field. */
  documentFrequency: Map<string, number>;
}

/** Tokenizes one field's text, preserving its word counts for BM25F. */
function tokenizeField(text: string): FieldTokens {
  const tokens = tokenize(normalize(text));
  const counts = new Map<string, number>();
  for (const token of tokens) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  return { length: tokens.length, counts };
}

/**
 * Distinct, normalized speaker names recorded on a file.
 *
 * Each name counts once, however many attribution records carry it: three
 * `Aria` records are still one person in this conversation.
 */
function distinctSpeakerNames(file: IndexedMarkdownFile): string[] {
  return [
    ...new Set(
      (file.speaker ?? [])
        .map((speaker) => normalize(speaker.name))
        .filter((name) => name !== ""),
    ),
  ];
}

/** Builds every scored field of a file from its indexed content. */
function buildFileFields(file: IndexedMarkdownFile): FileFieldTokens {
  // A document's path is the only signal its location carries. A memory's path
  // is `nodes/<slug>.md`, so it repeats the slug and would pay twice for the
  // same word.
  const path = file.kind === "document" ? file.relativePath : "";
  return {
    slug: tokenizeField(file.slug ?? ""),
    path: tokenizeField(path),
    title: tokenizeField(file.title ?? ""),
    tags: tokenizeField(file.tags.join(" ")),
    speaker: tokenizeField(distinctSpeakerNames(file).join(" ")),
    body: tokenizeField(file.body),
  };
}

/**
 * Tokenized fields cached per file object.
 *
 * Building these walks every character of every body, so it is the expensive
 * part of a search. An `IndexedMarkdownFile` is treated as immutable once
 * built, so object identity is enough to know the fields are current: a
 * changed file arrives as a new object (the service rebuilds only files whose
 * stat fingerprint moved), and an old object is collected with its entry.
 */
const fileFieldsCache = new WeakMap<IndexedMarkdownFile, FileFieldTokens>();

/** Returns the cached tokenized fields for one indexed file. */
function fileFieldsFor(file: IndexedMarkdownFile): FileFieldTokens {
  let fields = fileFieldsCache.get(file);
  if (fields === undefined) {
    fields = buildFileFields(file);
    fileFieldsCache.set(file, fields);
  }
  return fields;
}

/**
 * Corpus statistics cached per file array and filter signature.
 *
 * Statistics describe the filtered subset a query ranks within, so identical
 * statistics require the same files in the same order and the same filters.
 * The service hands back the same array object while its corpus is unchanged,
 * which makes array identity the corpus generation; a caller passing a newly
 * built array pays for one fresh build. Callers treat the array as immutable
 * once it has been used for a search.
 */
const corpusStatsCache = new WeakMap<
  readonly IndexedMarkdownFile[],
  Map<string, CorpusStats>
>();

/** Serialises the filters that decide which files enter a query's corpus. */
function filterSignature(options: MemoryFilterOptions): string {
  return JSON.stringify([
    options.type ?? null,
    options.kind ?? null,
    options.kinds ?? null,
    options.types ?? null,
    options.status ?? null,
    options.statuses ?? null,
    options.slugs === undefined ? null : [...options.slugs].sort(),
    options.since ?? null,
    options.until ?? null,
  ]);
}

/** Returns cached statistics for one filtered view of a corpus. */
function corpusStatsFor(
  files: readonly IndexedMarkdownFile[],
  entries: readonly FileFieldTokens[],
  options: MemoryFilterOptions,
): CorpusStats {
  const key = filterSignature(options);
  let bySignature = corpusStatsCache.get(files);
  if (bySignature === undefined) {
    bySignature = new Map();
    corpusStatsCache.set(files, bySignature);
  }
  let stats = bySignature.get(key);
  if (stats === undefined) {
    stats = buildCorpusStats(entries);
    bySignature.set(key, stats);
  }
  return stats;
}

/** Computes length averages and document frequencies for one filtered corpus. */
function buildCorpusStats(entries: readonly FileFieldTokens[]): CorpusStats {
  const documentCount = entries.length;
  const totals: Record<KeywordField, number> = {
    slug: 0,
    path: 0,
    title: 0,
    tags: 0,
    speaker: 0,
    body: 0,
  };
  const documentFrequency = new Map<string, number>();
  for (const fields of entries) {
    const seen = new Set<string>();
    for (const field of KEYWORD_FIELDS) {
      totals[field] += fields[field].length;
      for (const token of fields[field].counts.keys()) {
        seen.add(token);
      }
    }
    for (const token of seen) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
  }
  const averageLengths = {} as Record<KeywordField, number>;
  for (const field of KEYWORD_FIELDS) {
    averageLengths[field] =
      documentCount === 0 ? 0 : totals[field] / documentCount;
  }
  return { documentCount, averageLengths, documentFrequency };
}

/**
 * Scores one indexed file with per-field BM25F; a file that matches nothing
 * comes back at zero with no fields, for the caller to include or drop.
 *
 * Each query term contributes independently, so a file containing one of four
 * query words ranks below one containing all four — it is no longer dropped.
 * The per-field points in `contributions` split each term's score in proportion
 * to the weighted term frequency each field supplied, so the breakdown sums to
 * the total including the exact-match and speaker-tag bonuses.
 */
function scoreFile(
  file: IndexedMarkdownFile,
  fields: FileFieldTokens,
  query: string,
  queryTokens: readonly string[],
  stats: CorpusStats,
  taggedNames: ReadonlySet<string>,
): {
  value: number;
  fields: SearchField[];
  contributions: Array<{ field: SearchField; points: number }>;
} {
  const points = new Map<KeywordField, number>();
  /** Adds points to one field's breakdown entry. */
  const award = (field: KeywordField, amount: number): void => {
    points.set(field, (points.get(field) ?? 0) + amount);
  };

  const slug = normalize(file.slug ?? "");
  if (slug !== "" && slug === query) {
    award("slug", EXACT_SLUG_BONUS);
  }
  const title = normalize(file.title ?? "");
  if (title !== "" && title === query) {
    award("title", EXACT_TITLE_BONUS);
  }

  for (const token of queryTokens) {
    const df = stats.documentFrequency.get(token) ?? 0;
    if (df === 0) {
      continue;
    }
    const fieldTerms: Array<[KeywordField, number]> = [];
    let combined = 0;
    for (const field of KEYWORD_FIELDS) {
      const count = fields[field].counts.get(token) ?? 0;
      if (count === 0) {
        continue;
      }
      const { weight, b } = BM25_FIELD_SETTINGS[field];
      const average = stats.averageLengths[field];
      const length = fields[field].length;
      // A field that has the term has length > 0, so its average is > 0 too.
      const normalisation = 1 - b + b * (average > 0 ? length / average : 1);
      const tf = (weight * count) / normalisation;
      fieldTerms.push([field, tf]);
      combined += tf;
    }
    if (combined === 0) {
      continue;
    }
    // Lucene's IDF form is never negative, so a term present in every document
    // still adds a little instead of cancelling other terms out.
    const idf = Math.log(
      1 + (stats.documentCount - df + 0.5) / (df + 0.5),
    );
    const termScore = (idf * combined) / (BM25_K1 + combined);
    for (const [field, tf] of fieldTerms) {
      award(field, termScore * (tf / combined));
    }
  }

  // A speaker tag in the query is not text the writer said; it scores the
  // attribution once for each distinct name it shares with the tag.
  for (const name of distinctSpeakerNames(file)) {
    if (taggedNames.has(name)) {
      award("speaker", SPEAKER_TAG_BONUS);
    }
  }

  const contributions: Array<{ field: KeywordField; points: number }> =
    [...points.entries()]
      .filter(([, amount]) => amount > 0)
      .map(([field, amount]) => ({ field, points: amount }))
      .sort((left, right) => {
        if (left.points !== right.points) {
          return right.points - left.points;
        }
        return (
          KEYWORD_FIELDS.indexOf(left.field) - KEYWORD_FIELDS.indexOf(right.field)
        );
      });

  if (contributions.length === 0) {
    // No query term matched and no exact slug or title applied. The caller
    // decides whether a zero-scored file belongs in its results.
    return { value: 0, fields: [], contributions: [] };
  }

  let value = 0;
  for (const contribution of contributions) {
    value += contribution.points;
  }
  return {
    value,
    fields: contributions.map((contribution) => contribution.field),
    contributions,
  };
}

/**
 * Produces a snippet centred on the best-scoring sentence for the query.
 *
 * Classic query-biased summarisation scores sentences by the summed weight of
 * the query terms they contain and shows the best one; rarity (IDF) is the
 * weight, because a rare word in a sentence says more about what the document
 * is claiming there than a common word does. The window is sized to the
 * fresh-tier injection excerpt (600 characters), 250 before the sentence and
 * 350 after, and shifts instead of shortening when the sentence is near an edge
 * of the body. When no query token appears in the body, the snippet is the
 * head of the body and no anchor is reported.
 *
 * Returns the anchor offset in the whitespace-normalised body alongside the
 * snippet, so the recall pass can centre its own (smaller) excerpt on it.
 */
function makeSnippet(
  file: IndexedMarkdownFile,
  tokens: readonly string[],
  stats: CorpusStats,
): { text: string; anchor?: number } {
  const source = (file.body.trim() || file.title || file.relativePath)
    .replace(/\s+/gu, " ")
    .trim();
  const anchor = sentenceAnchor(source, tokens, stats);
  const matchIndex = anchor ?? 0;

  const radiusBefore = 250;
  const radiusAfter = 350;
  const windowChars = radiusBefore + radiusAfter;
  const start = Math.min(
    Math.max(0, matchIndex - radiusBefore),
    Math.max(0, source.length - windowChars),
  );
  const end = Math.min(source.length, start + windowChars);
  const text = `${start > 0 ? "…" : ""}${source.slice(start, end).trim()}${
    end < source.length ? "…" : ""
  }`;
  return { text, ...(anchor === undefined ? {} : { anchor }) };
}

/** Splits whitespace-normalised text into sentences with their start offsets. */
function splitSentences(
  source: string,
): Array<{ text: string; start: number }> {
  const sentences: Array<{ text: string; start: number }> = [];
  let index = 0;
  const boundary = /[.!?]+(?=\s|$)/gu;
  while (index < source.length) {
    while (index < source.length && source[index] === " ") {
      index += 1;
    }
    if (index >= source.length) {
      break;
    }
    const start = index;
    boundary.lastIndex = start;
    const match = boundary.exec(source);
    const end = match === null ? source.length : match.index + match[0].length;
    const text = source.slice(start, end).trim();
    if (text !== "") {
      sentences.push({ text, start });
    }
    index = end;
  }
  return sentences;
}

/**
 * Finds the sentence whose query terms carry the most total IDF weight.
 *
 * Distinct query terms count once each; a small position nudge lets an earlier
 * sentence win a tie without letting position overrule evidence. Returns the
 * sentence's start offset in `source`, or undefined when no query token occurs
 * in any sentence.
 */
function sentenceAnchor(
  source: string,
  tokens: readonly string[],
  stats: CorpusStats,
): number | undefined {
  const unique = [...new Set(tokens)];
  const weights = new Map<string, number>();
  for (const token of unique) {
    const df = stats.documentFrequency.get(token) ?? 0;
    if (df === 0) {
      continue;
    }
    weights.set(
      token,
      Math.log(1 + (stats.documentCount - df + 0.5) / (df + 0.5)),
    );
  }
  if (weights.size === 0) {
    return undefined;
  }

  const sentences = splitSentences(source);
  let best: { start: number; score: number } | undefined;
  sentences.forEach((sentence, index) => {
    const present = new Set(tokenize(normalize(sentence.text)));
    let sum = 0;
    for (const [token, weight] of weights) {
      if (present.has(token)) {
        sum += weight;
      }
    }
    if (sum === 0) {
      return;
    }
    const positionNudge = 1 + 0.05 * (1 - index / sentences.length);
    const score = sum * positionNudge;
    if (best === undefined || score > best.score) {
      best = { start: sentence.start, score };
    }
  });
  return best?.start;
}

/** Normalizes fields consistently for search and matching. */
function normalize(value: string): string {
  return value.normalize("NFKC").toLowerCase().trim();
}

/** Splits a normalized query into searchable words. */
function tokenize(query: string): string[] {
  return query
    .split(/[^\p{L}\p{N}]+/u)
    .filter(
      (token) => token !== "" && !STOP_WORDS.has(token),
    );
}

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "do",
  "does",
  "for",
  "from",
  "how",
  "i",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "was",
  "were",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "with",
  "you",
  "your",
]);

/** Clamps a requested result limit into the supported range. */
function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return DEFAULT_LIMIT;
  }
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(limit)));
}
