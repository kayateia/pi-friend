/**
 * pi-friend
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MemorySearchMode } from "./search.ts";
import type { MemoryType } from "./schema.ts";
import type { MemoryNodeService } from "./service.ts";

/**
 * Optional live bridge between a hosted PI WEB session's memory extension and
 * the memory browser plugin's server half.
 *
 * Nothing here imports `@jmfederico/pi-web`. Pi's extension loader does not
 * resolve pi-web's package for extensions installed outside its module tree,
 * so the discovery handshake is carried inline — the same protocol
 * `createCompanionBackend` implements upstream — and its absence is a normal
 * outcome, not an error: plain Pi has no listener, discovery returns
 * `undefined`, and the extension behaves exactly as it always did.
 *
 * The browser panel talks to the server plugin's v5 peer for disk reads; for
 * live-only operations (canonical search through the memory service) the
 * server plugin relays a request over the channel opened here. The channel is
 * closed on `session_shutdown`.
 */

/** The stable PI WEB plugin id declared in `package.json` under `piWeb`. */
export const MEMORY_WEB_PLUGIN_ID = "pi-friend-memory";
/** Operation name the extension uses to open its live host channel. */
export const LIVE_HOST_OPERATION = "memory-host";
/** Frame type the server sends to ask the extension for work. */
export const LIVE_REQUEST_TYPE = "memory-request";
/** Frame type the extension sends back with the result or error. */
export const LIVE_RESPONSE_TYPE = "memory-response";

const MAX_SEARCH_LIMIT = 100;
const DEFAULT_SEARCH_LIMIT = 50;
const SEARCH_MODES = new Set(["keyword", "semantic", "hybrid"]);
const SEARCH_CORPORA = new Set(["all", "memory", "documents"]);
const MEMORY_TYPES = new Set([
  "dream",
  "fact",
  "preference",
  "event",
  "person-note",
  "experience",
]);

/** Minimal event-bus shape the discovery handshake needs. */
export interface CompanionEventBus {
  emit(channel: string, data: unknown): void;
}

/** Duplex channel as the extension sees it. */
export interface CompanionChannel {
  readonly closed?: PromiseLike<unknown>;
  send(data: unknown): void;
  close(reason?: string): void;
}

/** Peer capabilities returned for a scope. */
export interface CompanionPeer {
  openChannel?(
    operation: string,
    input: unknown,
    options: { signal?: AbortSignal; onData: (data: unknown) => void },
  ): Promise<CompanionChannel>;
}

/** Hosted backend facade returned by the discovery handshake. */
export interface CompanionBackend {
  readonly machineId: string;
  forScope(scope: { kind: "machine" }): CompanionPeer;
}

/** A connected bridge whose only job is closing the channel. */
export interface LiveBridgeHandle {
  close(): void;
}

/** Options for {@link connectLiveBridge}. */
export interface LiveBridgeOptions {
  events: CompanionEventBus | undefined;
  sessionId: string;
  service: () => MemoryNodeService | undefined;
  controller: AbortController;
  pluginId?: string;
  reportError?: (label: string, error: unknown) => void;
}

/**
 * Mirrors pi-web's `createCompanionBackend`.
 *
 * Emits the discovery event and reads whatever a listener accepts. Throws when
 * no listener answered or the listener rejected — outside PI WEB, or when the
 * paired plugin is not installed or healthy — so callers guard it and treat
 * every throw as "no live bridge".
 */
export function discoverCompanionBackend(
  events: CompanionEventBus,
  pluginId: string,
): CompanionBackend {
  let backend: CompanionBackend | undefined;
  let failure: Error | undefined;
  events.emit("pi-web:companion-backend:discover", {
    pluginId,
    accept: (discover: () => CompanionBackend) => {
      try {
        backend = discover();
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
      }
    },
  });
  if (failure !== undefined) throw failure;
  if (backend === undefined) {
    throw new Error("Companion backend discovery requires a hosted PI WEB event bus");
  }
  return backend;
}

/**
 * Opens the live host channel when a PI WEB plugin backend is listening and
 * returns a handle for closing it. Every failure path resolves to `undefined`.
 */
export async function connectLiveBridge(
  options: LiveBridgeOptions,
): Promise<LiveBridgeHandle | undefined> {
  const { events, sessionId, service, controller } = options;
  if (events === undefined || controller.signal.aborted) return undefined;

  let backend: CompanionBackend;
  try {
    backend = discoverCompanionBackend(
      events,
      options.pluginId ?? MEMORY_WEB_PLUGIN_ID,
    );
  } catch {
    return undefined;
  }

  let peer: CompanionPeer;
  try {
    peer = backend.forScope({ kind: "machine" });
  } catch {
    return undefined;
  }
  if (typeof peer?.openChannel !== "function") return undefined;

  // Replies formed while the channel promise is still settling are held here
  // and flushed once the channel exists.
  const queued: unknown[] = [];
  let channel: CompanionChannel | undefined;
  const send = (frame: unknown): void => {
    if (channel === undefined) {
      queued.push(frame);
      return;
    }
    try {
      channel.send(frame);
    } catch {
      // The channel closed; the server will report its own unavailability.
    }
  };

  try {
    channel = await peer.openChannel(
      LIVE_HOST_OPERATION,
      { sessionId },
      {
        signal: controller.signal,
        onData: (frame) => {
          void answerLiveFrame(frame, service, send);
        },
      },
    );
  } catch (error) {
    if (!controller.signal.aborted) {
      options.reportError?.("live memory bridge", error);
    }
    return undefined;
  }

  for (const frame of queued) {
    try {
      channel.send(frame);
    } catch {
      break;
    }
  }
  if (controller.signal.aborted) {
    try {
      channel.close("Memory session ended");
    } catch {
      // Already closed.
    }
    return undefined;
  }
  return {
    close() {
      try {
        channel?.close("Memory session ended");
      } catch {
        // Already closed.
      }
    },
  };
}

/**
 * Answers one frame received over the live channel. Malformed frames and
 * unknown operations are rejected as a reply rather than thrown at the channel,
 * so one bad request cannot take the bridge down.
 */
export async function answerLiveFrame(
  frame: unknown,
  service: () => MemoryNodeService | undefined,
  send: (reply: unknown) => void,
): Promise<void> {
  if (
    !isRecord(frame) ||
    frame.type !== LIVE_REQUEST_TYPE ||
    typeof frame.id !== "string"
  ) {
    return;
  }
  const id = frame.id;
  try {
    const result = await handleLiveRequest(frame.operation, frame.input, service);
    send({
      type: LIVE_RESPONSE_TYPE,
      id,
      ok: true,
      result: jsonSafe(result),
    });
  } catch (error) {
    send({
      type: LIVE_RESPONSE_TYPE,
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Runs one live-only operation against the session's memory service.
 *
 * Only `search` is live-only: disk listing and reading belong to the server
 * plugin's file reader. Search mirrors the `memory_search` tool's option
 * validation and default-mode degradation, except it does not call
 * `recordUse` — typing into a browser panel is exploration, and bumping
 * `last_used` on every debounced keystroke would rewrite nodes the person did
 * not actually use.
 */
export async function handleLiveRequest(
  operation: unknown,
  input: unknown,
  service: () => MemoryNodeService | undefined,
): Promise<unknown> {
  if (operation !== "search") {
    throw new Error(`Unsupported live memory operation: ${String(operation)}`);
  }
  const svc = service();
  if (svc === undefined) {
    throw new Error("Memory service is not available in this session.");
  }

  const value = isRecord(input) ? input : {};
  if (typeof value.query !== "string" || value.query.trim() === "") {
    throw new Error("Search query must not be empty.");
  }

  const requestedMode = value.mode;
  if (
    requestedMode !== undefined &&
    (typeof requestedMode !== "string" || !SEARCH_MODES.has(requestedMode))
  ) {
    throw new Error("Search mode must be keyword, semantic, or hybrid.");
  }
  const corpus = value.corpus;
  if (
    corpus !== undefined &&
    (typeof corpus !== "string" || !SEARCH_CORPORA.has(corpus))
  ) {
    throw new Error("Search corpus must be all, memory, or documents.");
  }
  const type = value.type;
  if (
    type !== undefined &&
    (typeof type !== "string" || !MEMORY_TYPES.has(type))
  ) {
    throw new Error("Search type must be a memory node type.");
  }
  if (type !== undefined && corpus === "documents") {
    throw new Error(
      'type filters memory nodes, so it cannot be combined with corpus "documents".',
    );
  }
  let limit = DEFAULT_SEARCH_LIMIT;
  if (value.limit !== undefined) {
    if (
      typeof value.limit !== "number" ||
      !Number.isInteger(value.limit) ||
      value.limit < 1 ||
      value.limit > MAX_SEARCH_LIMIT
    ) {
      throw new Error(`Search limit must be an integer from 1 to ${MAX_SEARCH_LIMIT}.`);
    }
    limit = value.limit;
  }

  const configuredMode = svc.store.config.search.defaultMode;
  // A call that named a mode gets exactly what it asked for, including the
  // failure. A call that inherited the configured default degrades to keyword
  // when embeddings are unavailable, as the tool does.
  const degradeDefault =
    requestedMode === undefined &&
    configuredMode !== "keyword" &&
    !svc.canSearchSemantically;
  const mode = (degradeDefault ? "keyword" : requestedMode) as
    | MemorySearchMode
    | undefined;

  const results = await svc.search(
    {
      query: value.query,
      mode,
      corpus: corpus as "all" | "memory" | "documents" | undefined,
      type: type as MemoryType | undefined,
      limit,
    },
    { source: "tool" },
  );
  return {
    mode: mode ?? configuredMode,
    degraded: degradeDefault,
    results,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The channel transport carries JSON values, so undefined fields must go. */
function jsonSafe(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown;
}
