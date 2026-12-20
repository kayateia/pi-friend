/**
 * pi-friend-memory
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ParsedMemoryNode } from "./schema.ts";
import { validateSlug } from "./paths.ts";
import { SWEEP_SYSTEM_PROMPT } from "./prompts.ts";
import { readModelJson } from "./model-json.ts";
import { resolveConfiguredModel, runNestedModel } from "./model-call.ts";

/** One action a sweep decision may request. `drop` needs `allow_drop`. */
export type SweepAction = "promote" | "merge" | "drop";

/**
 * Response budget for one sweep request.
 *
 * The prompt asks for one decision per candidate and does not cap how many
 * candidates it sends, so the budget has to fit the largest realistic batch: a
 * decision with its reason runs 30-50 tokens, and a store with 200 staged
 * candidates needs far more than the 3,000 this used to allow. The previous
 * value truncated the JSON mid-array on a 70-candidate queue, which reaches
 * `parseSweepResponse` as "must contain a decisions array" and fails the whole
 * run. A model that stops early for quality reasons costs nothing here; a model
 * cut off mid-object costs the entire sweep.
 */
export const SWEEP_MAX_TOKENS = 15_000;

/**
 * Characters of a canonical memory's body the sweep prompt shows.
 *
 * A sweep decision is consequential — merge it and the target is rewritten,
 * leave a candidate alone and it stays queued — and a 600-character window cut
 * most memories off before the point, on a node whose slug says nothing about
 * its current content after edits and merges. 2,000 covers essentially every
 * memory whole (the schema asks bodies to stay under 600) while capping a
 * runaway one; the models this house runs have the context for it.
 */
export const SWEEP_CANONICAL_BODY_CHARS = 2_000;

/** One model judgment for a staging candidate. */
export interface SweepDecision {
  slug: string;
  action: SweepAction;
  target?: string;
  reason: string;
}

/**
 * Builds the sweep model request.
 *
 * `canonical` is the window the caller selected, not the whole store: which
 * memories are relevant to these candidates is a retrieval question, answered
 * before the prompt is built. The function used to take the store and keep the
 * first fifty itself, which made the window alphabetical once the repository's
 * slug ordering reached it.
 */
export function buildSweepPrompt(
  candidates: ParsedMemoryNode[],
  canonical: ParsedMemoryNode[],
  allowDrop = false,
): string {
  const candidateData = candidates.map((node) => ({
    slug: node.slug,
    title: node.frontMatter.title,
    type: node.frontMatter.type,
    speaker: node.frontMatter.speaker,
    tags: node.frontMatter.tags,
    body: node.body.trim(),
  }));
  const canonicalData = canonical.map((node) => ({
    slug: node.slug,
    title: node.frontMatter.title,
    type: node.frontMatter.type,
    speaker: node.frontMatter.speaker,
    tags: node.frontMatter.tags,
    body: node.body.trim().slice(0, SWEEP_CANONICAL_BODY_CHARS),
  }));

  return [
    allowDrop
      ? 'Return {"decisions":[{"slug":"candidate-slug","action":"promote|merge|drop","target":"existing-slug or omitted","reason":"brief rationale"}]}.'
      : 'Return {"decisions":[{"slug":"candidate-slug","action":"promote|merge","target":"existing-slug or omitted","reason":"brief rationale"}]}.',
    "Candidates:",
    JSON.stringify(candidateData, null, 2),
    "Existing canonical memories:",
    JSON.stringify(canonicalData, null, 2),
  ].join("\n\n");
}

/**
 * Parses and validates sweep decisions.
 *
 * `allowDrop` follows the configuration: with it off, a `drop` decision is left
 * on the floor exactly like any other unknown action, because the sweep model
 * was never offered the vocabulary. `canonicalSlugs` is the window the model
 * was shown: a merge into a memory it never saw cannot be justified by anything
 * in the prompt, so it is rejected rather than trusted.
 */
export function parseSweepResponse(
  response: string,
  candidateSlugs: string[],
  canonicalSlugs: string[],
  allowDrop = false,
  reportWarning?: (message: string) => void,
): SweepDecision[] {
  const reading = readModelJson(response, reportWarning);
  const object = reading.object;
  if (!object) {
    throw new Error(
      `Sweep response ${reading.problem ?? "must contain a decisions array"}.`,
    );
  }
  if (!Array.isArray(object.decisions)) {
    throw new Error("Sweep response must contain a decisions array.");
  }

  const candidateSet = new Set(candidateSlugs);
  const canonicalSet = new Set(canonicalSlugs);
  const seen = new Set<string>();
  const decisions: SweepDecision[] = [];
  for (const value of object.decisions) {
    if (!isRecord(value)) continue;
    if (
      typeof value.slug !== "string" ||
      !candidateSet.has(value.slug) ||
      seen.has(value.slug)
    ) {
      continue;
    }
    if (
      value.action !== "promote" &&
      value.action !== "merge" &&
      !(allowDrop && value.action === "drop")
    ) {
      continue;
    }
    if (typeof value.reason !== "string" || value.reason.trim() === "") {
      continue;
    }
    const target =
      typeof value.target === "string" ? value.target : undefined;
    if (
      value.action === "merge" &&
      (target === undefined || !canonicalSet.has(target))
    ) {
      continue;
    }

    seen.add(value.slug);
    decisions.push({
      slug: value.slug,
      action: value.action,
      ...(value.action === "merge" && target !== undefined
        ? { target: validateSlug(target) }
        : {}),
      reason: value.reason.trim(),
    });
  }
  return decisions;
}

/** Runs one isolated sweep-model request. */
export async function runSweepModel(
  ctx: ExtensionContext,
  configuredModel: string | undefined,
  candidates: ParsedMemoryNode[],
  canonical: ParsedMemoryNode[],
  reportWarning: (message: string) => void,
  signal?: AbortSignal,
  systemPrompt: string = SWEEP_SYSTEM_PROMPT,
  allowDrop = false,
  thinkingLevel?: ThinkingLevel,
  timeoutMs: number = 30_000,
): Promise<SweepDecision[]> {
  const model = resolveConfiguredModel(
    ctx,
    configuredModel,
    "memory.sweep.model",
    reportWarning,
  );
  if (!model) {
    throw new Error("No model is available for sweep decisions.");
  }

  const response = await runNestedModel(ctx, model, {
    systemPrompt,
    userContent: buildSweepPrompt(candidates, canonical, allowDrop),
    maxTokens: SWEEP_MAX_TOKENS,
    timeoutMs,
    label: "sweep",
    reportWarning,
    ...(signal === undefined ? {} : { signal }),
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
  });
  return parseSweepResponse(
    response,
    candidates.map((node) => node.slug),
    canonical.map((node) => node.slug),
    allowDrop,
    reportWarning,
  );
}


/** Narrows unknown JSON values to string-keyed records. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
