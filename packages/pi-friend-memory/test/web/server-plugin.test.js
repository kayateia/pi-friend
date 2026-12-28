/**
 * pi-friend
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import plugin from "../../web/server-plugin.js";
import {
  LIST_OPERATION,
  LIVE_HOST_OPERATION,
  NODE_OPERATION,
  SEARCH_OPERATION,
  STATUS_OPERATION,
} from "../../web/browser/operations.js";
import { LIVE_REQUEST_TYPE, LIVE_RESPONSE_TYPE } from "../../web/browser/operations.js";

const NODE = `---
title: Alpha
type: fact
speaker:
  - name: Aria
    confident: true
agents:
  - Airi
created: 2026-12-01T00:00:00.000Z
last_used: 2026-12-01T00:00:00.000Z
use_count: 2
decay_weight: 1
status: active
emotional_flavour: warm
tags:
  - alpha
links: []
---

Alpha body.
`;

async function withPlugin(run) {
  const directory = await mkdtemp(path.join(tmpdir(), "pi-friend-server-test-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  try {
    const agentDir = path.join(directory, "agent");
    const memoryRoot = path.join(directory, "memory");
    await mkdir(path.join(agentDir, "pi-friend"), { recursive: true });
    await mkdir(path.join(memoryRoot, "nodes"), { recursive: true });
    await mkdir(path.join(memoryRoot, "staging"), { recursive: true });
    await writeFile(path.join(memoryRoot, "nodes", "alpha.md"), NODE);
    await writeFile(
      path.join(agentDir, "pi-friend", "pi-friend-memory.yml"),
      `memory:\n  root: ${JSON.stringify(memoryRoot)}\n`,
    );
    process.env.PI_CODING_AGENT_DIR = agentDir;

    const lifetime = new AbortController();
    const logger = { debug() {}, info() {}, warn() {}, error() {} };
    const activation = plugin.activate({
      apiVersion: 5,
      pluginId: "pi-friend-memory",
      dataDirectory: path.join(directory, "plugin-data"),
      logger,
      settings: {},
      lifetimeSignal: lifetime.signal,
    });
    const peer = activation.peer;
    await run({ peer, memoryRoot, lifetime });
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(directory, { recursive: true, force: true });
  }
}

function request(peer, operation, input = null) {
  return peer.request({
    scope: { kind: "machine" },
    operation,
    input,
    signal: new AbortController().signal,
  });
}

test("status, list, and node read from disk with no live extension", async () => {
  await withPlugin(async ({ peer, memoryRoot }) => {
    const status = await request(peer, STATUS_OPERATION);
    assert.equal(status.root, memoryRoot);
    assert.equal(status.live, false);
    assert.equal(status.error, undefined);

    const list = await request(peer, LIST_OPERATION);
    assert.equal(list.live, false);
    assert.equal(list.nodes.length, 1);
    assert.equal(list.nodes[0].slug, "alpha");
    assert.equal(list.nodes[0].title, "Alpha");

    const node = await request(peer, NODE_OPERATION, { slug: "alpha" });
    assert.equal(node.node.slug, "alpha");
    assert.equal(node.node.frontMatter.title, "Alpha");
    assert.equal(node.node.body, "\nAlpha body.\n");

    await assert.rejects(() => request(peer, NODE_OPERATION, { slug: "../escape" }), /valid memory slug/);
    await assert.rejects(() => request(peer, NODE_OPERATION, { slug: "missing" }), /not found/);
    await assert.rejects(() => request(peer, "bogus"), /Unsupported memory browser operation/);
  });
});

test("search validates its input and fails clearly with no live extension", async () => {
  await withPlugin(async ({ peer }) => {
    await assert.rejects(
      () => request(peer, SEARCH_OPERATION, { query: "alpha" }),
      /No live pi-friend-memory session is available/,
    );
    await assert.rejects(() => request(peer, SEARCH_OPERATION, { query: "   " }), /must be a non-empty string/);
    await assert.rejects(
      () => request(peer, SEARCH_OPERATION, { query: "alpha", mode: "fuzzy" }),
      /search\.mode/,
    );
    await assert.rejects(
      () => request(peer, SEARCH_OPERATION, { query: "alpha", corpus: "everything" }),
      /search\.corpus/,
    );
    await assert.rejects(
      () => request(peer, SEARCH_OPERATION, { query: "alpha", type: "dream", corpus: "documents" }),
      /cannot be combined/,
    );
    await assert.rejects(
      () => request(peer, SEARCH_OPERATION, { query: "alpha", limit: 0 }),
      /search\.limit/,
    );
  });
});

test("a live host channel relays search requests and reports its own errors", async () => {
  await withPlugin(async ({ peer, lifetime }) => {
    const framesToHost = [];
    let reply = (frame) => ({
      type: LIVE_RESPONSE_TYPE,
      id: frame.id,
      ok: true,
      result: { mode: "hybrid", degraded: false, results: [{ slug: "alpha", title: "Alpha" }] },
    });
    let hostChannel;
    const channelController = new AbortController();
    const channelContext = {
      scope: { kind: "machine" },
      operation: LIVE_HOST_OPERATION,
      input: { sessionId: "session-1" },
      signal: channelController.signal,
      send(frame) {
        framesToHost.push(frame);
        queueMicrotask(() => hostChannel.receive(reply(frame)));
      },
    };
    hostChannel = await peer.openChannel(channelContext);

    const status = await request(peer, STATUS_OPERATION);
    assert.equal(status.live, true);

    const result = await request(peer, SEARCH_OPERATION, { query: "alpha", corpus: "memory" });
    assert.deepEqual(result, {
      mode: "hybrid",
      degraded: false,
      results: [{ slug: "alpha", title: "Alpha" }],
    });
    assert.equal(framesToHost.length, 1);
    assert.equal(framesToHost[0].type, LIVE_REQUEST_TYPE);
    assert.equal(framesToHost[0].operation, "search");
    assert.deepEqual(framesToHost[0].input, { query: "alpha", corpus: "memory", limit: 50 });

    // Extension-reported failures surface as the request's error.
    reply = (frame) => ({
      type: LIVE_RESPONSE_TYPE,
      id: frame.id,
      ok: false,
      error: "Semantic search is unavailable because no embedding provider is configured.",
    });
    await assert.rejects(
      () => request(peer, SEARCH_OPERATION, { query: "alpha", mode: "semantic" }),
      /no embedding provider/,
    );

    // A malformed result from the extension is rejected rather than passed on.
    reply = (frame) => ({ type: LIVE_RESPONSE_TYPE, id: frame.id, ok: true, result: { nope: true } });
    await assert.rejects(() => request(peer, SEARCH_OPERATION, { query: "alpha" }), /invalid search response/);

    // Closing the channel returns the plugin to its disk-only state.
    hostChannel.close();
    assert.equal((await request(peer, STATUS_OPERATION)).live, false);
    await assert.rejects(() => request(peer, SEARCH_OPERATION, { query: "alpha" }), /No live pi-friend-memory/);

    // Plugin disposal closes the bridge too.
    hostChannel = await peer.openChannel({
      ...channelContext,
      input: { sessionId: "session-2" },
      signal: new AbortController().signal,
    });
    assert.equal((await request(peer, STATUS_OPERATION)).live, true);
    lifetime.abort();
    assert.equal((await request(peer, STATUS_OPERATION)).live, false);
  });
});

test("channel open rejects wrong operations, missing session ids, and replaces a session's old channel", async () => {
  await withPlugin(async ({ peer }) => {
    const base = {
      scope: { kind: "machine" },
      operation: LIVE_HOST_OPERATION,
      input: { sessionId: "s1" },
      signal: new AbortController().signal,
      send() {},
    };
    await assert.rejects(
      () => peer.openChannel({ ...base, operation: "other" }),
      /Unsupported memory browser channel/,
    );
    await assert.rejects(
      () => peer.openChannel({ ...base, input: {} }),
      /requires a sessionId/,
    );

    const first = await peer.openChannel(base);
    const firstPending = request(peer, SEARCH_OPERATION, { query: "alpha" });
    const rejected = assert.rejects(firstPending, /Replaced by a newer memory session/);
    const second = await peer.openChannel({ ...base, send(frame) {} });
    await rejected;
    first.close();
    second.close();
    assert.equal((await request(peer, STATUS_OPERATION)).live, false);
  });
});
