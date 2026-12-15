/**
 * pi-friend
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import { changeText } from "./editor.ts";
import type { ResolvedPromptMessageChange } from "./prompt-files.ts";

/** Message shape in Pi's request-local context transform. */
export type ContextMessage = ContextEvent["messages"][number];

/** Whether a value is a text content block. */
function isTextBlock(value: unknown): value is { type: "text"; text: string } {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return record.type === "text" && typeof record.text === "string";
}

/**
 * Maps one configured index onto a slot in the list of user messages.
 *
 * `1` selects the earliest user message, `0` the most recent, and `-1` the one
 * before it. Positive indices clamp to the most recent user message; zero and
 * negative indices clamp to the earliest. Returns `undefined` when there are no
 * user messages or the index is not an integer.
 */
export function resolveUserMessagePosition(
  index: number,
  userMessageCount: number,
): number | undefined {
  if (userMessageCount <= 0) return undefined;
  if (!Number.isInteger(index)) return undefined;
  if (index >= 1) return Math.min(index - 1, userMessageCount - 1);
  return Math.max(userMessageCount - 1 + index, 0);
}

/**
 * Applies one change to a message's content.
 *
 * A string message is changed as one text. A message carrying content blocks
 * keeps its non-text blocks untouched: pattern operations apply to every text
 * block, whole-target prepend and append operate on the first or last text block
 * (or add a new block when there is none), and a whole-target replace replaces
 * the message's text with one block while keeping images in order.
 *
 * Returns `undefined` when the change makes no difference.
 */
function applyChangeToContent(
  content: unknown,
  change: ResolvedPromptMessageChange,
): unknown | undefined {
  if (typeof content === "string") {
    const next = changeText(content, change);
    return next === content ? undefined : next;
  }
  if (!Array.isArray(content)) return undefined;

  const blocks: unknown[] = content;
  if (change.pattern !== undefined) {
    let changed = false;
    const next = blocks.map((block) => {
      if (!isTextBlock(block)) return block;
      const replaced = changeText(block.text, change);
      if (replaced === block.text) return block;
      changed = true;
      return { ...block, text: replaced };
    });
    return changed ? next : undefined;
  }

  const textIndexes = blocks.flatMap((block, index) =>
    isTextBlock(block) ? [index] : [],
  );

  if (change.action === "replace") {
    if (textIndexes.length === 0) {
      return [...blocks, { type: "text", text: change.sourceText }];
    }
    const first = textIndexes[0];
    if (first === undefined) return undefined;
    const firstBlock = blocks[first];
    if (
      textIndexes.length === 1 &&
      isTextBlock(firstBlock) &&
      firstBlock.text === change.sourceText
    ) {
      return undefined;
    }
    const next: unknown[] = [];
    blocks.forEach((block, index) => {
      if (index === first && isTextBlock(block)) {
        next.push({ ...block, text: change.sourceText });
      } else if (!isTextBlock(block)) {
        next.push(block);
      }
    });
    return next;
  }

  const targetIndex =
    change.action === "prepend"
      ? textIndexes[0]
      : textIndexes[textIndexes.length - 1];
  if (targetIndex === undefined) {
    const block = { type: "text", text: change.sourceText };
    return change.action === "prepend"
      ? [block, ...blocks]
      : [...blocks, block];
  }
  const target = blocks[targetIndex];
  if (!isTextBlock(target)) return undefined;
  const replaced = changeText(target.text, change);
  if (replaced === target.text) return undefined;
  const next = blocks.slice();
  next[targetIndex] = { ...target, text: replaced };
  return next;
}

/**
 * Returns the conversation with every configured change applied to the
 * selected user messages, in declaration order.
 *
 * Changes apply to request-local copies: the stored transcript is never
 * modified. A change whose index does not resolve is skipped. The same array
 * is returned when nothing changed.
 */
export function applyMessageConfig(
  messages: readonly ContextMessage[],
  changes: readonly ResolvedPromptMessageChange[],
): ContextMessage[] {
  if (changes.length === 0 || messages.length === 0) {
    return messages as ContextMessage[];
  }

  let current: ContextMessage[] = messages as ContextMessage[];
  let changed = false;

  for (const change of changes) {
    for (const index of change.indexes) {
      const userPositions = current.flatMap((message, position) =>
        message.role === "user" ? [position] : [],
      );
      const slot = resolveUserMessagePosition(index, userPositions.length);
      if (slot === undefined) continue;
      const messagePosition = userPositions[slot];
      if (messagePosition === undefined) continue;
      const message = current[messagePosition];
      if (message === undefined || message.role !== "user") continue;

      const nextContent = applyChangeToContent(message.content, change);
      if (nextContent === undefined) continue;

      current = current.slice();
      current[messagePosition] = {
        ...message,
        content: nextContent,
      } as unknown as ContextMessage;
      changed = true;
    }
  }

  return changed ? current : (messages as ContextMessage[]);
}
