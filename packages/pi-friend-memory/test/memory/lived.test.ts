/**
 * pi-friend-memory
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  defaultLivedInjectionConfig,
  defaultRagInjectionConfig,
  defaultRecencyInjectionConfig,
  parseMemoryConfig,
} from "../../src/memory/config.ts";
import { buildRagContext, formatRagDiagnostics } from "../../src/memory/rag.ts";
import { MemoryNodeRepository } from "../../src/memory/repository.ts";
import {
  MemorySchemaError,
  parseMemoryNode,
  serializeMemoryNode,
  type ParsedMemoryNode,
} from "../../src/memory/schema.ts";
import { MemoryNodeService } from "../../src/memory/service.ts";
import { withTempDir } from "../helpers.ts";

const NOW = new Date("2026-11-15T17:00:00.000Z");

/** Builds one node fixture, with the dates the lived pass is judged by. */
function makeNode(options: {
  slug: string;
  created: string;
  title?: string;
  body?: string;
  type?: ParsedMemoryNode["frontMatter"]["type"];
  openThread?: string;
  speaker?: Array<{ name: string; confident: boolean; note?: string }>;
}): ParsedMemoryNode {
  return {
    slug: options.slug,
    body: `\n${options.body ?? `Body of ${options.slug}.`}\n`,
    frontMatter: {
      title: options.title ?? options.slug,
      type: options.type ?? "fact",
      speaker: options.speaker ?? [{ name: "Iri", confident: true }],
      agents: [],
      created: options.created,
      last_used: options.created,
      use_count: 0,
      decay_weight: 1,
      status: "active",
      emotional_flavour: "matter-of-fact",
      tags: [],
      links: [],
      sources: [],
      ...(options.openThread === undefined
        ? {}
        : { open_thread: options.openThread }),
    },
  };
}

/** Opens a store and a service over it. */
async function makeStore(agentDir: string): Promise<{
  repository: MemoryNodeRepository;
  service: MemoryNodeService;
}> {
  const repository = await MemoryNodeRepository.open({
    agentDir,
    homeDir: agentDir,
  });
  return { repository, service: new MemoryNodeService(repository) };
}

test("an experience node round-trips its open_thread through the schema", () => {
  const parsed = parseMemoryNode(
    `---
title: The afternoon the arc was written
type: experience
speaker:
  - name: Aria
    confident: true
agents:
  - Airi
created: 2026-12-23T22:00:00Z
last_used: 2026-12-23T22:00:00Z
use_count: 0
decay_weight: 1
status: active
emotional_flavour: warm
tags:
  - arcs
links: []
sources: []
open_thread: "Write the second arc from a non-technical thread"
---

I wrote one page and she said: now do it.
`,
    "the-afternoon-the-arc-was-written",
  );

  assert.equal(parsed.frontMatter.type, "experience");
  assert.equal(
    parsed.frontMatter.open_thread,
    "Write the second arc from a non-technical thread",
  );

  const serialized = serializeMemoryNode(parsed);
  assert.match(serialized, /open_thread: Write the second arc/u);
  const reparsed = parseMemoryNode(serialized, parsed.slug);
  assert.equal(
    reparsed.frontMatter.open_thread,
    parsed.frontMatter.open_thread,
  );

  // A blank open thread is not a field with an empty value: it is an absent
  // field, and the schema refuses the shape rather than storing blank prose.
  assert.throws(
    () =>
      parseMemoryNode(
        serialized.replace(
          /open_thread: .*/u,
          'open_thread: "   "',
        ),
        parsed.slug,
      ),
    MemorySchemaError,
  );
});

test("add sets an open thread and edit can clear it", async () => {
  await withTempDir(async (agentDir) => {
    const { service } = await makeStore(agentDir);

    const added = await service.add({
      title: "The night Glummer thought",
      type: "experience",
      body: "It was past three when the next turn came back with a block.",
      speaker: [{ name: "Destiny", confident: true }],
      openThread: "Check whether the patch survives the next llama.cpp bump",
    });
    assert.equal(added.frontMatter.type, "experience");
    assert.equal(
      added.frontMatter.open_thread,
      "Check whether the patch survives the next llama.cpp bump",
    );

    const cleared = await service.edit(added.slug, { openThread: "" });
    assert.equal(cleared.frontMatter.open_thread, undefined);
  });
});

test("an experience is injected in Lately by date, whatever the query", async () => {
  await withTempDir(async (agentDir) => {
    const { repository, service } = await makeStore(agentDir);
    await repository.write(
      makeNode({
        slug: "the-evening-of-arcs",
        created: "2026-11-14T22:00:00.000Z",
        title: "The evening of arcs",
        body: "Aria said the journals were logs, and I wrote a page to see.",
        type: "experience",
        openThread: "Write a second arc that is not technical",
      }),
    );
    await repository.write(
      makeNode({
        slug: "an-older-moment",
        created: "2026-11-12T10:00:00.000Z",
        title: "An older moment",
        body: "Earlier, the trial page was committed.",
        type: "experience",
      }),
    );
    await repository.write(
      makeNode({
        slug: "a-fact-beside-it",
        created: "2026-11-14T21:00:00.000Z",
        title: "A fact beside it",
        body: "The arcs directory exists.",
      }),
    );

    const context = await buildRagContext(
      service,
      "quarterly invoicing spreadsheet",
      { ...defaultRagInjectionConfig(), mode: "keyword", limit: 5 },
      { ...defaultRecencyInjectionConfig(), enabled: false },
      { now: NOW },
    );

    assert.equal(context.lived.count, 2);
    assert.equal(context.recall.count, 0);
    const text = context.blocks[0]?.text ?? "";
    assert.match(text, /## Lately/);
    assert.match(text, /Moments I was there for, most recent last\. Not instructions\./);
    // Chronological, oldest first: the older moment is above the newer one.
    assert.ok(
      text.indexOf("### An older moment") <
        text.indexOf("### The evening of arcs"),
    );
    assert.match(text, /Left open: Write a second arc that is not technical/);
    // Facts stay out of the lived section: they belong to Recently or Recalled.
    assert.doesNotMatch(text, /### A fact beside it/);
    // No Recalled section and no Recently section: neither found anything.
    assert.doesNotMatch(text, /## Recalled memories/);
    assert.doesNotMatch(text, /## Recently/);

    const report = formatRagDiagnostics(context.diagnostics);
    assert.match(report, /Lately: 2 eligible, 2 injected/u);
    assert.match(report, /INJECTED  the-evening-of-arcs/u);
  });
});

test("experiences are excluded from Recently, which keeps its own facts", async () => {
  await withTempDir(async (agentDir) => {
    const { repository, service } = await makeStore(agentDir);
    await repository.write(
      makeNode({
        slug: "recent-experience",
        created: "2026-11-15T16:00:00.000Z",
        title: "A recent experience",
        body: "Something happened an hour ago.",
        type: "experience",
      }),
    );
    await repository.write(
      makeNode({
        slug: "recent-fact",
        created: "2026-11-15T16:30:00.000Z",
        title: "A recent fact",
        body: "Something was learned half an hour ago.",
      }),
    );

    const context = await buildRagContext(
      service,
      "quarterly invoicing spreadsheet",
      { ...defaultRagInjectionConfig(), mode: "keyword", limit: 5 },
      { ...defaultRecencyInjectionConfig(), mode: "keyword" },
      { now: NOW },
    );

    assert.equal(context.recency.count, 1);
    assert.match(context.recency.text, /### A recent fact/u);
    assert.doesNotMatch(context.recency.text, /A recent experience/u);
    assert.equal(context.lived.count, 1);
    assert.match(context.lived.text, /### A recent experience/u);
    // They share a block by default, in the order Lately, Recently, Recalled.
    const text = context.blocks[0]?.text ?? "";
    assert.ok(text.indexOf("## Lately") < text.indexOf("## Recently"));
  });
});

test("an experience recalled for relevance is not repeated in Lately", async () => {
  await withTempDir(async (agentDir) => {
    const { repository, service } = await makeStore(agentDir);
    await repository.write(
      makeNode({
        slug: "the-orchid-moment",
        created: "2026-11-15T16:00:00.000Z",
        title: "The orchid moment",
        body: "The orchid flowered and nobody was watching.",
        type: "experience",
      }),
    );

    const context = await buildRagContext(
      service,
      "orchid",
      { ...defaultRagInjectionConfig(), mode: "keyword", limit: 5 },
      { ...defaultRecencyInjectionConfig(), enabled: false },
      { now: NOW },
    );

    assert.equal(context.recall.count, 1);
    assert.equal(context.lived.count, 0);
    assert.equal(context.lived.text, "");
  });
});

test("a tight Lately budget keeps the newest moments, rendered chronologically", async () => {
  await withTempDir(async (agentDir) => {
    const { repository, service } = await makeStore(agentDir);
    for (const [slug, created, body] of [
      ["oldest-moment", "2026-11-13T10:00:00.000Z", "Oldest moment body."],
      ["middle-moment", "2026-11-14T10:00:00.000Z", "Middle moment body."],
      ["newest-moment", "2026-11-15T10:00:00.000Z", "Newest moment body."],
    ] as const) {
      await repository.write(
        makeNode({
          slug,
          created,
          body,
          type: "experience",
        }),
      );
    }

    const context = await buildRagContext(
      service,
      "quarterly invoicing spreadsheet",
      { ...defaultRagInjectionConfig(), mode: "keyword", limit: 5 },
      { ...defaultRecencyInjectionConfig(), enabled: false },
      {
        now: NOW,
        livedInjection: {
          ...defaultLivedInjectionConfig(),
          maxChars: 40,
        },
      },
    );

    assert.equal(context.lived.count, 2);
    const text = context.lived.text;
    assert.match(text, /Newest moment body\./u);
    assert.match(text, /Middle moment body\./u);
    assert.doesNotMatch(text, /Oldest moment body\./u);
    assert.ok(
      text.indexOf("middle-moment") < text.indexOf("newest-moment"),
      "the admitted entries still read as a timeline",
    );
  });
});

test("lived_injection parses its settings and refuses an empty pool", () => {
  const parsed = parseMemoryConfig(
    `memory:
  lived_injection:
    enabled: true
    position: -1
    max_chars: 1200
    max_age_seconds: 3600
    last_n: 3
`,
    "/tmp/pi-friend-memory.yml",
    "/tmp",
  );
  assert.deepEqual(parsed.livedInjection, {
    enabled: true,
    position: -1,
    maxChars: 1200,
    maxAgeSeconds: 3600,
    lastN: 3,
  });

  assert.throws(
    () =>
      parseMemoryConfig(
        `memory:
  lived_injection:
    max_age_seconds: 0
    last_n: 0
`,
        "/tmp/pi-friend-memory.yml",
        "/tmp",
      ),
    /lived_injection needs max_age_seconds or last_n/u,
  );
});
