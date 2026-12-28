/**
 * pi-friend
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

import { LIVE_REQUEST_TYPE, LIVE_RESPONSE_TYPE } from "./browser/operations.js";

/** How long one browser request may wait for the live extension to answer. */
export const LIVE_REQUEST_TIMEOUT_MS = 60_000;

/**
 * Registry of live pi-friend-memory extension channels.
 *
 * A hosted PI WEB session whose pi-friend-memory extension discovered this
 * plugin opens one duplex channel and keeps it for the session lifetime. The
 * browser panel's live-only requests (canonical search) are relayed over the
 * most recently connected channel; when none is open the request fails with a
 * message the panel can show instead of pretending an empty result is a fact.
 *
 * A channel carries request/response frames with an id so concurrent requests
 * can share one channel without ordering assumptions. Every failure mode —
 * timeout, cancellation, channel close, plugin disposal — rejects the pending
 * requests rather than leaving the panel waiting.
 */
export class LiveBridge {
  #logger;
  #channels = [];
  #nextChannelId = 1;
  #nextRequestId = 1;

  constructor(options = {}) {
    this.#logger = options.logger;
  }

  /** Number of open live channels. */
  get size() {
    return this.#channels.length;
  }

  /** Session ids currently bridged, newest first, for diagnostics. */
  get sessions() {
    return this.#channels.map((entry) => entry.sessionId).reverse();
  }

  /**
   * Registers one extension channel and returns the callbacks the server's
   * `openChannel` handler uses. A second channel for the same session replaces
   * the first: a reloaded extension must not leave a stale twin behind.
   */
  register(sessionId, transport) {
    for (const existing of [...this.#channels]) {
      if (existing.sessionId === sessionId) {
        this.#dispose(existing, "Replaced by a newer memory session");
      }
    }
    const entry = {
      id: this.#nextChannelId++,
      sessionId,
      transport,
      pending: new Map(),
      disposed: false,
    };
    this.#channels.push(entry);
    return {
      receive: (data) => this.#receive(entry, data),
      close: () => this.#dispose(entry, "Live memory channel closed"),
    };
  }

  /**
   * Relays one request to a live extension and resolves with its result.
   * `signal` bounds the wait for one browser request.
   */
  request(operation, input, signal) {
    const entry = this.#latestChannel();
    if (entry === undefined) {
      return Promise.reject(new Error(
        "No live pi-friend-memory session is available. Open a PI WEB conversation with the memory extension loaded, then try again.",
      ));
    }
    if (signal?.aborted === true) {
      return Promise.reject(new Error("Memory request cancelled."));
    }
    const id = String(this.#nextRequestId++);
    return new Promise((resolve, reject) => {
      let timer;
      let abortListener;
      const cleanup = () => {
        clearTimeout(timer);
        if (abortListener !== undefined) signal?.removeEventListener("abort", abortListener);
        entry.pending.delete(id);
      };
      const settle = (fn, value) => {
        cleanup();
        fn(value);
      };
      timer = setTimeout(() => {
        settle(reject, new Error(`Live memory request timed out after ${Math.round(LIVE_REQUEST_TIMEOUT_MS / 1000)}s.`));
      }, LIVE_REQUEST_TIMEOUT_MS);
      timer.unref?.();
      abortListener = () => settle(reject, new Error("Memory request cancelled."));
      signal?.addEventListener("abort", abortListener, { once: true });

      entry.pending.set(id, {
        resolve: (value) => settle(resolve, value),
        reject: (error) => settle(reject, error),
      });
      try {
        entry.transport.send({
          type: LIVE_REQUEST_TYPE,
          id,
          operation,
          input: input === undefined ? null : input,
        });
      } catch (error) {
        cleanup();
        reject(new Error(`Could not send memory request: ${errorMessage(error)}`));
      }
    });
  }

  /** Closes every channel and rejects anything still pending. */
  closeAll(reason = "PI WEB plugin stopped") {
    for (const entry of [...this.#channels]) {
      this.#dispose(entry, reason);
    }
  }

  #latestChannel() {
    for (let index = this.#channels.length - 1; index >= 0; index -= 1) {
      const entry = this.#channels[index];
      if (!entry.disposed) return entry;
    }
    return undefined;
  }

  #receive(entry, data) {
    if (entry.disposed) return;
    if (typeof data !== "object" || data === null) return;
    if (data.type !== LIVE_RESPONSE_TYPE) return;
    if (typeof data.id !== "string") return;
    const pending = entry.pending.get(data.id);
    if (pending === undefined) return;
    if (data.ok === true) {
      pending.resolve(data.result === undefined ? null : data.result);
    } else {
      const message = typeof data.error === "string" && data.error !== ""
        ? data.error
        : "Live memory request failed.";
      pending.reject(new Error(message));
    }
  }

  #dispose(entry, reason) {
    if (entry.disposed) return;
    entry.disposed = true;
    const index = this.#channels.indexOf(entry);
    if (index >= 0) this.#channels.splice(index, 1);
    for (const pending of [...entry.pending.values()]) {
      pending.reject(new Error(reason));
    }
    entry.pending.clear();
    this.#logger?.debug?.("Memory browser live channel closed", {
      sessionId: entry.sessionId,
      reason,
    });
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
