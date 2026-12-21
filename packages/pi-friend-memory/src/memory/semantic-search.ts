/**
 * pi-friend-memory
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

import type { EmbeddingProvider } from "./embedding.ts";
import type { IndexedMarkdownFile } from "./indexer.ts";
import {
  matchesSearchFilters,
  type MemorySearchOptions,
  type MemorySearchResult,
} from "./search.ts";
import {
  chunkText,
  DEFAULT_CHUNK_SIZE,
  resolveChunkOverlap,
} from "./chunker.ts";
import type { VectorIndex } from "./vector-index.ts";
import {
  synchronizeVectorIndex,
  vectorChunkIndex,
  vectorKey,
} from "./vector-sync.ts";

/** Optional controls shared by semantic synchronization and search. */
export interface VectorSearchOptions {
  signal?: AbortSignal;
  chunkSize?: number;
}

/**
 * Refreshes the vector index and performs one semantic query.
 *
 * Keyword search remains independent; this function is called only when the
 * caller explicitly requests semantic mode.
 */
export async function searchSemantically(
  files: readonly IndexedMarkdownFile[],
  options: MemorySearchOptions,
  provider: EmbeddingProvider,
  index: VectorIndex,
  vectorOptions: VectorSearchOptions = {},
): Promise<MemorySearchResult[]> {
  await synchronizeVectorIndex(files, provider, index, vectorOptions);
  const [queryEmbedding] = await provider.embed([options.query], {
    signal: vectorOptions.signal,
  });
  if (!queryEmbedding) {
    throw new Error("Embedding provider returned no query vector.");
  }

  return searchSemanticVectors(
    files,
    queryEmbedding,
    options,
    index,
    vectorOptions.chunkSize,
  );
}

/**
 * Extra chunks fetched beyond the requested file count.
 *
 * Measured on a live store with `chunk_size: 4000`: 10 of 643 memory files need
 * more than one chunk. Four is enough slack for those to collapse without
 * costing a query, and it is not a filter allowance — filters run inside the
 * query, so they never consume a slot.
 */
const SEMANTIC_CHUNK_SLACK = 4;

/** Searches an already-synchronized index with a prepared query embedding. */
export function searchSemanticVectors(
  files: readonly IndexedMarkdownFile[],
  queryEmbedding: Float32Array,
  options: MemorySearchOptions,
  index: VectorIndex,
  chunkSize: number = DEFAULT_CHUNK_SIZE,
): MemorySearchResult[] {
  const limit = clampLimit(options.limit);
  // The restrictions travel into the vector query, which is the only place they
  // can act before the `k` cutoff. The checks further down stay as a guard: they
  // are cheap, and they keep a result set from ever contradicting what was asked
  // for if the index and the file list disagree about a file.
  // `k` counts stored vectors, and stored vectors are chunks, not files: a file
  // split across two chunks can occupy two of them, and the dedupe below then
  // yields one fewer file than asked for. The slack covers that collapse; every
  // filter travels into the query, so nothing else needs over-fetching.
  const hits = index.search(
    queryEmbedding,
    Math.min(100, limit + SEMANTIC_CHUNK_SLACK),
    {
      ...(options.kinds === undefined ? {} : { kinds: options.kinds }),
      ...(options.type === undefined ? {} : { type: options.type }),
      ...(options.types === undefined ? {} : { types: options.types }),
      ...(options.status === undefined ? {} : { status: options.status }),
      ...(options.statuses === undefined ? {} : { statuses: options.statuses }),
      ...(options.since === undefined ? {} : { since: options.since }),
      ...(options.until === undefined ? {} : { until: options.until }),
    },
  );
  const fileByPath = new Map(files.map((file) => [file.relativePath, file]));
  const chunkCache = new Map<string, string[]>();
  const seenPaths = new Set<string>();
  const results: MemorySearchResult[] = [];

  for (const hit of hits) {
    const file = fileByPath.get(hit.sourcePath);
    if (!file || seenPaths.has(file.relativePath)) {
      continue;
    }
    seenPaths.add(file.relativePath);
    if (!matchesSearchFilters(file, options)) {
      continue;
    }

    const rank = results.length + 1;
    const semanticSnippet = makeSemanticSnippet(
      file,
      hit.key,
      chunkSize,
      chunkCache,
    );
    results.push({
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
      ...(file.modifiedAt === undefined
        ? {}
        : { modifiedAt: file.modifiedAt }),
      ...(file.provenance === undefined
        ? {}
        : { provenance: file.provenance }),
      snippet: semanticSnippet.text,
      ...(semanticSnippet.anchor === undefined
        ? {}
        : { semanticAnchor: semanticSnippet.anchor }),
      score: Math.max(0, 1 - hit.distance),
      semanticScore: Math.max(0, 1 - hit.distance),
      matchedFields: ["semantic"],
      semanticRank: rank,
      ...(file.schemaError === undefined
        ? {}
        : { schemaError: file.schemaError }),
    });
    if (results.length >= limit) {
      break;
    }
  }

  return results;
}

/** Produces a preview from the specific chunk that matched semantically. */
function makeSemanticSnippet(
  file: IndexedMarkdownFile,
  hitKey: string,
  chunkSize: number,
  chunkCache: Map<string, string[]>,
): { text: string; anchor?: number } {
  const baseKey = vectorKey(file);
  const chunkIndex = vectorChunkIndex(hitKey, baseKey);
  let matchedText = file.body;
  if (chunkIndex !== undefined) {
    let chunks = chunkCache.get(file.relativePath);
    if (!chunks) {
      chunks = chunkText(
        file.body,
        chunkSize,
        resolveChunkOverlap(chunkSize),
      ).map((chunk) => chunk.content);
      chunkCache.set(file.relativePath, chunks);
    }
    matchedText = chunks[chunkIndex] ?? file.body;
  }

  const source = (matchedText.trim() || file.title || file.relativePath)
    .replace(/\s+/gu, " ")
    .trim();
  const text = source.length <= 220 ? source : `${source.slice(0, 219).trimEnd()}…`;

  // Where the matched chunk begins in the whitespace-normalised body, so the
  // recall pass can centre its own excerpt there instead of at the head. A
  // whole-file match (no chunk index) has no position to report.
  let anchor: number | undefined;
  if (chunkIndex !== undefined) {
    const normalizedBody = (file.body.trim() || file.title || file.relativePath)
      .replace(/\s+/gu, " ")
      .trim();
    const index = normalizedBody.indexOf(source);
    if (index >= 0) {
      anchor = index;
    }
  }
  return { text, ...(anchor === undefined ? {} : { anchor }) };
}

/** Clamps a requested result limit into the supported range. */
function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return 5;
  }
  return Math.min(25, Math.max(1, Math.floor(limit)));
}
