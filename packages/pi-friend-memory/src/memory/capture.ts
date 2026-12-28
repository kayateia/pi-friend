/**
 * pi-friend-memory
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { readModelJson } from "./model-json.ts";
import { validateSlug } from "./paths.ts";
import {
  MEMORY_TYPES,
  isQuarantinedMemoryType,
  type MemorySpeaker,
  type MemoryType,
} from "./schema.ts";
import {
  defaultSpeakerTagPatterns,
  findSpeakerTags,
  type CompiledSpeakerTagPattern,
} from "./speaker-tags.ts";

type AgentMessage = Extract<SessionEntry, { type: "message" }>["message"];

/**
 * The types a capture candidate may carry.
 *
 * `dream` is in the schema's vocabulary but is not generated from ordinary
 * conversation, so it is absent here: a candidate that arrives as a dream is
 * quarantined rather than repaired, and the retry prompt offers only these.
 *
 * `experience` is also absent, for a different reason: an experience is what
 * someone was there for, written in their own voice, and a capture pass
 * reading a transcript window is not that someone. It is written by hand
 * through `memory_add`. A candidate typed `experience` is treated as an
 * invalid type and offered the retry — the model mislabelled something that
 * was really a fact.
 */
export const CAPTURE_TYPES: readonly MemoryType[] = MEMORY_TYPES.filter(
  (type) => !isQuarantinedMemoryType(type) && type !== "experience",
);

/** One candidate produced by the auto-capture model. */
export interface CaptureCandidateDraft {
  title: string;
  type: MemoryType;
  body: string;
  speaker: MemorySpeaker[];
  agents?: string[];
  emotionalFlavour?: string;
  tags?: string[];
  links?: string[];
}

/**
 * Thrown when a model's capture reply cannot be parsed at all.
 *
 * The reply is carried on the error because the person reading the warning
 * otherwise has nothing to act on: "must contain a candidates array" says
 * what the parser wanted, not what arrived, and what arrived is the only
 * evidence of whether the prompt, the model or the token budget was at fault.
 * The text is deliberately not folded into `message` — the message is shown in
 * a toast — and is logged by the caller instead.
 */
export class CaptureResponseError extends Error {
  /** Exactly what the model returned, verbatim. */
  readonly response: string;

  constructor(message: string, response: string) {
    super(message);
    this.name = "CaptureResponseError";
    this.response = response;
  }
}

/** What the window's own messages say about who was speaking. */
export interface CaptureSpeakerHint {
  /**
   * Distinct names signing person-authored messages, in the order they first
   * appear. Empty when nothing was signed: the capture then has no grounds for
   * attribution, and the prompt tells the model to omit rather than guess.
   */
  names: string[];
}

/** Builds the user-facing JSON extraction prompt. */
export function buildCapturePrompt(
  transcript: string,
  maxCandidates: number,
  speakerHint?: CaptureSpeakerHint,
): string {
  return [
    `Extract at most ${maxCandidates} durable memory candidates from the transcript below.`,
    ...speakerAttributionLines(speakerHint),
    'Use this JSON shape: {"candidates":[{"title":"string","type":"fact|preference|event|person-note","body":"concise Markdown","speaker":[{"name":"string","confident":true,"note":"optional"}],"agents":["string"],"emotional_flavour":"neutral","tags":[],"links":[]}]}',
    'Links are slugs of existing memories this one relates to, written as a slug (lowercase letters, digits and single hyphens); use an empty list when unsure rather than a title or a path.',
    'Return {"candidates":[]} when nothing durable was learned.',
    "",
    "<transcript>",
    transcript,
    "</transcript>",
  ].join("\n");
}

/**
 * States who was speaking, in the terms the window supports.
 *
 * One name is a fact and is given as one; several names are also a fact, and
 * saying "the current speaker is X" then would attribute the earlier person's
 * words to the later one. Nothing at all is silence: the system prompt already
 * forbids inventing a name, and a guess here would be repeated across every
 * candidate in the batch.
 */
function speakerAttributionLines(hint?: CaptureSpeakerHint): string[] {
  const names = hint?.names ?? [];
  if (names.length === 0) {
    return [];
  }
  if (names.length === 1) {
    return [
      `The human speaker is ${names[0]}; use that concrete attribution name.`,
    ];
  }
  return [
    `More than one person is speaking: ${names.join(", ")}. A name tag marks the speaker of its message and is not part of what was said; attribute each candidate to the person whose message it comes from.`,
  ];
}

/**
 * Custom message types whose text a person wrote.
 *
 * A custom message is either a person speaking through the harness — a
 * structured answer to a question the assistant asked — or the harness speaking
 * on its own behalf: notices, status lines, injected context. Only the first is
 * conversation, and capture reads conversation.
 *
 * The list mirrors `pi-time-awareness`, which keeps the same set to decide what
 * deserves a timestamp. It is not imported: that extension is a separate
 * package, and a memory extension should not fail to load because a sibling is
 * absent. The type names are pi-web's rather than pi's, so this list needs
 * revising whenever pi-web changes its custom message vocabulary.
 */
const PERSON_AUTHORED_CUSTOM_TYPES: ReadonlySet<string> = new Set([
  "pi-web.ask.answers",
]);

/** What one capture window sends, and what it can say about who was speaking. */
export interface CaptureWindow {
  /** The transcript, bounded by `maxChars`. */
  transcript: string;
  /** Distinct names signing the messages that survive that bound. */
  names: string[];
}

/**
 * Serializes recent session entries into a bounded capture transcript.
 *
 * The bound is applied from the end, dropping whole messages rather than
 * cutting one in half: a truncated sentence is worse than an absent one.
 *
 * The names are read from the messages **that remain**, which is why this is one
 * function rather than two. A window can be larger than its own transcript, so a
 * hint gathered from every entry could name someone whose message was dropped —
 * telling the model "more than one person is speaking" about a transcript where
 * only one is.
 */
export function buildCaptureWindow(
  entries: SessionEntry[],
  maxChars = 24_000,
  patterns: readonly CompiledSpeakerTagPattern[] = defaultSpeakerTagPatterns(),
): CaptureWindow {
  const lines: Array<{ text: string; names?: string[] }> = [];
  for (const entry of entries) {
    if (entry.type === "message") {
      const text = formatAgentMessage(entry.message);
      if (!text) {
        continue;
      }
      // Every tag a person wrote is handed to the model: they name speakers,
      // and a message that pastes a conversation carries that conversation's
      // speakers too. Which of them a candidate belongs to is the model's
      // judgement, made with the names in front of it rather than guessed from
      // the form of the text.
      const names =
        entry.message.role === "user"
          ? findSpeakerTags(formatContent(entry.message.content), patterns).map(
              (tag) => tag.name,
            )
          : [];
      lines.push(names.length === 0 ? { text } : { text, names });
    } else if (
      entry.type === "custom_message" &&
      PERSON_AUTHORED_CUSTOM_TYPES.has(entry.customType)
    ) {
      const text = formatContent(entry.content);
      if (text) {
        lines.push({ text: `CUSTOM: ${text}` });
      }
    }
  }

  let firstKept = lines.length;
  let budget = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const cost = lines[index].text.length + (firstKept === lines.length ? 0 : 2);
    if (budget + cost > maxChars) {
      break;
    }
    budget += cost;
    firstKept = index;
  }
  // A single message larger than the whole budget still leaves its tail; an
  // empty transcript would look like a window with nothing in it.
  if (firstKept === lines.length && lines.length > 0) {
    const last = lines[lines.length - 1];
    return {
      transcript: last.text.slice(Math.max(0, last.text.length - maxChars)),
      names: last.names ?? [],
    };
  }

  const kept = lines.slice(firstKept);
  const names: string[] = [];
  const seen = new Set<string>();
  for (const line of kept) {
    for (const name of line.names ?? []) {
      const key = name.toLowerCase();
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      names.push(name);
    }
  }
  return { transcript: kept.map((line) => line.text).join("\n\n"), names };
}

/** Serializes recent session entries into a bounded capture transcript. */
export function serializeCaptureTranscript(
  entries: SessionEntry[],
  maxChars = 24_000,
): string {
  return buildCaptureWindow(entries, maxChars).transcript;
}

/**
 * Returns the index where the most recent `turns` user turns begin.
 *
 * Capture normally resumes from a persisted cursor, which is exact. When the
 * cursor is missing, belongs to another session, or names an entry that is no
 * longer in the branch, reading from the start of the session is the wrong
 * default: it re-sends material that was almost certainly captured already, and
 * the transcript cap then silently keeps only its tail. Taking the most recent
 * turns is what the cursor would have delimited in the normal case, and it
 * bounds the cost of an unknown cursor to one capture cycle.
 *
 * `turns` is counted in user messages rather than in Pi agent runs: the user
 * message is the unit a person would recognise, and a turn with ten tool calls
 * is still one thing that was said.
 */
export function recentTurnStart(
  entries: SessionEntry[],
  turns: number,
): number {
  if (!Number.isInteger(turns) || turns < 1) {
    return 0;
  }
  let seen = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.type === "message" && entry.message.role === "user") {
      seen += 1;
      if (seen >= turns) {
        return index;
      }
    }
  }
  return 0;
}

/**
 * Returns where a capture begins reading, and whether the cursor was usable.
 *
 * A cursor naming an entry in the branch is exact, and the read starts after it.
 * A cursor naming nothing — compacted away, or recorded against a branch that is
 * no longer the leaf — is ambiguous, so the bounded recent-turn window is the
 * fallback. `cursorFound` lets the caller warn about exactly that case without
 * treating a session that has never been captured as an anomaly.
 */
export function captureStartIndex(
  entries: SessionEntry[],
  cursor: string | undefined,
  everyTurns: number,
): { startIndex: number; cursorFound: boolean } {
  if (cursor !== undefined) {
    const index = entries.findIndex((entry) => entry.id === cursor);
    if (index >= 0) {
      return { startIndex: index + 1, cursorFound: true };
    }
  }
  return { startIndex: recentTurnStart(entries, everyTurns), cursorFound: false };
}

/**
 * Parses the capture model's JSON response into validated draft objects.
 *
 * Kept as the simple shape for callers that only want drafts: each refused
 * candidate is reported, and a reply in which nothing survives throws so the
 * caller leaves the capture cursor alone. The capture runner uses
 * `parseCaptureReply` instead, because it wants the refusals as data first.
 */
export function parseCaptureResponse(
  response: string,
  maxCandidates: number,
  speakerHint?: CaptureSpeakerHint,
  reportWarning?: (message: string) => void,
): CaptureCandidateDraft[] {
  const { drafts, refusals } = parseCaptureReply(
    response,
    maxCandidates,
    speakerHint,
    undefined,
    reportWarning,
  );
  for (const refusal of refusals) {
    reportWarning?.(describeCaptureRefusal(refusal));
  }
  // Nothing usable means the window produced nothing at all. Failing here leaves
  // the cursor where it was so the next pass reads the same material instead of
  // dropping it.
  if (refusals.length > 0 && drafts.length === 0) {
    throw new Error(refusals[0]!.reason);
  }
  return drafts;
}

/** One candidate that could not be used, and why. */
export interface CaptureRefusal {
  /** Position in the reply's candidate array, which a type retry keys on. */
  index: number;
  /** The candidate exactly as the model wrote it. */
  candidate: unknown;
  /** The validator's message. */
  reason: string;
  /** Whether an unusable `type` was the reason, which is the one a model can fix alone. */
  invalidType: boolean;
}

/** What one capture reply yielded: usable drafts, and what was refused. */
export interface CaptureParseResult {
  drafts: CaptureCandidateDraft[];
  refusals: CaptureRefusal[];
}

/**
 * Parses a reply candidate by candidate, refusing each one on its own.
 *
 * A model error inside one candidate is information about that candidate, not a
 * reason to discard its neighbours: a batch used to be all-or-nothing, and one
 * invented type cost the whole reply. Refusals come back as data rather than as
 * warnings so the caller can decide — the capture runner hands the invalid-type
 * ones back to the model once before saying anything about them.
 *
 * `typeOverrides` keys a repaired type to the candidate's position in the reply,
 * which is what the retry returns: an array of types, one per refused candidate,
 * in the order the candidates arrived. A candidate whose type was the only fault
 * then parses like any other; one with a different fault is refused again, and
 * that second refusal is the one worth reporting.
 */
export function parseCaptureReply(
  response: string,
  maxCandidates: number,
  speakerHint?: CaptureSpeakerHint,
  typeOverrides?: ReadonlyMap<number, string>,
  reportWarning?: (message: string) => void,
): CaptureParseResult {
  const reading = readModelJson(response, reportWarning);
  const object = reading.object;
  if (!object) {
    throw new CaptureResponseError(
      `Capture response ${reading.problem}.`,
      response,
    );
  }
  if (!Array.isArray(object.candidates)) {
    throw new CaptureResponseError(
      "Capture response must contain a candidates array.",
      response,
    );
  }

  // A generic label is replaced only when exactly one person signed the window:
  // with several names in play there is no safe answer. The label is removed in
  // that case rather than guessed at, and the candidate is kept — an unidentified
  // speaker is a gap in the record, not a reason to lose the memory.
  const soleSpeaker =
    speakerHint?.names.length === 1 ? speakerHint.names[0] : undefined;

  const drafts: CaptureCandidateDraft[] = [];
  const refusals: CaptureRefusal[] = [];
  for (const [index, candidate] of object.candidates
    .slice(0, maxCandidates)
    .entries()) {
    const override = typeOverrides?.get(index);
    const prepared =
      override !== undefined && isRecord(candidate)
        ? { ...candidate, type: override }
        : candidate;
    try {
      const draft = parseCandidate(prepared, soleSpeaker, reportWarning);
      drafts.push({ ...draft, speaker: attributeSpeakers(draft.speaker) });
    } catch (error) {
      refusals.push({
        index,
        candidate,
        reason: describeError(error),
        invalidType: error instanceof CaptureCandidateTypeError,
      });
    }
  }
  // A `dream` is valid vocabulary but quarantined from capture, so it is neither
  // a draft nor a refusal: it was never going to be staged.
  return {
    drafts: drafts.filter((draft) => !isQuarantinedMemoryType(draft.type)),
    refusals,
  };
}

/** Names one refused candidate in a sentence, using its title when it has one. */
export function describeCaptureRefusal(refusal: CaptureRefusal): string {
  return `skipped a capture candidate ${candidateLabel(refusal.candidate)}: ${refusal.reason}`;
}

/**
 * Removes generic labels and folds repeated names into one record.
 *
 * A candidate whose speakers are all generic ends up with an empty list, which
 * is the honest record: nobody identifiable was named. Dropping the candidate
 * instead would lose a durable fact for the absence of a name, and the loss
 * would look like "nothing was worth remembering".
 */
function attributeSpeakers(speakers: MemorySpeaker[]): MemorySpeaker[] {
  const attributed: MemorySpeaker[] = [];
  for (const speaker of speakers) {
    if (isGenericSpeakerName(speaker.name)) {
      continue;
    }
    const existing = attributed.findIndex(
      (candidate) => candidate.name.toLowerCase() === speaker.name.toLowerCase(),
    );
    if (existing < 0) {
      attributed.push(speaker);
      continue;
    }
    // A later confident claim upgrades an uncertain one; otherwise the first
    // spelling and its note stand.
    if (!attributed[existing].confident && speaker.confident) {
      attributed[existing] = { ...attributed[existing], confident: true };
    }
  }
  return attributed;
}

/** Formats one agent message without retaining images or full tool payloads. */
function formatAgentMessage(message: AgentMessage): string | null {
  switch (message.role) {
    case "user": {
      const content = formatContent(message.content);
      return content ? `USER: ${content}` : null;
    }
    case "assistant": {
      // Visible prose only: commentary before a tool call and the reply after
      // it. Tool calls are machinery, and a message that is nothing but calls
      // contributes nothing.
      const parts = message.content.flatMap((block) =>
        block.type === "text" && block.text.trim() !== "" ? [block.text] : [],
      );
      return parts.length > 0 ? `ASSISTANT: ${parts.join("\n")}` : null;
    }
    case "toolResult":
      // Tool output is the bulk of a working transcript and says what the
      // agent read, not what anyone meant. A durable fact learned from a tool
      // reaches capture through the reply that states it; the raw output only
      // crowds the window and competes with the conversation for its budget.
      return null;
    case "system":
      return null;
    default:
      return null;
  }
}

/** Extracts text from Pi content arrays while omitting binary image data. */
function formatContent(content: unknown): string {
  if (typeof content === "string") {
    return content.trim();
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .flatMap((block) => {
      if (
        typeof block === "object" &&
        block !== null &&
        "type" in block &&
        block.type === "text" &&
        "text" in block &&
        typeof block.text === "string"
      ) {
        return [block.text.trim()];
      }
      return [];
    })
    .filter(Boolean)
    .join("\n");
}

/**
 * A candidate whose `type` is not in the capture vocabulary.
 *
 * The one refusal a model can repair without rewriting anything: the content is
 * intact and only the label is wrong, which is why it is a distinct error rather
 * than a message the caller has to pattern-match.
 */
class CaptureCandidateTypeError extends Error {}

/** Names one candidate in a warning, using its title when it has a usable one.
 *
 * The title is often the part that failed to parse, so this reads the raw value
 * rather than a validated draft, and falls back to a marker that says the
 * candidate could not identify itself.
 */
function candidateLabel(value: unknown): string {
  if (isRecord(value) && typeof value.title === "string") {
    const title = value.title.trim();
    if (title !== "") {
      return JSON.stringify(title);
    }
  }
  return "(untitled)";
}

/** Renders a refusal as the one sentence a warning has room for. */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Renders a model-supplied value for an error message.
 *
 * Strings are quoted so a near-miss like `facts` is visibly wrong, and anything
 * else keeps its JSON shape rather than collapsing to "[object Object]".
 */
function describeCaptureValue(value: unknown): string {
  if (typeof value === "string") {
    return `"${value}"`;
  }
  if (value === undefined) {
    return "undefined";
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Parses and validates one candidate object. */
function parseCandidate(
  value: unknown,
  speakerHint: string | undefined,
  reportWarning?: (message: string) => void,
): CaptureCandidateDraft {
  if (!isRecord(value)) {
    throw new Error("Capture candidate must be an object.");
  }
  const title = requireString(value.title, "title");
  const body = requireString(value.body, "body");
  if (!isMemoryType(value.type)) {
    // The value is named, and so is the vocabulary: this message is the feedback
    // a repair round is given, and "invalid type" alone tells it nothing it can
    // act on.
    throw new CaptureCandidateTypeError(
      `Capture candidate has an invalid type ${describeCaptureValue(
        value.type,
      )}; expected one of ${MEMORY_TYPES.join(", ")}.`,
    );
  }
  if (!Array.isArray(value.speaker)) {
    throw new Error("Capture candidate speaker must be an array.");
  }
  const agents = optionalStringArray(value.agents, "agents");
  const tags = optionalStringArray(value.tags, "tags");
  const suppliedLinks = optionalStringArray(value.links, "links");
  // A link is the model's guess at what relates to a memory, and a guess that
  // is not a slug cannot be written: the node schema rejects it, which used to
  // abort the whole capture pass and lose every candidate in it, and to leave
  // the cursor behind so the same window was read again. Dropping the link
  // costs nothing that was ever real.
  const links =
    suppliedLinks === undefined
      ? undefined
      : retainValidLinks(suppliedLinks, title, reportWarning);
  return {
    title,
    type: value.type,
    body,
    speaker: value.speaker.map((speaker, index) => {
      if (!isRecord(speaker)) {
        throw new Error(`Capture speaker ${index} must be an object.`);
      }
      if (typeof speaker.confident !== "boolean") {
        throw new Error(`Capture speaker ${index} confident must be boolean.`);
      }
      return {
        name:
          isGenericSpeakerName(
            requireString(speaker.name, `speaker[${index}].name`),
          ) && speakerHint
            ? speakerHint
            : requireString(speaker.name, `speaker[${index}].name`),
        confident: speaker.confident,
        ...(typeof speaker.note === "string"
          ? { note: speaker.note }
          : {}),
      };
    }),
    ...(agents === undefined ? {} : { agents }),
    ...(value.emotional_flavour === undefined
      ? {}
      : {
          emotionalFlavour: requireString(
            value.emotional_flavour,
            "emotional_flavour",
          ),
        }),
    ...(tags === undefined ? {} : { tags }),
    ...(links === undefined ? {} : { links }),
  };
}

/** Links reported one warning each, so a long list cannot flood the log. */
const MAX_REPORTED_LINKS = 3;

/**
 * Keeps the links that name a real slug, reporting the rest once.
 *
 * A capture candidate's links are invented by a model that is told the shape
 * of the field but not its vocabulary; one it made up must not cost the memory
 * it belongs to.
 */
function retainValidLinks(
  values: string[],
  title: string,
  reportWarning?: (message: string) => void,
): string[] {
  const valid: string[] = [];
  const rejected: string[] = [];
  for (const value of values) {
    try {
      validateSlug(value);
      valid.push(value);
    } catch {
      rejected.push(value);
    }
  }

  if (rejected.length > 0) {
    const shown = rejected
      .slice(0, MAX_REPORTED_LINKS)
      .map((value) => JSON.stringify(value))
      .join(", ");
    const rest =
      rejected.length > MAX_REPORTED_LINKS
        ? ` and ${rejected.length - MAX_REPORTED_LINKS} more`
        : "";
    reportWarning?.(
      `pi-friend auto-capture: dropped ${rejected.length} link${
        rejected.length === 1 ? "" : "s"
      } that ${rejected.length === 1 ? "is" : "are"} not a slug from "${title}": ${shown}${rest}`,
    );
  }

  return valid;
}

/** Requires a non-empty string. */
function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Capture candidate ${field} must be a non-empty string.`);
  }
  return value.trim();
}

/** Parses an optional string array. */
function optionalStringArray(
  value: unknown,
  field: string,
): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === "string")
  ) {
    throw new Error(`Capture candidate ${field} must be a string array.`);
  }
  return value;
}

/** Narrows unknown JSON values to string-keyed records. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Narrows an unknown candidate type to an approved memory type. */
function isMemoryType(value: unknown): value is MemoryType {
  return (
    typeof value === "string" &&
    MEMORY_TYPES.some((type) => type === value)
  );
}

/** Rejects generic role labels masquerading as attribution names. */
function isGenericSpeakerName(name: string): boolean {
  return [
    "user",
    "assistant",
    "system",
    "unknown",
    "the user",
  ].includes(name.trim().toLowerCase());
}
