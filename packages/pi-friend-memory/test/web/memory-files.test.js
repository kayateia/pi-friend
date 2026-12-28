/**
 * pi-friend
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  listMemoryNodes,
  readMemoryNode,
  resolveMemoryRoot,
  splitFrontMatter,
  summarizeNode,
} from "../../web/memory-files.js";

async function withTempDir(run) {
  const directory = await mkdtemp(path.join(tmpdir(), "pi-friend-web-test-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function nodeText(overrides = {}, body = "Body text.") {
  const fm = {
    title: "A title",
    type: "fact",
    speaker: [],
    agents: [],
    created: "2026-12-01T00:00:00.000Z",
    last_used: "2026-12-01T00:00:00.000Z",
    use_count: 1,
    decay_weight: 1,
    status: "active",
    emotional_flavour: "neutral",
    tags: [],
    links: [],
    ...overrides,
  };
  const lines = Object.entries(fm).map(([key, value]) => {
    if (Array.isArray(value)) {
      if (value.length === 0) return `${key}: []`;
      return [`${key}:`, ...value.map((entry) => `  - ${entry}`)].join("\n");
    }
    return `${key}: ${value}`;
  });
  return `---\n${lines.join("\n")}\n---\n\n${body}\n`;
}

test("resolveMemoryRoot falls back, expands ~, resolves relative paths, and rejects bad config", async () => {
  await withTempDir(async (directory) => {
    const agentDir = path.join(directory, "agent");
    const homeDir = path.join(directory, "home");
    await mkdir(path.join(agentDir, "pi-friend"), { recursive: true });
    await mkdir(homeDir, { recursive: true });

    const fallback = await resolveMemoryRoot({ agentDir, homeDir });
    assert.equal(fallback.root, path.join(agentDir, "pi-friend", "memory"));

    const configPath = path.join(agentDir, "pi-friend", "pi-friend-memory.yml");
    await writeFile(configPath, "memory:\n  root: ~/memory-store\n");
    const expanded = await resolveMemoryRoot({ agentDir, homeDir });
    assert.equal(expanded.root, path.join(homeDir, "memory-store"));

    await writeFile(configPath, "memory:\n  root: ../relative-store\n");
    const relative = await resolveMemoryRoot({ agentDir, homeDir });
    assert.equal(relative.root, path.resolve(path.join(agentDir, "pi-friend"), "../relative-store"));

    await writeFile(configPath, "memory:\n  root: \"  \"\n");
    await assert.rejects(() => resolveMemoryRoot({ agentDir, homeDir }), /memory\.root/);

    await writeFile(configPath, "memory: [not an object]\n");
    await assert.rejects(() => resolveMemoryRoot({ agentDir, homeDir }), /memory must be a YAML object/);
  });
});

test("listMemoryNodes reads canonical and staging nodes newest first, tolerating broken files", async () => {
  await withTempDir(async (directory) => {
    const root = path.join(directory, "memory");
    await mkdir(path.join(root, "nodes"), { recursive: true });
    await mkdir(path.join(root, "staging"), { recursive: true });
    await writeFile(
      path.join(root, "nodes", "older.md"),
      nodeText({ title: "Older", created: "2026-12-01T00:00:00.000Z", tags: ["one"] }, "Older body\nwith lines."),
    );
    // Hand-written so the nested speaker list keeps its real shape.
    await writeFile(
      path.join(root, "nodes", "newer.md"),
      `---\ntitle: Newer\ntype: experience\nspeaker:\n  - name: Aria\n    confident: true\n  - name: Iri\n    confident: false\n    note: relayed\nagents: []\ncreated: 2026-12-01T00:00:00.000Z\nlast_used: 2026-12-01T00:00:00.000Z\nuse_count: 4\ndecay_weight: 1\nstatus: active\nemotional_flavour: warm\ntags:\n  - two\nlinks:\n  - older\nedited: 2026-12-03T00:00:00.000Z\nopen_thread: Still thinking.\n---\n\nNewer body.\n`,
    );
    await writeFile(
      path.join(root, "staging", "candidate.md"),
      nodeText({ title: "Candidate", type: "fact", status: "candidate" }, "Candidate body."),
    );
    await writeFile(path.join(root, "nodes", "broken.md"), "---\ntitle: [unclosed\n---\n\nBody.\n");
    await writeFile(path.join(root, "nodes", "no-front.md"), "Just words, no front matter.");
    await writeFile(path.join(root, "nodes", "Ignored Name.md"), nodeText());
    await writeFile(path.join(root, "nodes", "readme.txt"), "not markdown");

    const nodes = await listMemoryNodes(root);
    const slugs = nodes.map((node) => `${node.area}:${node.slug}`);
    assert.deepEqual(slugs, [
      "canonical:newer",
      "canonical:older",
      "staging:candidate",
      "canonical:broken",
      "canonical:no-front",
    ]);

    const newer = nodes.find((node) => node.slug === "newer");
    assert.equal(newer.title, "Newer");
    assert.equal(newer.type, "experience");
    assert.equal(newer.useCount, 4);
    assert.deepEqual(newer.tags, ["two"]);
    assert.deepEqual(newer.links, ["older"]);
    assert.deepEqual(newer.speakers, [
      { name: "Aria", confident: true },
      { name: "Iri", confident: false },
    ]);
    assert.equal(newer.openThread, "Still thinking.");
    assert.equal(newer.modifiedAt, "2026-12-03T00:00:00.000Z");
    assert.equal(newer.excerpt, "Newer body.");

    const older = nodes.find((node) => node.slug === "older");
    assert.equal(older.excerpt, "Older body with lines.");

    const broken = nodes.find((node) => node.slug === "broken");
    assert.match(broken.error, /Invalid YAML front matter/);
    assert.equal(broken.title, "broken");

    const noFront = nodes.find((node) => node.slug === "no-front");
    assert.match(noFront.error, /no YAML front matter/);
    assert.equal(noFront.excerpt, "Just words, no front matter.");

    const candidate = nodes.find((node) => node.area === "staging");
    assert.equal(candidate.status, "candidate");
  });
});

test("listMemoryNodes returns an empty list when the root has no node directories", async () => {
  await withTempDir(async (directory) => {
    assert.deepEqual(await listMemoryNodes(path.join(directory, "missing")), []);
  });
});

test("readMemoryNode reads either area and refuses bad slugs or areas", async () => {
  await withTempDir(async (directory) => {
    const root = path.join(directory, "memory");
    await mkdir(path.join(root, "nodes"), { recursive: true });
    await mkdir(path.join(root, "staging"), { recursive: true });
    await writeFile(path.join(root, "nodes", "alpha.md"), nodeText({ title: "Alpha" }, "Alpha body."));
    await writeFile(path.join(root, "staging", "beta.md"), nodeText({ title: "Beta", status: "candidate" }, "Beta body."));

    const alpha = await readMemoryNode(root, "alpha");
    assert.equal(alpha.slug, "alpha");
    assert.equal(alpha.area, "canonical");
    assert.equal(alpha.frontMatter.title, "Alpha");
    assert.equal(alpha.body, "\nAlpha body.\n");
    assert.equal(alpha.error, undefined);

    const beta = await readMemoryNode(root, "beta", "staging");
    assert.equal(beta.frontMatter.status, "candidate");
    assert.equal(beta.body, "\nBeta body.\n");

    await assert.rejects(() => readMemoryNode(root, "missing"), /not found/);
    await assert.rejects(() => readMemoryNode(root, "../escape"), /Slug must use/);
    await assert.rejects(() => readMemoryNode(root, "alpha", "history"), /Unknown memory area/);

    // A symlink in the store is ignored by listing and refused on read.
    const outside = path.join(directory, "outside.md");
    await writeFile(outside, nodeText({ title: "Outside" }, "Outside body."));
    await symlink(outside, path.join(root, "nodes", "linked.md"));
    const listed = await listMemoryNodes(root);
    assert.equal(listed.some((node) => node.slug === "linked"), false);
    await assert.rejects(() => readMemoryNode(root, "linked"), /not a regular file/);
  });
});

test("splitFrontMatter and summarizeNode tolerate missing front matter", () => {
  assert.equal(splitFrontMatter("plain"), null);
  assert.deepEqual(splitFrontMatter("---\ntitle: x\n---\nbody"), { frontMatter: "title: x", body: "body" });
  const summary = summarizeNode("slug", "canonical", "plain");
  assert.equal(summary.title, "slug");
  assert.match(summary.error, /no YAML front matter/);
});
