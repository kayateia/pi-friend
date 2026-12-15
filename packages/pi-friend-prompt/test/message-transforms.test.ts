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
import type {
  ContextEvent,
  ExtensionAPI,
  ExtensionContext,
  NormalizedBuildSystemPromptOptions,
  BeforeAgentStartEvent,
} from "@earendil-works/pi-coding-agent";
import {
  hasPromptEdits,
  parsePromptConfig,
  PromptConfigError,
} from "../src/config.ts";
import { applyMessageConfig } from "../src/message-editor.ts";
import { resolvePromptConfig } from "../src/prompt-files.ts";
import registerPiFriendPrompt from "../index.ts";

type ContextMessage = ContextEvent["messages"][number];
type TestHandler = (event: unknown, context: unknown) => unknown;

/** Builds a message of the given role and content. */
function message(role: string, content: unknown): ContextMessage {
  return { role, content, timestamp: 0 } as unknown as ContextMessage;
}

/** Reads a message's content without narrowing the union. */
function contentOf(value: ContextMessage | undefined): unknown {
  return (value as unknown as Record<string, unknown> | undefined)?.content;
}

test("user-message changes parse with single and listed indices", () => {
  const config = parsePromptConfig(
    [
      "messages:",
      "  user:",
      "    - index: 1",
      "      action: append",
      "      text: Marker.",
      "    - index: [0, -1]",
      "      action: replace",
      "      pattern: foo",
      "      flags: gi",
      "      text: bar",
    ].join("\n"),
    "/tmp/pi-friend-prompt.yml",
  );

  assert.deepEqual(config.changes, []);
  assert.deepEqual(config.messageChanges, [
    {
      indexes: [1],
      action: "append",
      text: "Marker.",
      files: [],
      flags: "",
    },
    {
      indexes: [0, -1],
      action: "replace",
      pattern: "foo",
      flags: "gi",
      text: "bar",
      files: [],
    },
  ]);
  assert.equal(hasPromptEdits(config), true);
});

test("malformed user-message changes fail closed", () => {
  for (const source of [
    "messages: list\n",
    "messages:\n  assistant: []\n",
    "messages:\n  user: text\n",
    "messages:\n  user:\n    - action: append\n      text: value\n",
    "messages:\n  user:\n    - index: 1.5\n      action: append\n      text: value\n",
    "messages:\n  user:\n    - index: []\n      action: append\n      text: value\n",
    "messages:\n  user:\n    - index: ['1']\n      action: append\n      text: value\n",
    "messages:\n  user:\n    - index: 1\n      action: append\n      section: addendum\n      text: value\n",
    "messages:\n  user:\n    - index: 1\n      action: append\n",
    "messages:\n  user:\n    - index: 1\n      action: append\n      flags: g\n      text: value\n",
  ]) {
    assert.throws(
      () => parsePromptConfig(source, "/tmp/config.yml"),
      PromptConfigError,
    );
  }
});

test("user-message files resolve beside the config and warn when missing", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "pi-friend-message-files-"));
  try {
    const configPath = path.join(directory, "pi-friend-prompt.yml");
    await writeFile(path.join(directory, "marker.txt"), "From file.\n", "utf8");
    const config = parsePromptConfig(
      [
        "messages:",
        "  user:",
        "    - index: 1",
        "      action: append",
        "      text: Inline.",
        "      files: [marker.txt, missing.txt]",
        "    - index: 0",
        "      action: prepend",
        "      files: [missing.txt]",
      ].join("\n"),
      configPath,
    );

    const resolved = await resolvePromptConfig(config);

    assert.equal(resolved.messageChanges.length, 1);
    assert.equal(
      resolved.messageChanges[0]?.sourceText,
      "Inline.\n\nFrom file.",
    );
    assert.equal(resolved.warnings.length, 3);
    assert.match(resolved.warnings[0] ?? "", /messages\.user\[0\]\.files\[1\]/);
    assert.match(resolved.warnings[1] ?? "", /messages\.user\[1\]\.files\[0\]/);
    assert.match(resolved.warnings[2] ?? "", /messages\.user\[1\]/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("user-message indices select by role and clamp at both ends", () => {
  const change = {
    indexes: [1],
    action: "append" as const,
    sourceText: "marker",
    files: [],
    flags: "",
  };
  const base = [
    message("user", "first"),
    message("assistant", "reply"),
    message("custom", "custom"),
    message("user", "second"),
  ];

  const earliest = applyMessageConfig(base, [change]);
  assert.equal(contentOf(earliest[0]), "first\n\nmarker");
  assert.equal(contentOf(earliest[3]), "second");

  const latest = applyMessageConfig(base, [{ ...change, indexes: [0] }]);
  assert.equal(contentOf(latest[0]), "first");
  assert.equal(contentOf(latest[3]), "second\n\nmarker");

  const previous = applyMessageConfig(base, [{ ...change, indexes: [-1] }]);
  assert.equal(contentOf(previous[0]), "first\n\nmarker");

  const clampedPositive = applyMessageConfig(base, [
    { ...change, indexes: [99] },
  ]);
  assert.equal(contentOf(clampedPositive[3]), "second\n\nmarker");

  const clampedNegative = applyMessageConfig(base, [
    { ...change, indexes: [-99] },
  ]);
  assert.equal(contentOf(clampedNegative[0]), "first\n\nmarker");
});

test("one change can target several messages and changes apply in order", () => {
  const base = [message("user", "first"), message("user", "second")];
  const next = applyMessageConfig(base, [
    {
      indexes: [1, 0],
      action: "append",
      sourceText: "one",
      files: [],
      flags: "",
    },
    {
      indexes: [0],
      action: "append",
      sourceText: "two",
      files: [],
      flags: "",
    },
  ]);

  assert.equal(contentOf(next[0]), "first\n\none");
  assert.equal(contentOf(next[1]), "second\n\none\n\ntwo");
  assert.equal(contentOf(base[0]), "first", "the input is not mutated");
});

test("message pattern replaces apply to every text block and leave images alone", () => {
  const base = [
    message("user", [
      { type: "text", text: "foo one foo" },
      { type: "image", data: "abc", mimeType: "image/png" },
      { type: "text", text: "foo two" },
    ]),
  ];

  const next = applyMessageConfig(base, [
    {
      indexes: [1],
      action: "replace",
      sourceText: "bar",
      files: [],
      pattern: "foo",
      flags: "g",
    },
  ]);

  assert.deepEqual(contentOf(next[0]), [
    { type: "text", text: "bar one bar" },
    { type: "image", data: "abc", mimeType: "image/png" },
    { type: "text", text: "bar two" },
  ]);
});

test("whole-target message actions handle content blocks", () => {
  const blocked = [
    message("user", [
      { type: "text", text: "hello" },
      { type: "image", data: "abc", mimeType: "image/png" },
      { type: "text", text: "world" },
    ]),
  ];

  const appended = applyMessageConfig(blocked, [
    {
      indexes: [1],
      action: "append",
      sourceText: "marker",
      files: [],
      flags: "",
    },
  ]);
  assert.deepEqual(contentOf(appended[0]), [
    { type: "text", text: "hello" },
    { type: "image", data: "abc", mimeType: "image/png" },
    { type: "text", text: "world\n\nmarker" },
  ]);

  const prepended = applyMessageConfig(blocked, [
    {
      indexes: [1],
      action: "prepend",
      sourceText: "marker",
      files: [],
      flags: "",
    },
  ]);
  assert.deepEqual(contentOf(prepended[0]), [
    { type: "text", text: "marker\n\nhello" },
    { type: "image", data: "abc", mimeType: "image/png" },
    { type: "text", text: "world" },
  ]);

  const replaced = applyMessageConfig(blocked, [
    {
      indexes: [1],
      action: "replace",
      sourceText: "only",
      files: [],
      flags: "",
    },
  ]);
  assert.deepEqual(contentOf(replaced[0]), [
    { type: "text", text: "only" },
    { type: "image", data: "abc", mimeType: "image/png" },
  ]);

  const imageOnly = [message("user", [{ type: "image", data: "abc", mimeType: "image/png" }])];
  const added = applyMessageConfig(imageOnly, [
    {
      indexes: [1],
      action: "append",
      sourceText: "marker",
      files: [],
      flags: "",
    },
  ]);
  assert.deepEqual(contentOf(added[0]), [
    { type: "image", data: "abc", mimeType: "image/png" },
    { type: "text", text: "marker" },
  ]);
});

test("a chain of message changes is applied in order", () => {
  const base = [message("user", "Start.")];
  const next = applyMessageConfig(base, [
    {
      indexes: [1],
      action: "append",
      sourceText: "First.",
      files: [],
      flags: "",
    },
    {
      indexes: [1],
      action: "replace",
      sourceText: "Finished.",
      files: [],
      pattern: "First\\.",
      flags: "g",
    },
  ]);
  assert.equal(contentOf(next[0]), "Start.\n\nFinished.");
  assert.equal(applyMessageConfig(next, []), next);
});

test("the context hook applies configured user-message changes", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "pi-friend-message-ext-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  try {
    const configDirectory = path.join(directory, "pi-friend");
    await mkdir(configDirectory, { recursive: true });
    await writeFile(path.join(configDirectory, "marker.txt"), "marker\n", "utf8");
    await writeFile(
      path.join(configDirectory, "pi-friend-prompt.yml"),
      [
        "messages:",
        "  user:",
        "    - index: 1",
        "      action: append",
        "      files: [marker.txt]",
      ].join("\n"),
      "utf8",
    );
    process.env.PI_CODING_AGENT_DIR = directory;

    const handlers = new Map<string, TestHandler>();
    const pi = {
      on(event: string, handler: TestHandler) {
        handlers.set(event, handler);
        return () => handlers.delete(event);
      },
    } as unknown as ExtensionAPI;
    registerPiFriendPrompt(pi);

    const context = {
      hasUI: false,
      cwd: directory,
      sessionManager: {
        getSessionId: () => "test-session",
        getBranch: () => [],
      },
    } as unknown as ExtensionContext;

    const systemPromptOptions = {
      customPrompt: undefined,
      forceSystemPrompt: undefined,
      selectedTools: [],
      hiddenTools: [],
      toolSnippets: {},
      toolGuidelines: {},
      promptGuidelines: [],
      appendSystemPrompt: "",
      sections: {},
      cwd: directory,
      contextFiles: [],
      skills: [],
    } as unknown as NormalizedBuildSystemPromptOptions;
    const startEvent = {
      type: "before_agent_start",
      messageType: "user",
      systemPrompt: "",
      prompt: "hello",
      systemPromptOptions,
    } as BeforeAgentStartEvent;

    await handlers.get("before_agent_start")?.(startEvent, context);

    const messages = [
      message("user", "first"),
      message("assistant", "reply"),
      message("user", "second"),
    ] as ContextMessage[];
    const result = handlers.get("context")?.(
      { type: "context", messages },
      context,
    ) as { messages: ContextMessage[] } | undefined;

    assert.equal(contentOf(result?.messages[0]), "first\n\nmarker");
    assert.equal(contentOf(result?.messages[2]), "second");

    handlers.get("agent_settled")?.({ type: "agent_settled" }, context);
    assert.equal(
      handlers.get("context")?.({ type: "context", messages }, context),
      undefined,
    );
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(directory, { recursive: true, force: true });
  }
});
