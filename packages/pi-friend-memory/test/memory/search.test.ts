/**
 * pi-friend-memory
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import test from "node:test";
import { MemoryNodeRepository } from "../../src/memory/repository.ts";
import { MemoryNodeService } from "../../src/memory/service.ts";
import { searchIndexedFiles } from "../../src/memory/search.ts";
import { withEnv, withTempDir } from "../helpers.ts";

/** Creates a service backed by an isolated memory tree. */
async function makeService(
  agentDir: string,
): Promise<{
  repository: MemoryNodeRepository;
  service: MemoryNodeService;
}> {
  const repository = await MemoryNodeRepository.open({
    agentDir,
    homeDir: agentDir,
  });
  return {
    repository,
    service: new MemoryNodeService(repository),
  };
}

test("keyword search ranks exact slug, title, tag, and body matches", async () => {
  await withTempDir(async (agentDir) => {
    const { service } = await makeService(agentDir);
    const common = {
      type: "fact" as const,
      speaker: [{ name: "Aisling", confident: true }],
    };
    await service.add({
      ...common,
      slug: "lantern",
      title: "Slug Match",
      body: "No keyword here.",
    });
    await service.add({
      ...common,
      slug: "title-match",
      title: "Lantern",
      body: "No keyword here.",
    });
    await service.add({
      ...common,
      slug: "tag-match",
      title: "Tag Match",
      body: "No keyword here.",
      tags: ["lantern"],
    });
    await service.add({
      ...common,
      slug: "body-match",
      title: "Body Match",
      body: "The lantern appears in this body.",
    });

    const results = await service.search({ query: "lantern", mode: "keyword" });
    assert.deepEqual(
      results.map((result) => result.slug),
      ["lantern", "title-match", "tag-match", "body-match"],
    );
    assert.deepEqual(results[0]?.matchedFields, ["slug"]);
    assert.deepEqual(results[1]?.matchedFields, ["title"]);
    assert.deepEqual(results[2]?.matchedFields, ["tags"]);
    assert.deepEqual(results[3]?.matchedFields, ["body"]);
    assert.deepEqual(
      results.map((result) => result.keywordRank),
      [1, 2, 3, 4],
    );
  });
});

test("a snippet keeps its full window when the match sits near either end", async () => {
  await withTempDir(async (agentDir) => {
    const { repository, service } = await makeService(agentDir);
    await repository.store.writeTextFile(
      "docs/leading.md",
      `# Leading\n\nA needle sentence first. ${"Filler sentence here. ".repeat(120)}\n`,
    );
    await repository.store.writeTextFile(
      "docs/trailing.md",
      `# Trailing\n\n${"Filler sentence here. ".repeat(120)}A needle sentence last.\n`,
    );

    const results = await service.search({ query: "needle", mode: "keyword" });
    const leading = results.find((r) => r.relativePath === "docs/leading.md");
    const trailing = results.find((r) => r.relativePath === "docs/trailing.md");
    assert.ok(leading && trailing);
    assert.match(leading.snippet, /needle/u);
    assert.match(trailing.snippet, /needle/u);
    assert.ok(
      leading.snippet.replaceAll("…", "").length >= 590,
      `leading snippet was ${leading.snippet.length} characters`,
    );
    assert.ok(
      trailing.snippet.replaceAll("…", "").length >= 590,
      `trailing snippet was ${trailing.snippet.length} characters`,
    );
  });
});

test("a snippet anchors on the sentence with the rarest query term, not the first token", async () => {
  await withTempDir(async (agentDir) => {
    const { repository, service } = await makeService(agentDir);
    const speaker = [{ name: "Aisling", confident: true }];
    await service.add({
      title: "Aria note",
      type: "fact",
      body: "Aria said thank you.",
      speaker,
    });
    await service.add({
      title: "Harbour log",
      type: "event",
      body: `Aria said good morning. ${"The weather was calm. ".repeat(60)}A zeppelin drifted over the harbour.`,
      speaker,
    });

    const [result] = await service.search({ query: "Aria zeppelin", mode: "keyword" });
    assert.ok(result);
    // The first query token ("aria") is common across the corpus and sits in
    // the opening sentence; "zeppelin" is rare and carries the evidence, so
    // the window opens on its sentence instead.
    assert.match(result.snippet, /zeppelin/u);
    assert.ok((result.snippetAnchor ?? 0) > 600);
  });
});

test("search finds ordinary documents and returns typed results", async () => {
  await withTempDir(async (agentDir) => {
    const { repository, service } = await makeService(agentDir);
    await service.add({
      title: "Memory Result",
      type: "fact",
      body: "Shared lighthouse topic.",
      speaker: [{ name: "Aisling", confident: true }],
    });
    await repository.store.writeTextFile(
      "docs/lighthouse.md",
      "# Lighthouse Reference\n\nA plain document about a lighthouse.\n",
    );

    const results = await service.search({ query: "lighthouse", mode: "keyword" });
    assert.equal(results.length, 2);
    assert.deepEqual(
      new Set(results.map((result) => result.kind)),
      new Set(["node", "document"]),
    );
    const document = results.find((result) => result.kind === "document");
    assert.ok(document);
    assert.equal(document.relativePath, "docs/lighthouse.md");
    assert.equal(document.title, "Lighthouse Reference");
    assert.match(document.snippet, /lighthouse/);
  });
});

test("type filters exclude documents and other memory types", async () => {
  await withTempDir(async (agentDir) => {
    const { repository, service } = await makeService(agentDir);
    const speaker = [{ name: "Aisling", confident: true }];
    await service.add({
      title: "Violet Fact",
      type: "fact",
      body: "Violet fact body.",
      speaker,
    });
    await service.add({
      title: "Violet Preference",
      type: "preference",
      body: "Violet preference body.",
      speaker,
    });
    await repository.store.writeTextFile(
      "docs/violet.md",
      "# Violet Document\n\nViolet document body.\n",
    );

    const results = await service.search({
      query: "violet",
      mode: "keyword",
      type: "preference",
    });
    assert.equal(results.length, 1);
    assert.equal(results[0]?.type, "preference");
    assert.equal(results[0]?.kind, "node");
  });
});

test("search applies limits and records one access-log entry per result", async () => {
  await withEnv({ PI_FRIEND_DEBUG_HOOKS: "1" }, () =>
    withTempDir(async (agentDir) => {
    const { repository, service } = await makeService(agentDir);
    for (const suffix of ["one", "two", "three"]) {
      await service.add({
        title: `Comet ${suffix}`,
        type: "event",
        body: `Comet ${suffix} body.`,
        speaker: [{ name: "Aisling", confident: true }],
      });
    }

    const results = await service.search({ query: "comet", mode: "keyword", limit: 2 });
    assert.equal(results.length, 2);

    const accessLog = await repository.store.readTextFile("access-log");
    const lines = accessLog.trim().split("\n").filter(Boolean);
    assert.equal(lines.length, 2);
    for (const line of lines) {
      const entry = JSON.parse(line) as {
        source: string;
        mode: string;
        query: string;
      };
      assert.equal(entry.source, "tool");
      assert.equal(entry.mode, "keyword");
      assert.equal(entry.query, "comet");
    }
    }),
  );
});

test("malformed nodes remain discoverable as documents", async () => {
  await withTempDir(async (agentDir) => {
    const { repository, service } = await makeService(agentDir);
    await repository.store.writeTextFile(
      "nodes/damaged.md",
      "# Damaged Node\n\nA recoverable damaged-node phrase.\n",
    );

    const results = await service.search({ query: "damaged-node phrase", mode: "keyword" });
    assert.equal(results.length, 1);
    assert.equal(results[0]?.kind, "document");
    assert.match(results[0]?.schemaError ?? "", /strict YAML front matter/);
    assert.match(results[0]?.snippet ?? "", /damaged-node phrase/);
  });
});

test("corpus narrows a search to memory or documents", async () => {
  await withTempDir(async (agentDir) => {
    const { repository, service } = await makeService(agentDir);
    const common = {
      type: "fact" as const,
      speaker: [{ name: "Aisling", confident: true }],
    };
    const node = await service.add({
      ...common,
      title: "Harbour Note",
      body: "The harbour bell rings once at dusk.",
    });
    const candidate = await service.stageCandidate({
      ...common,
      title: "Harbour Candidate",
      body: "A staged note about the harbour bell.",
    });
    await repository.store.writeTextFile(
      "docs/harbour.md",
      "# Harbour Document\nThe harbour bell appears in an imported file.\n",
    );

    const memory = await service.search({ query: "harbour bell", mode: "keyword", corpus: "memory" });
    assert.deepEqual(
      memory.map((result) => result.kind).sort(),
      ["node", "staging-candidate"],
    );
    assert.ok(memory.some((result) => result.slug === node.slug));
    assert.ok(memory.some((result) => result.slug === candidate.node.slug));

    const documents = await service.search({
      query: "harbour bell",
      mode: "keyword",
      corpus: "documents",
    });
    assert.deepEqual(
      documents.map((result) => result.relativePath),
      ["docs/harbour.md"],
    );

    const all = await service.search({ query: "harbour bell", mode: "keyword", corpus: "all" });
    assert.equal(all.length, 3);

    await assert.rejects(
      () =>
        service.search({
          query: "harbour bell",
          corpus: "memory",
          kinds: ["document"],
        }),
      /cannot set both corpus and kinds/,
    );
  });
});

test("search results carry speaker attribution", async () => {
  await withTempDir(async (agentDir) => {
    const { repository, service } = await makeService(agentDir);
    await service.add({
      title: "Attributed Memory",
      type: "preference",
      body: "Prefers being asked before being advised.",
      speaker: [
        { name: "Aria", confident: true, note: "stated it directly" },
        { name: "Iri", confident: false, note: "relayed Aria's observation" },
      ],
    });
    await repository.store.writeTextFile(
      "docs/plain.md",
      "# Plain Document\nA document with no attribution.\n",
    );

    const node = await service.search({
      query: "Attributed Memory",
      mode: "keyword",
      corpus: "memory",
    });
    assert.deepEqual(
      node[0]?.speaker?.map((speaker) => speaker.name),
      ["Aria", "Iri"],
    );
    assert.equal(node[0]?.speaker?.[1]?.confident, false);

    const document = await service.search({
      query: "Plain Document",
      mode: "keyword",
      corpus: "documents",
    });
    assert.equal(document[0]?.speaker, undefined);
  });
});

/** Three memories that separate "said by Aria" from "mentions Aria" from neither. */
async function speakerFixture(agentDir: string): Promise<MemoryNodeService> {
  const { service } = await makeService(agentDir);
  await service.add({
    slug: "by-aria-about-tea",
    title: "Tea",
    type: "fact",
    body: "The kettle boils for four minutes.",
    speaker: [{ name: "Aria", confident: true }],
  });
  await service.add({
    slug: "mentions-aria",
    title: "Aroha",
    type: "fact",
    body: "Aria prefers green tea.",
    speaker: [{ name: "Iri", confident: true }],
  });
  return service;
}

const scored = (results: Awaited<ReturnType<MemoryNodeService["search"]>>) =>
  new Map(results.map((result) => [result.slug, result.score]));

test("a name tag never enters the keyword text", async () => {
  await withTempDir(async (agentDir) => {
    const service = await speakerFixture(agentDir);

    // "mentions-aria" is found by the word Aria when it is *said*.
    const typed = await service.search({ query: "Aria green tea", mode: "keyword" });
    assert.ok(typed.some((result) => result.slug === "mentions-aria"));

    // The tag contributes no word of its own: "kettle" is the only term left,
    // and this memory does not contain it.
    const tagged = await service.search({
      query: "\\>>Aria: kettle",
      mode: "keyword",
    });
    assert.equal(
      tagged.some((result) => result.slug === "mentions-aria"),
      false,
    );
  });
});

test("a tag boosts memories attributed to that speaker", async () => {
  await withTempDir(async (agentDir) => {
    const service = await speakerFixture(agentDir);

    const plain = scored(await service.search({ query: "kettle", mode: "keyword" }));
    const tagged = await service.search({
      query: "\\>>Aria: kettle",
      mode: "keyword",
    });
    const boosted = scored(tagged);

    assert.ok((boosted.get("by-aria-about-tea") ?? 0) > (plain.get("by-aria-about-tea") ?? 0));
    assert.ok(
      tagged.find((result) => result.slug === "by-aria-about-tea")?.matchedFields
        .includes("speaker"),
    );
    // Another memory's attribution is untouched by a different name.
    assert.equal(boosted.get("mentions-aria"), plain.get("mentions-aria"));
  });
});

test("a name typed as text keeps ordinary scoring, tag or no tag", async () => {
  await withTempDir(async (agentDir) => {
    const service = await speakerFixture(agentDir);

    // Said as text, the name matches prose for everyone, attributed or not.
    const typed = await service.search({ query: "Aria", mode: "keyword" });
    const mentioned = typed.find((result) => result.slug === "mentions-aria");
    assert.ok(mentioned);
    assert.ok(mentioned.matchedFields.includes("body"));

    // A tag beside that text neither helps nor hurts a memory it is not
    // attributed to: only the words that were said are scored.
    const plain = scored(await service.search({ query: "green tea", mode: "keyword" }));
    const tagged = scored(
      await service.search({ query: "\\>>Aria: green tea", mode: "keyword" }),
    );
    assert.equal(tagged.get("mentions-aria"), plain.get("mentions-aria"));

    // Both at once on a memory that *is* attributed to her: one speaker boost,
    // and the typed name still scores as text.
    const both = await service.search({
      query: "\\>>Aria: four minutes",
      mode: "keyword",
    });
    const byAria = both.find((result) => result.slug === "by-aria-about-tea");
    assert.ok(byAria);
    assert.equal(
      byAria.matchedFields.filter((field) => field === "speaker").length,
      1,
    );
    assert.ok(byAria.matchedFields.includes("body"));
  });
});

test("a speaker match scores once per name, however many records carry it", async () => {
  await withTempDir(async (agentDir) => {
    const { service } = await makeService(agentDir);
    await service.add({
      slug: "one-record",
      title: "One record",
      type: "fact",
      body: "The kettle boils in four minutes.",
      speaker: [{ name: "Aria", confident: true }],
    });
    await service.add({
      slug: "three-records",
      title: "Three records",
      type: "fact",
      body: "The kettle boils in four minutes.",
      speaker: [
        { name: "Aria", confident: true },
        { name: "aria", confident: false },
        { name: "Aria", confident: true },
      ],
    });

    const results = await service.search({
      query: "\\>>Aria: kettle",
      mode: "keyword",
    });
    const bySlug = scored(results);
    assert.deepEqual(bySlug.get("one-record"), bySlug.get("three-records"));
  });
});

test("a query that is only a speaker tag is empty", async () => {
  await withTempDir(async (agentDir) => {
    const { service } = await makeService(agentDir);
    await assert.rejects(
      () => service.search({ query: "\\>>Aria:", mode: "keyword" }),
      /must not be empty/u,
    );
  });
});

test("a document's path still scores; a memory's path does not", () => {
  const file = (kind: "node" | "document", relativePath: string) => ({
    relativePath,
    absolutePath: `/tmp/${relativePath}`,
    storageKind: kind,
    kind,
    ...(kind === "node" ? { slug: "kettle" } : {}),
    title: "Something else",
    type: "fact" as const,
    status: "active" as const,
    decayWeight: 1,
    tags: [],
    body: "Nothing relevant here.",
  });

  const results = searchIndexedFiles(
    [
      file("document", "notes/2026-11-02.md"),
      file("node", "nodes/kettle.md"),
    ],
    { query: "2026" },
  );
  // Only the document earns path points: for a node the path repeats the slug,
  // so scoring it would pay twice for the same word.
  assert.deepEqual(
    results.map((result) => [result.relativePath, result.matchedFields]),
    [["notes/2026-11-02.md", ["path"]]],
  );
});

/** Builds an indexed file with the fields these tests care about. */
function datedFile(
  relativePath: string,
  modifiedAt: string | undefined,
  extra: Partial<{
    kind: "node" | "document";
    type: "fact" | "event";
    status: "active" | "candidate";
    title: string;
    body: string;
  }> = {},
) {
  const kind = extra.kind ?? "node";
  return {
    relativePath,
    absolutePath: `/tmp/${relativePath}`,
    storageKind: kind,
    kind,
    ...(kind === "node"
      ? { slug: relativePath.replace(/^nodes\//u, "").replace(/\.md$/u, "") }
      : {}),
    title: extra.title ?? "Kettle",
    ...(kind === "node" ? { type: extra.type ?? "fact" } : {}),
    ...(kind === "node" ? { status: extra.status ?? "active" } : {}),
    decayWeight: 1,
    tags: [],
    body: extra.body ?? "The kettle lives on the second shelf.",
    ...(modifiedAt === undefined ? {} : { modifiedAt }),
  };
}

test("a keyword search honours an inclusive modification window", () => {
  const files = [
    datedFile("nodes/old.md", "2026-01-01T00:00:00.000Z"),
    datedFile("nodes/edge.md", "2026-11-01T00:00:00.000Z"),
    datedFile("nodes/new.md", "2026-11-08T00:00:00.000Z"),
    datedFile("nodes/undated.md", undefined),
  ];

  const window = searchIndexedFiles(files, {
    query: "kettle",
    since: "2026-11-01T00:00:00.000Z",
    until: "2026-11-08T00:00:00.000Z",
  });
  // Both bounds are inclusive, and an entry with no date cannot satisfy either.
  assert.deepEqual(
    window.map((result) => result.relativePath),
    ["nodes/edge.md", "nodes/new.md"],
  );

  const openEnded = searchIndexedFiles(files, {
    query: "kettle",
    since: "2026-11-01T00:00:00.000Z",
  });
  assert.deepEqual(
    openEnded.map((result) => result.relativePath),
    ["nodes/edge.md", "nodes/new.md"],
  );

  // Without a window, the undated entry is a result like any other.
  const unfiltered = searchIndexedFiles(files, { query: "kettle" });
  assert.equal(unfiltered.length, 4);
});

test("a partial match ranks instead of vanishing", async () => {
  await withTempDir(async (agentDir) => {
    const { service } = await makeService(agentDir);
    await service.add({
      slug: "preimage-note",
      title: "Preimage note",
      type: "fact",
      body: "A preimage is the input a hash maps from.",
      speaker: [{ name: "Aisling", confident: true }],
    });

    // Only one of the four words occurs in the memory. The old all-token gate
    // returned nothing; BM25F ranks what matched and lets it compete.
    const results = await service.search({
      query: "preimage sweep artefacts documents",
      mode: "keyword",
    });
    assert.deepEqual(
      results.map((result) => result.slug),
      ["preimage-note"],
    );
  });
});

test("a rare term outranks several common ones", async () => {
  await withTempDir(async (agentDir) => {
    const { service } = await makeService(agentDir);
    for (let index = 0; index < 10; index += 1) {
      await service.add({
        slug: `common-${index}`,
        title: `Common ${index}`,
        type: "fact",
        body: "morning little stop compass",
        speaker: [{ name: "Aisling", confident: true }],
      });
    }
    await service.add({
      slug: "rare-smell",
      title: "Rare smell",
      type: "fact",
      body: "The smell of rain on stone.",
      speaker: [{ name: "Aisling", confident: true }],
    });

    const results = await service.search({
      query: "morning little stop compass smell",
      mode: "keyword",
    });
    // Four query words occur in every filler memory; one word occurs once in the
    // corpus. Rarity is what BM25F adds: the single rare word outranks them.
    assert.equal(results[0]?.slug, "rare-smell");
    assert.ok(results.length > 1);
  });
});

test("an exact slug beats a body matching every word", async () => {
  await withTempDir(async (agentDir) => {
    const { service } = await makeService(agentDir);
    await service.add({
      slug: "aria-first-words",
      title: "Nothing else",
      type: "fact",
      body: "Unrelated prose.",
      speaker: [{ name: "Aisling", confident: true }],
    });
    await service.add({
      slug: "mentions-all",
      title: "Mentions all",
      type: "fact",
      body: "aria first words aria first words aria first words",
      speaker: [{ name: "Aisling", confident: true }],
    });

    const results = await service.search({
      query: "aria-first-words",
      mode: "keyword",
    });
    // The whole query is the slug: the exact-match anchor keeps it on top even
    // though the other memory repeats every term in its body.
    assert.equal(results[0]?.slug, "aria-first-words");
    assert.ok(results[0]?.matchedFields.includes("slug"));
  });
});

test("the search corpus is reused by identity until a file changes", async () => {
  await withTempDir(async (agentDir) => {
    const { service } = await makeService(agentDir);
    await service.add({
      slug: "lantern",
      title: "Lantern",
      type: "fact",
      body: "The lantern glows by the door.",
      speaker: [{ name: "Aisling", confident: true }],
    });
    await service.add({
      slug: "other",
      title: "Other",
      type: "fact",
      body: "Unrelated notebook entry.",
      speaker: [{ name: "Aisling", confident: true }],
    });

    const before = await service.searchFiles();
    const again = await service.searchFiles();
    assert.equal(again, before, "unchanged corpus returns the same array");

    await service.edit("lantern", { body: "The lantern flickers by the door." });
    const afterEdit = await service.searchFiles();
    assert.notEqual(afterEdit, before, "a changed file produces a new corpus");
    const changedBefore = before.find((file) => file.slug === "lantern");
    const changedAfter = afterEdit.find((file) => file.slug === "lantern");
    assert.notEqual(changedAfter, changedBefore, "the edited entry is rebuilt");
    assert.equal(
      afterEdit.find((file) => file.slug === "other"),
      before.find((file) => file.slug === "other"),
      "unchanged entries keep their object identity",
    );

    const found = await service.search({ query: "flickers", mode: "keyword" });
    assert.equal(found[0]?.slug, "lantern");
    const stale = await service.search({ query: "glows", mode: "keyword" });
    assert.equal(stale.length, 0, "a stale body does not match a cached copy");
  });
});

test("an out-of-band file write invalidates the cached corpus entry", async () => {
  await withTempDir(async (agentDir) => {
    const { service } = await makeService(agentDir);
    await service.add({
      slug: "notebook",
      title: "Notebook",
      type: "fact",
      body: "alpha appears here.",
      speaker: [{ name: "Aisling", confident: true }],
    });
    const before = await service.searchFiles();
    const entry = before.find((file) => file.slug === "notebook");
    assert.ok(entry !== undefined);
    const text = await fs.readFile(entry.absolutePath, "utf8");
    // Same character count, written directly rather than through the service.
    await fs.writeFile(
      entry.absolutePath,
      text.replace("alpha", "bravo"),
      "utf8",
    );

    const after = await service.searchFiles();
    assert.notEqual(after, before);
    assert.match(
      after.find((file) => file.slug === "notebook")?.body ?? "",
      /bravo/,
    );
  });
});
