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
  defaultLinkActivationConfig,
  defaultRagInjectionConfig,
  defaultRecencyInjectionConfig,
} from "../../src/memory/config.ts";
import { buildRagContext, formatRagDiagnostics } from "../../src/memory/rag.ts";
import type { RagContext } from "../../src/memory/rag.ts";
import { MemoryNodeRepository } from "../../src/memory/repository.ts";
import type {
  MemoryStatus,
  MemoryType,
  ParsedMemoryNode,
} from "../../src/memory/schema.ts";
import { MemoryNodeService } from "../../src/memory/service.ts";
import { withTempDir } from "../helpers.ts";

/** Recall-only tests: the time-ordered section has its own file. */
const NO_RECENCY = { ...defaultRecencyInjectionConfig(), enabled: false };

/** The delivered text, for assertions about the block as a whole. */
function delivered(context: RagContext): string {
  return context.blocks.map((block) => block.text).join("\n\n");
}

/** Builds one canonical node fixture. */
function makeNode(options: {
  slug: string;
  title: string;
  body: string;
  links?: string[];
  decayWeight?: number;
  type?: MemoryType;
  status?: MemoryStatus;
}): ParsedMemoryNode {
  return {
    slug: options.slug,
    body: `\n${options.body}\n`,
    frontMatter: {
      title: options.title,
      type: options.type ?? "fact",
      speaker: [{ name: "Aisling", confident: true }],
      agents: [],
      created: "2026-10-19T20:00:00Z",
      last_used: "2026-10-19T20:00:00Z",
      use_count: 0,
      decay_weight: options.decayWeight ?? 1,
      status: options.status ?? "active",
      emotional_flavour: "neutral",
      tags: [],
      links: options.links ?? [],
      sources: [],
    },
  };
}

/** Writes the fixtures and returns a service over them. */
async function makeService(
  agentDir: string,
  nodes: ParsedMemoryNode[],
): Promise<MemoryNodeService> {
  const repository = await MemoryNodeRepository.open({
    agentDir,
    homeDir: agentDir,
  });
  for (const node of nodes) {
    await repository.write(node);
  }
  return new MemoryNodeService(repository);
}

/** Recall config in keyword mode with link activation on. */
function linkedConfig(
  overrides: Partial<ReturnType<typeof defaultLinkActivationConfig>> = {},
) {
  return {
    ...defaultRagInjectionConfig(),
    mode: "keyword" as const,
    limit: 5,
    links: { ...defaultLinkActivationConfig(), enabled: true, ...overrides },
  };
}

test("link activation is off by default and a linked neighbour stays out", async () => {
  await withTempDir(async (agentDir) => {
    const service = await makeService(agentDir, [
      makeNode({
        slug: "lantern",
        title: "Lantern",
        body: "The lantern hangs by the door.",
        links: ["quilt"],
      }),
      makeNode({
        slug: "quilt",
        title: "Quilt",
        body: "A quilt with no matching words at all.",
      }),
    ]);
    assert.equal(defaultLinkActivationConfig().enabled, false);

    const context = await buildRagContext(
      service,
      "lantern",
      { ...defaultRagInjectionConfig(), mode: "keyword" as const },
      NO_RECENCY,
    );

    assert.deepEqual(context.recall.slugs, ["lantern"]);
    assert.doesNotMatch(delivered(context), /A quilt with no matching words/u);
  });
});

test("an enabled hop reaches a neighbour in either direction", async () => {
  await withTempDir(async (agentDir) => {
    const service = await makeService(agentDir, [
      makeNode({
        slug: "lantern",
        title: "Lantern",
        body: "The lantern hangs by the door.",
        links: ["quilt"],
      }),
      makeNode({
        slug: "quilt",
        title: "Quilt",
        body: "A quilt with no matching words at all.",
      }),
      makeNode({
        slug: "compass",
        title: "Compass",
        body: "The compass needle points north.",
      }),
      // Declared on the other side only: a link is followed both ways, because
      // that is the only direction some pairs exist in.
      makeNode({
        slug: "cabin-bag",
        title: "Cabin Bag",
        body: "A bag of unrelated things.",
        links: ["compass"],
      }),
    ]);

    const forward = await buildRagContext(
      service,
      "lantern",
      linkedConfig(),
      NO_RECENCY,
    );
    assert.deepEqual(forward.recall.slugs, ["lantern", "quilt"]);
    assert.match(
      delivered(forward),
      /Why recalled: reached from lantern · activation 0\.4000/u,
    );

    const reverse = await buildRagContext(
      service,
      "compass",
      linkedConfig(),
      NO_RECENCY,
    );
    assert.deepEqual(reverse.recall.slugs, ["compass", "cabin-bag"]);
    assert.match(delivered(reverse), /reached from compass/u);
  });
});

test("a hub's weight is split across its neighbours", async () => {
  await withTempDir(async (agentDir) => {
    const service = await makeService(agentDir, [
      makeNode({
        slug: "lantern",
        title: "Lantern",
        body: "The lantern hangs by the door.",
        links: ["quilt", "ribbon", "bottle"],
      }),
      makeNode({ slug: "quilt", title: "Quilt", body: "Quilting." }),
      makeNode({ slug: "ribbon", title: "Ribbon", body: "Ribbons." }),
      makeNode({ slug: "bottle", title: "Bottle", body: "Bottles." }),
    ]);

    const context = await buildRagContext(
      service,
      "lantern",
      linkedConfig({ seeds: 1, limit: 3 }),
      NO_RECENCY,
    );

    assert.deepEqual(context.recall.slugs, [
      "lantern",
      "bottle",
      "quilt",
      "ribbon",
    ]);
    // 0.4 attenuation split three ways, not 0.4 each: a hub spills one share,
    // not its whole degree.
    assert.match(delivered(context), /activation 0\.1333/u);
    assert.equal(context.diagnostics.activatedCount, 3);
  });
});

test("a neighbour reached from two seeds outranks one reached from one", async () => {
  await withTempDir(async (agentDir) => {
    const service = await makeService(agentDir, [
      makeNode({
        slug: "orchid-one",
        title: "Orchid One",
        body: "The first orchid note.",
        links: ["shared"],
      }),
      makeNode({
        slug: "orchid-two",
        title: "Orchid Two",
        body: "The second orchid note.",
        links: ["shared", "single"],
      }),
      makeNode({ slug: "shared", title: "Shared", body: "Unrelated." }),
      makeNode({ slug: "single", title: "Single", body: "Unrelated." }),
    ]);

    const context = await buildRagContext(
      service,
      "orchid",
      linkedConfig({ seeds: 2, limit: 2 }),
      NO_RECENCY,
    );

    // Both seeds are direct results; "shared" collects a share from each path
    // and so comes before "single", which only the second seed reaches.
    assert.deepEqual(context.recall.slugs.slice(0, 2), [
      "orchid-one",
      "orchid-two",
    ]);
    assert.deepEqual(context.recall.slugs.slice(2), ["shared", "single"]);
    assert.equal(context.diagnostics.activatedCount, 2);
  });
});

test("quarantined and archived neighbours are not reached, and the limit holds", async () => {
  await withTempDir(async (agentDir) => {
    const service = await makeService(agentDir, [
      makeNode({
        slug: "lantern",
        title: "Lantern",
        body: "The lantern hangs by the door.",
        links: ["dream-note", "old-note", "quilt", "ribbon"],
      }),
      makeNode({
        slug: "dream-note",
        title: "Dream Note",
        body: "A dream.",
        type: "dream",
      }),
      makeNode({
        slug: "old-note",
        title: "Old Note",
        body: "Retired.",
        status: "archived",
      }),
      makeNode({ slug: "quilt", title: "Quilt", body: "Quilting." }),
      makeNode({ slug: "ribbon", title: "Ribbon", body: "Ribbons." }),
    ]);

    const context = await buildRagContext(
      service,
      "lantern",
      linkedConfig({ seeds: 1, limit: 1 }),
      NO_RECENCY,
    );

    assert.deepEqual(context.recall.slugs, ["lantern", "quilt"]);
    const text = delivered(context);
    assert.doesNotMatch(text, /Dream Note/u);
    assert.doesNotMatch(text, /Old Note/u);
    assert.doesNotMatch(text, /Ribbon/u);
  });
});

test("activated neighbours are reported in the diagnostics with where they came from", async () => {
  await withTempDir(async (agentDir) => {
    const service = await makeService(agentDir, [
      makeNode({
        slug: "lantern",
        title: "Lantern",
        body: "The lantern hangs by the door.",
        links: ["quilt"],
      }),
      makeNode({ slug: "quilt", title: "Quilt", body: "Quilting." }),
    ]);

    const context = await buildRagContext(
      service,
      "lantern",
      linkedConfig(),
      NO_RECENCY,
    );

    const diagnostic = formatRagDiagnostics(context.diagnostics);
    assert.match(diagnostic, /1 reached by link/u);
    assert.match(diagnostic, /reached from: lantern/u);
    const entry = context.diagnostics.results.find(
      (result) => result.slug === "quilt",
    );
    assert.deepEqual(entry?.reachedFrom, ["lantern"]);
    assert.equal(entry?.injected, true);
  });
});
