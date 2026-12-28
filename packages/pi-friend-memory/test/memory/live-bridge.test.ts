/**
 * pi-friend
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type { MemoryNodeService } from "../../src/memory/service.ts";
import {
  LIVE_HOST_OPERATION,
  LIVE_REQUEST_TYPE,
  LIVE_RESPONSE_TYPE,
  MEMORY_WEB_PLUGIN_ID,
  answerLiveFrame,
  connectLiveBridge,
  discoverCompanionBackend,
  handleLiveRequest,
  type CompanionBackend,
  type CompanionChannel,
  type CompanionEventBus,
} from "../../src/memory/live-bridge.ts";

interface SearchCall {
  options: unknown;
  audit: unknown;
}

function stubService(options: {
  configuredMode?: "keyword" | "semantic" | "hybrid";
  canSearchSemantically?: boolean;
  results?: unknown[];
} = {}): { service: MemoryNodeService; calls: SearchCall[]; recordUses: string[][] } {
  const calls: SearchCall[] = [];
  const recordUses: string[][] = [];
  const stub = {
    store: { config: { search: { defaultMode: options.configuredMode ?? "hybrid" } } },
    get canSearchSemantically() {
      return options.canSearchSemantically ?? true;
    },
    async search(searchOptions: unknown, audit: unknown) {
      calls.push({ options: searchOptions, audit });
      return options.results ?? [];
    },
    async recordUse(slugs: readonly string[]) {
      recordUses.push([...slugs]);
    },
  };
  return { service: stub as unknown as MemoryNodeService, calls, recordUses };
}

function fakeEvents(backend: CompanionBackend): CompanionEventBus {
  return {
    emit(channel: string, data: unknown) {
      if (channel !== "pi-web:companion-backend:discover") return;
      const record = data as {
        pluginId: string;
        accept: (discover: () => CompanionBackend) => void;
      };
      if (record.pluginId !== "pi-friend-memory") return;
      record.accept(() => backend);
    },
  };
}

test("discoverCompanionBackend accepts a listening PI WEB backend", () => {
  const backend = {
    machineId: "local",
    forScope: () => ({}),
  } satisfies CompanionBackend;
  assert.equal(discoverCompanionBackend(fakeEvents(backend), "pi-friend-memory"), backend);
});

test("discoverCompanionBackend throws with no listener and with a rejecting listener", () => {
  const silent: CompanionEventBus = { emit() {} };
  assert.throws(() => discoverCompanionBackend(silent, "pi-friend-memory"), /discovery requires/);

  const rejecting: CompanionEventBus = {
    emit(_channel, data) {
      const record = data as { accept: (discover: () => CompanionBackend) => void };
      record.accept(() => {
        throw new Error("No active v5 companion backend");
      });
    },
  };
  assert.throws(
    () => discoverCompanionBackend(rejecting, "pi-friend-memory"),
    /No active v5 companion backend/,
  );
});

test("handleLiveRequest validates search options and passes them to the service", async () => {
  const { service, calls, recordUses } = stubService({ results: [{ slug: "a" }] });
  const result = await handleLiveRequest(
    "search",
    { query: "harbour", corpus: "memory", type: "fact", limit: 25, mode: "keyword" },
    () => service,
  );
  assert.deepEqual(result, {
    mode: "keyword",
    degraded: false,
    results: [{ slug: "a" }],
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.options, {
    query: "harbour",
    mode: "keyword",
    corpus: "memory",
    type: "fact",
    limit: 25,
  });
  assert.deepEqual(calls[0]?.audit, { source: "tool" });
  assert.deepEqual(recordUses, [], "browser searches must not bump memory use counters");

  await assert.rejects(() => handleLiveRequest("search", { query: "  " }, () => service), /must not be empty/);
  await assert.rejects(
    () => handleLiveRequest("search", { query: "x", mode: "magic" }, () => service),
    /Search mode/,
  );
  await assert.rejects(
    () => handleLiveRequest("search", { query: "x", corpus: "nope" }, () => service),
    /corpus/,
  );
  await assert.rejects(
    () => handleLiveRequest("search", { query: "x", type: "bogus" }, () => service),
    /memory node type/,
  );
  await assert.rejects(
    () => handleLiveRequest("search", { query: "x", type: "fact", corpus: "documents" }, () => service),
    /cannot be combined/,
  );
  await assert.rejects(
    () => handleLiveRequest("search", { query: "x", limit: 101 }, () => service),
    /limit/,
  );
  await assert.rejects(() => handleLiveRequest("edit", {}, () => service), /Unsupported live memory operation/);
  await assert.rejects(() => handleLiveRequest("search", { query: "x" }, () => undefined), /not available/);
});

test("handleLiveRequest degrades an inherited default mode to keyword without embeddings", async () => {
  const { service, calls } = stubService({
    configuredMode: "hybrid",
    canSearchSemantically: false,
  });
  const result = (await handleLiveRequest("search", { query: "x" }, () => service)) as {
    mode: string;
    degraded: boolean;
  };
  assert.equal(result.mode, "keyword");
  assert.equal(result.degraded, true);
  assert.deepEqual(calls[0]?.options, {
    query: "x",
    mode: "keyword",
    corpus: undefined,
    type: undefined,
    limit: 50,
  });

  // A named mode is passed through unchanged, so the service itself can fail
  // explicitly instead of silently degrading.
  const named = (await handleLiveRequest(
    "search",
    { query: "x", mode: "semantic" },
    () => service,
  )) as { mode: string; degraded: boolean };
  assert.equal(named.mode, "semantic");
  assert.equal(named.degraded, false);
  assert.equal((calls[1]?.options as { mode?: string }).mode, "semantic");
});

test("answerLiveFrame replies with a result or an error and ignores malformed frames", async () => {
  const { service } = stubService({ results: [{ slug: "a" }] });
  const replies: unknown[] = [];
  const send = (reply: unknown) => replies.push(reply);

  await answerLiveFrame(
    { type: LIVE_REQUEST_TYPE, id: "1", operation: "search", input: { query: "x" } },
    () => service,
    send,
  );
  await answerLiveFrame(
    { type: LIVE_REQUEST_TYPE, id: "2", operation: "search", input: { query: "" } },
    () => service,
    send,
  );
  await answerLiveFrame({ type: "something-else", id: "3" }, () => service, send);
  await answerLiveFrame("not an object", () => service, send);

  assert.equal(replies.length, 2);
  assert.deepEqual(replies[0], {
    type: LIVE_RESPONSE_TYPE,
    id: "1",
    ok: true,
    result: { mode: "hybrid", degraded: false, results: [{ slug: "a" }] },
  });
  assert.deepEqual(replies[1], {
    type: LIVE_RESPONSE_TYPE,
    id: "2",
    ok: false,
    error: "Search query must not be empty.",
  });
});

test("connectLiveBridge opens the host channel, answers requests, and closes on shutdown", async () => {
  const { service } = stubService({ results: [{ slug: "smoke" }] });
  const sent: unknown[] = [];
  const opened: Array<{ operation: string; input: unknown; signal: AbortSignal | undefined }> = [];
  let closedReason: string | undefined;
  let onData: ((data: unknown) => void) | undefined;
  const backend: CompanionBackend = {
    machineId: "local",
    forScope: () => ({
      async openChannel(operation, input, options) {
        opened.push({ operation, input, signal: options.signal });
        onData = options.onData;
        const openedChannel: CompanionChannel = {
          send(data) {
            sent.push(data);
          },
          close(reason) {
            closedReason = reason;
          },
        };
        return openedChannel;
      },
    }),
  };

  const controller = new AbortController();
  const handle = await connectLiveBridge({
    events: fakeEvents(backend),
    sessionId: "session-1",
    service: () => service,
    controller,
  });
  assert.ok(handle !== undefined);
  assert.equal(opened.length, 1);
  assert.equal(opened[0]?.operation, LIVE_HOST_OPERATION);
  assert.deepEqual(opened[0]?.input, { sessionId: "session-1" });

  onData?.({ type: LIVE_REQUEST_TYPE, id: "r1", operation: "search", input: { query: "smoke" } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, [
    {
      type: LIVE_RESPONSE_TYPE,
      id: "r1",
      ok: true,
      result: { mode: "hybrid", degraded: false, results: [{ slug: "smoke" }] },
    },
  ]);

  handle?.close();
  assert.equal(closedReason, "Memory session ended");
});

test("connectLiveBridge is silent without an event bus, listener, or openChannel", async () => {
  const controller = new AbortController();
  const { service } = stubService();
  assert.equal(
    await connectLiveBridge({ events: undefined, sessionId: "s", service: () => service, controller }),
    undefined,
  );
  assert.equal(
    await connectLiveBridge({
      events: { emit() {} },
      sessionId: "s",
      service: () => service,
      controller,
    }),
    undefined,
  );
  const requestOnly: CompanionBackend = { machineId: "local", forScope: () => ({}) };
  assert.equal(
    await connectLiveBridge({
      events: fakeEvents(requestOnly),
      sessionId: "s",
      service: () => service,
      controller,
    }),
    undefined,
  );
});

test("the extension constants match the web plugin manifest and browser operations", async () => {
  const packageJson = JSON.parse(
    await readFile(new URL("../../package.json", import.meta.url), "utf8"),
  ) as { piWeb?: { plugins?: Array<{ id?: string }> } };
  assert.equal(packageJson.piWeb?.plugins?.[0]?.id, MEMORY_WEB_PLUGIN_ID);

  const operationsUrl = new URL("../../web/browser/operations.js", import.meta.url).href;
  const operations = (await import(operationsUrl)) as {
    PLUGIN_ID: string;
    LIVE_HOST_OPERATION: string;
    LIVE_REQUEST_TYPE: string;
    LIVE_RESPONSE_TYPE: string;
  };
  assert.equal(operations.PLUGIN_ID, MEMORY_WEB_PLUGIN_ID);
  assert.equal(operations.LIVE_HOST_OPERATION, LIVE_HOST_OPERATION);
  assert.equal(operations.LIVE_REQUEST_TYPE, LIVE_REQUEST_TYPE);
  assert.equal(operations.LIVE_RESPONSE_TYPE, LIVE_RESPONSE_TYPE);
});
