/**
 * pi-friend
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  LIST_OPERATION,
  LIVE_HOST_OPERATION,
  NODE_OPERATION,
  SEARCH_OPERATION,
  STATUS_OPERATION,
} from "./browser/operations.js";
import { LiveBridge } from "./live-bridge.js";
import { listMemoryNodes, readMemoryNode, resolveMemoryRoot } from "./memory-files.js";

const SEARCH_MODES = new Set(["keyword", "semantic", "hybrid"]);
const SEARCH_CORPORA = new Set(["all", "memory", "documents"]);
const MEMORY_TYPES = new Set(["dream", "fact", "preference", "event", "person-note", "experience"]);
const MAX_SEARCH_LIMIT = 100;
const DEFAULT_SEARCH_LIMIT = 50;
const MAX_SESSION_ID_LENGTH = 512;

/**
 * PI WEB server half of the memory browser.
 *
 * Disk operations (status, list, node) read the memory store directly, so they
 * work with no hosted memory session. Search is relayed to the live
 * pi-friend-memory extension over a companion channel, because canonical,
 * semantic and hybrid search belong to the extension's own service; when no
 * session is hosted the panel gets a clear error instead of a fake empty list.
 */
const plugin = {
  apiVersion: 5,
  name: "Memory browser",
  activate(context) {
    const bridge = new LiveBridge({ logger: context.logger });
    context.lifetimeSignal.addEventListener("abort", () => bridge.closeAll("PI WEB plugin stopped"), { once: true });

    return {
      peer: {
        async request(request) {
          const input = request.input;
          switch (request.operation) {
            case STATUS_OPERATION: {
              try {
                const resolved = await resolveMemoryRoot();
                return prune({ root: resolved.root, configPath: resolved.configPath, live: bridge.size > 0 });
              } catch (error) {
                return prune({ root: null, live: bridge.size > 0, error: messageOf(error) });
              }
            }
            case LIST_OPERATION: {
              const resolved = await resolveMemoryRoot();
              const nodes = await listMemoryNodes(resolved.root);
              return prune({
                root: resolved.root,
                generatedAt: new Date().toISOString(),
                live: bridge.size > 0,
                nodes,
              });
            }
            case NODE_OPERATION: {
              const { slug, area } = parseNodeInput(input);
              const resolved = await resolveMemoryRoot();
              const node = await readMemoryNode(resolved.root, slug, area);
              return prune({ root: resolved.root, node });
            }
            case SEARCH_OPERATION: {
              const searchInput = parseSearchInput(input);
              const result = await bridge.request(SEARCH_OPERATION, searchInput, request.signal);
              return prune(validateSearchResult(result));
            }
            default:
              throw new Error(`Unsupported memory browser operation: ${request.operation}`);
          }
        },
        async openChannel(channelContext) {
          if (channelContext.operation !== LIVE_HOST_OPERATION) {
            throw new Error(`Unsupported memory browser channel operation: ${channelContext.operation}`);
          }
          const sessionId = parseSessionId(channelContext.input);
          let channel;
          channel = bridge.register(sessionId, {
            send: (data) => channelContext.send(data),
          });
          const onAbort = () => channel.close();
          channelContext.signal.addEventListener("abort", onAbort, { once: true });
          return {
            receive(data) {
              channel.receive(data);
            },
            close() {
              channelContext.signal.removeEventListener("abort", onAbort);
              channel.close();
            },
          };
        },
      },
    };
  },
};

export default plugin;

function parseNodeInput(input) {
  const value = isRecord(input) ? input : {};
  const slug = value.slug;
  if (typeof slug !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(slug) || slug.length > 120) {
    throw new TypeError("node.slug must be a valid memory slug");
  }
  const area = value.area === undefined ? "canonical" : value.area;
  if (area !== "canonical" && area !== "staging") {
    throw new TypeError("node.area must be \"canonical\" or \"staging\"");
  }
  return { slug, area };
}

function parseSearchInput(input) {
  if (!isRecord(input)) throw new TypeError("search input must be an object");
  if (typeof input.query !== "string" || input.query.trim() === "") {
    throw new TypeError("search.query must be a non-empty string");
  }
  const result = { query: input.query };
  if (input.mode !== undefined) {
    if (typeof input.mode !== "string" || !SEARCH_MODES.has(input.mode)) {
      throw new TypeError("search.mode must be keyword, semantic, or hybrid");
    }
    result.mode = input.mode;
  }
  if (input.corpus !== undefined) {
    if (typeof input.corpus !== "string" || !SEARCH_CORPORA.has(input.corpus)) {
      throw new TypeError("search.corpus must be all, memory, or documents");
    }
    result.corpus = input.corpus;
  }
  if (input.type !== undefined) {
    if (typeof input.type !== "string" || !MEMORY_TYPES.has(input.type)) {
      throw new TypeError("search.type must be a memory node type");
    }
    result.type = input.type;
  }
  if (input.limit !== undefined) {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > MAX_SEARCH_LIMIT) {
      throw new TypeError(`search.limit must be an integer from 1 to ${MAX_SEARCH_LIMIT}`);
    }
    result.limit = input.limit;
  } else {
    result.limit = DEFAULT_SEARCH_LIMIT;
  }
  if (result.type !== undefined && result.corpus === "documents") {
    throw new TypeError("search.type filters memory nodes and cannot be combined with corpus \"documents\"");
  }
  return result;
}

function parseSessionId(input) {
  if (!isRecord(input) || typeof input.sessionId !== "string" || input.sessionId.trim() === "") {
    throw new TypeError("memory bridge channel requires a sessionId");
  }
  if (input.sessionId.length > MAX_SESSION_ID_LENGTH) {
    throw new TypeError("memory bridge sessionId is too long");
  }
  return input.sessionId;
}

function validateSearchResult(result) {
  if (!isRecord(result) || !Array.isArray(result.results)) {
    throw new Error("Live memory session returned an invalid search response.");
  }
  return {
    mode: typeof result.mode === "string" ? result.mode : null,
    degraded: result.degraded === true,
    results: result.results,
  };
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Drops undefined fields before the transport's JSON check. */
function prune(value) {
  if (Array.isArray(value)) return value.map(prune);
  if (value === null || typeof value !== "object") return value;
  const result = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue;
    result[key] = prune(entry);
  }
  return result;
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}
