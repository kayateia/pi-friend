/**
 * pi-friend
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from "node:assert/strict";
import test from "node:test";
import { LiveBridge } from "../../web/live-bridge.js";
import { LIVE_REQUEST_TYPE, LIVE_RESPONSE_TYPE } from "../../web/browser/operations.js";

test("a request with no live channel fails with an actionable message", async () => {
  const bridge = new LiveBridge();
  await assert.rejects(
    () => bridge.request("search", { query: "x" }),
    /No live pi-friend-memory session is available/,
  );
});

test("requests are relayed with an id and resolve on a matching response", async () => {
  const bridge = new LiveBridge();
  const sent = [];
  const channel = bridge.register("session-1", {
    send(frame) {
      sent.push(frame);
    },
  });
  assert.equal(bridge.size, 1);
  assert.deepEqual(bridge.sessions, ["session-1"]);

  const pending = bridge.request("search", { query: "harbour", limit: 5 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, LIVE_REQUEST_TYPE);
  assert.match(sent[0].id, /^\d+$/u);
  assert.equal(sent[0].operation, "search");
  assert.deepEqual(sent[0].input, { query: "harbour", limit: 5 });

  channel.receive({ type: LIVE_RESPONSE_TYPE, id: sent[0].id, ok: true, result: { results: [] } });
  assert.deepEqual(await pending, { results: [] });
});

test("error responses reject with the extension's message; unrelated frames are ignored", async () => {
  const bridge = new LiveBridge();
  const sent = [];
  const channel = bridge.register("session-1", {
    send(frame) {
      sent.push(frame);
    },
  });
  const pending = bridge.request("search", { query: "x" });
  channel.receive({ type: "unknown", id: sent[0].id, ok: true, result: {} });
  channel.receive({ type: LIVE_RESPONSE_TYPE, id: "no-such-id", ok: true });
  channel.receive(null);
  channel.receive({ type: LIVE_RESPONSE_TYPE, id: sent[0].id, ok: false, error: "No embeddings configured." });
  await assert.rejects(() => pending, /No embeddings configured/);
});

test("replacing a session's channel closes the old one and rejects its pending requests", async () => {
  const bridge = new LiveBridge();
  const first = bridge.register("session-1", { send() {} });
  const pending = bridge.request("search", { query: "x" });
  bridge.register("session-1", { send() {} });
  await assert.rejects(() => pending, /Replaced by a newer memory session/);
  first.receive({ type: LIVE_RESPONSE_TYPE, id: "1", ok: true, result: {} });
  assert.equal(bridge.size, 1);
});

test("closing the channel, closeAll, cancellation, and a failing send all reject pending work", async () => {
  const bridge = new LiveBridge();
  const channel = bridge.register("s1", { send() {} });
  const first = bridge.request("search", { query: "x" });
  channel.close();
  await assert.rejects(() => first, /Live memory channel closed/);
  assert.equal(bridge.size, 0);

  const other = bridge.register("s2", { send() {} });
  const second = bridge.request("search", { query: "x" });
  bridge.closeAll("stopped");
  await assert.rejects(() => second, /stopped/);
  assert.equal(bridge.size, 0);
  other.close();

  bridge.register("s3", { send() {} });
  const controller = new AbortController();
  const third = bridge.request("search", { query: "x" }, controller.signal);
  controller.abort();
  await assert.rejects(() => third, /cancelled/);

  bridge.closeAll();
  bridge.register("s4", {
    send() {
      throw new Error("transport gone");
    },
  });
  await assert.rejects(() => bridge.request("search", { query: "x" }), /Could not send memory request/);
});

test("the most recently registered live channel answers requests", async () => {
  const bridge = new LiveBridge();
  const firstSent = [];
  const secondSent = [];
  bridge.register("s1", { send: (frame) => firstSent.push(frame) });
  const second = bridge.register("s2", { send: (frame) => secondSent.push(frame) });
  const pending = bridge.request("search", { query: "x" });
  assert.equal(firstSent.length, 0);
  assert.equal(secondSent.length, 1);
  second.receive({ type: LIVE_RESPONSE_TYPE, id: secondSent[0].id, ok: true, result: { results: ["second"] } });
  assert.deepEqual(await pending, { results: ["second"] });
});
