/**
 * pi-friend-memory
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

import { StringEnum, Type } from "@earendil-works/pi-ai";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionToolContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  MEMORY_TYPES,
  isQuarantinedMemoryType,
  serializeMemoryNode,
} from "../memory/schema.ts";
import { ATTRIBUTION_LABEL, formatAttribution } from "../memory/attribution.ts";
import {
  formatRagDiagnostics,
  type RagRetrievalDiagnostics,
} from "../memory/rag.ts";
import type {
  MemorySource,
  MemoryStatus,
  MemoryType,
  ParsedMemoryNode,
} from "../memory/schema.ts";
import type { MemoryNodeArea } from "../memory/repository.ts";
import type {
  MemoryAddInput,
  MemoryEditInput,
  MemoryNodeService,
} from "../memory/service.ts";
import type {
  MemorySearchOptions,
  MemorySearchResult,
  MemorySearchMode,
} from "../memory/search.ts";
import {
  MAX_LIMIT as MAX_RESULT_LIMIT,
  formatRetrievalExplanation,
} from "../memory/search.ts";
import { resolveDateWindow } from "../memory/date-filter.ts";
import { formatValidationReport, validateMemory } from "../memory/validation.ts";
import { DEFAULT_MEMORY_TOOL_PREFIX } from "../memory/config.ts";

const MEMORY_AREAS = [
  "canonical",
  "staging",
] as const satisfies readonly MemoryNodeArea[];

/**
 * Default body length for a listing, in characters.
 *
 * Chosen from the store's own distribution: at 2000 every dream narrative fits
 * whole (they run 822–1781 before the source list), and only about one memory
 * in twelve is cut at all. A 1000-character clamp cut twelve of the fifteen
 * dream narratives mid-sentence.
 */
const DEFAULT_LIST_BODY_CHARS = 2_000;

/** Upper bound on one listing request, so a typo cannot mean "a million". */
const MAX_LIST_LIMIT = 1_000;

/** Structured details shared by successful and failed memory reads. */
interface MemoryReadDetails {
  slug: string;
  area: MemoryNodeArea;
  type?: MemoryType;
  status?: MemoryStatus;
}

/** One speaker record, described the same way everywhere a tool accepts it. */
const SPEAKER_NAME_DESCRIPTION =
  "A human, plural-system member, or other non-AI entity involved in the exchange. Never an AI agent: those belong in agents.";
const SPEAKER_CONFIDENT_DESCRIPTION =
  "False when you did not hear it first-hand: inferred, uncertain, or relayed in someone else's words. Always give a note saying why; an uncertain attribution with no note may be treated as confident.";
const SPEAKER_NOTE_DESCRIPTION =
  "Attribution context, such as fronting at the time, who relayed it, what was quoted, or why the attribution is uncertain.";
const SPEAKER_ARRAY_DESCRIPTION =
  "Speaker attribution records, ordered by confidence. May be empty when only AI agents were involved, or when no speaker could be identified.";
const AGENTS_DESCRIPTION =
  "Names of the AI agents involved in the exchange, usually including yourself. When an AI's words prompted this memory and no person spoke, leave speaker empty and list the agents here.";
/**
 * Examples shown wherever a tool can set `emotional_flavour`.
 *
 * The field is free text, not an enum, so nothing validates it and the only
 * thing steering it is the vocabulary a caller is shown. Examples rather than a
 * list of permitted values: a word that fits better than these is still allowed.
 */
const EMOTIONAL_FLAVOR_DESCRIPTION =
  "Free-form emotional tone of the memory, not a closed list. Examples: warm, matter-of-fact, playful, frustrated, eager, introspective, nostalgic, anxious, triumphant, venting, curious, vulnerable, prickly, sore, funny. Prefer the specific word when the memory has a tone — 'neutral' is what gets written when nothing is specified.";

/**
 * Types `memory_add` offers.
 *
 * `dream` is written by the dream pass from memories that already exist; a dream
 * typed by hand is a fabricated dream, and capture, merge and staging all refuse
 * one. `memory_edit` still accepts it — unadvertised — so a node that was
 * mis-typed can be corrected, which is the one case where it is an honest value.
 */
const ADDABLE_MEMORY_TYPES = MEMORY_TYPES.filter(
  (type) => !isQuarantinedMemoryType(type),
);

/** Narrows a caller-supplied string to an approved memory type. */
function isMemoryType(value: string): value is MemoryType {
  return (MEMORY_TYPES as readonly string[]).includes(value);
}

/**
 * Builds the origin record a tool writes for a change it makes.
 *
 * The entry id is the user message that began the run: the branch is walked
 * back from the leaf to the first message entry whose role is `user`. A tool
 * called from a session with no such entry — a script, a resumed session whose
 * branch starts mid-run — still records the session, which is a place a reader
 * can open; the entry is the narrowing, not the identity.
 *
 * `ctx` is absent when a tool is invoked outside a session (the tests call
 * `execute` directly), and then no record is written rather than a false one.
 */
function operationSource(
  ctx: ExtensionToolContext | undefined,
  action: MemorySource["action"],
): MemorySource | undefined {
  const sessionId = ctx?.sessionManager?.getSessionId();
  if (sessionId === undefined || sessionId === "") {
    return undefined;
  }
  const entryId = lastUserEntryId(ctx?.sessionManager?.getBranch() ?? []);
  return {
    action,
    sessionId,
    ...(entryId === undefined ? {} : { entryId }),
  };
}

/** The most recent user message on a branch, if there is one. */
function lastUserEntryId(entries: readonly SessionEntry[]): string | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (
      entry?.type === "message" &&
      entry.message.role === "user"
    ) {
      return entry.id;
    }
  }
  return undefined;
}

/** Structured details returned by a successful memory addition. */
interface MemoryAddDetails {
  slug: string;
  path: string;
  type: MemoryType;
  status: MemoryStatus;
}

/** Structured details returned by a successful memory edit. */
interface MemoryEditDetails extends MemoryAddDetails {
  edited: string;
}

/** Structured details returned by a deletion. */
interface MemoryDeleteDetails {
  slug: string;
  /** Area the node left; a deleted memory restores canonical, a drop staged. */
  area: MemoryNodeArea;
  /** Archived copy, readable by hand and restorable by slug. */
  historyPath: string;
}

/** Structured details returned by a restore. */
interface MemoryRestoreDetails {
  slug: string;
  path: string;
  restoredFrom: string;
}

/** Structured details returned by a merge. */
interface MemoryMergeDetails {
  slug: string;
  mergedInto: string;
  removedMemories: string[];
  removedCandidates: string[];
  path: string;
}

/** Structured details returned by promotion of a staging candidate. */
interface MemoryPromoteDetails {
  slug: string;
  merged: boolean;
  mergedInto?: string;
  path: string;
}

/** Structured details returned by a keyword search. */
interface MemorySearchDetails {
  query: string;
  mode: MemorySearchMode;
  count: number;
  results: MemorySearchResult[];
  since?: string;
  until?: string;
}

/** Structured details returned by a memory listing. */
interface MemoryListDetails {
  count: number;
  total: number;
  type?: MemoryType;
  bodyChars: number;
  clamped: number;
  since?: string;
  until?: string;
}

/** Prepends the configured namespace to one complete memory tool name. */
export function formatMemoryToolName(
  prefix: string,
  toolName: string,
): string {
  return `${prefix}${toolName}`;
}

/**
 * Registers the first model-facing memory tools against a session-scoped
 * service. Tool execution remains unavailable until storage initialization
 * succeeds.
 */
/**
 * Registers the retrieval diagnostics command.
 *
 * A command rather than a tool: reading them should cost nothing, and asking a
 * model to recite numbers it already has is both slower and billable. Pi runs
 * the handler locally, and PI WEB surfaces `ctx.ui.notify` output from it, so
 * the report appears where a person is already looking.
 */
export function registerMemoryCommands(
  pi: ExtensionAPI,
  getLastRetrieval: () =>
    | { diagnostics: RagRetrievalDiagnostics; at: string }
    | undefined = () => undefined,
  toolPrefix: string = DEFAULT_MEMORY_TOOL_PREFIX,
  getService: () => MemoryNodeService | undefined = () => undefined,
): void {
  pi.registerCommand(`${toolPrefix}memory-last-rag`, {
    description:
      "Show what pi-friend-memory injected on the last user turn, and why each result ranked where it did",
    handler: async (_args, ctx) => {
      const last = getLastRetrieval();
      ctx.ui.notify(
        last === undefined
          ? "pi-friend-memory: no retrieval has run in this session yet."
          : formatRagDiagnostics(last.diagnostics, last.at),
        "info",
      );
    },
  });

  // A command rather than a tool: checking the store is a diagnostic a person
  // runs, and a model reciting a report it already holds is slower and billable.
  pi.registerCommand(`${toolPrefix}memory-validate`, {
    description:
      "Check every stored memory and history version for schema errors, and the live memories for links that name nothing, naming each one that fails",
    handler: async (_args, ctx) => {
      const service = getService();
      if (!service) {
        ctx.ui.notify(
          "pi-friend memory: storage is unavailable, so there is nothing to check.",
          "error",
        );
        return;
      }

      const report = await validateMemory(service.store);
      ctx.ui.notify(
        formatValidationReport(report),
        report.failures.length === 0 ? "info" : "warning",
      );
    },
  });
}

export function registerMemoryTools(
  pi: ExtensionAPI,
  getService: () => MemoryNodeService | undefined,
  toolPrefix: string = DEFAULT_MEMORY_TOOL_PREFIX,
  getLastRetrieval: () =>
    | { diagnostics: RagRetrievalDiagnostics; at: string }
    | undefined = () => undefined,
): void {
  // Tool descriptions refer to each other, so resolve prefixed names once.
  const toolName = (suffix: string): string =>
    formatMemoryToolName(toolPrefix, suffix);

  pi.registerTool({
    name: toolName("memory_last_rag"),
    label: "Memory Last Retrieval",
    description: [
      "Report what this extension injected into the prompt on the last user turn, and why each result ranked where it did.",
      "Shows the cleaned query, the mode used (and any fallback), and per result: its keyword score and the points each field contributed, its semantic similarity, both ranks, the final fused score, and whether it was injected.",
      "Use it to explain an injection, or to judge whether a weighting is too strong.",
    ].join("\n"),
    parameters: Type.Object({}),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async execute(): Promise<AgentToolResult<{ recorded: boolean }>> {
      const last = getLastRetrieval();
      if (last === undefined) {
        return {
          content: [
            {
              type: "text",
              text: "No pi-friend-memory retrieval has run in this session yet.",
            },
          ],
          details: { recorded: false },
        };
      }
      return {
        content: [
          {
            type: "text",
            text: formatRagDiagnostics(last.diagnostics, last.at),
          },
        ],
        details: { recorded: true },
      };
    },
  });

  pi.registerTool({
    name: toolName("memory_add"),
    label: "Memory Add",
    description: [
      "Create one canonical memory node about a single topic.",
      "Use this when someone asks you to remember something or when a durable preference, fact, event, relational detail, or experience should persist.",
      "Provide speaker attribution for the humans and other non-AI participants who supplied the information — attribution is part of what the memory claims, not decoration. AI agents belong in agents, not speaker.",
      "The slug is derived from the title unless an explicit slug is supplied. It is permanent: no tool renames a memory, and an explicit slug that is already taken is an error rather than a new memory.",
    ].join("\n"),
    parameters: Type.Object({
      title: Type.String({
        description: "Short human-readable title for this single memory.",
      }),
      body: Type.String({
        description:
          "The memory itself: one coherent fact, a few hundred characters (aim for ≤ 600). A body that has to say two unrelated things is two memories.",
      }),
      type: StringEnum(ADDABLE_MEMORY_TYPES, {
        description:
          "Semantic category for the memory. Use `experience` for a moment you were there for: write it from inside as a scene — who was there, what happened, what it meant, what it changed in you, how it felt.",
      }),
      speaker: Type.Array(
        Type.Object({
          name: Type.String({
            description: SPEAKER_NAME_DESCRIPTION,
          }),
          confident: Type.Boolean({
            description: SPEAKER_CONFIDENT_DESCRIPTION,
          }),
          note: Type.Optional(
            Type.String({
              description: SPEAKER_NOTE_DESCRIPTION,
            }),
          ),
        }),
        {
          description: SPEAKER_ARRAY_DESCRIPTION,
        },
      ),
      slug: Type.Optional(
        Type.String({
          description: "Optional explicit lowercase hyphenated slug.",
        }),
      ),
      agents: Type.Optional(
        Type.Array(Type.String(), {
          description: AGENTS_DESCRIPTION,
        }),
      ),
      emotional_flavour: Type.Optional(
        Type.String({
          description: EMOTIONAL_FLAVOR_DESCRIPTION,
        }),
      ),
      tags: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Short keywords someone would search for; a handful beats a paragraph.",
        }),
      ),
      links: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "JSON array of other memories' slugs, indicating memories related to this one. Each must name an existing memory.",
        }),
      ),
      open_thread: Type.Optional(
        Type.String({
          description:
            "For an experience: the thread the moment left open, in one sentence — what a later self could pick up. Omit when nothing was left hanging.",
        }),
      ),
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async execute(
      _toolCallId,
      params,
      _signal,
      _onUpdate,
      ctx,
    ): Promise<AgentToolResult<MemoryAddDetails>> {
      const service = requireService(getService);
      const origin = operationSource(ctx, "add");
      const input: MemoryAddInput = {
        title: params.title,
        type: params.type,
        body: params.body,
        speaker: params.speaker,
        slug: params.slug,
        agents: params.agents,
        emotionalFlavour: params.emotional_flavour,
        tags: params.tags,
        links: params.links,
        openThread: params.open_thread,
        ...(origin === undefined ? {} : { origin }),
      };
      const node = await service.add(input);
      const relativePath = `nodes/${node.slug}.md`;

      return {
        content: [
          {
            type: "text",
            text:
              `Created memory "${node.slug}" (${node.frontMatter.type}).\n` +
              `Path: ${relativePath}\n` +
              `Title: ${node.frontMatter.title}`,
          },
        ],
        details: {
          slug: node.slug,
          path: relativePath,
          type: node.frontMatter.type,
          status: node.frontMatter.status,
        },
      };
    },
  });

  pi.registerTool({
    name: toolName("memory_delete"),
    label: "Memory Delete",
    description: [
      "Move one memory node or staging candidate into history without hard-deleting it.",
      "The match may be an exact slug or a case-insensitive substring of its title, tags, or body; both canonical memories and staging candidates are searched.",
      "Ambiguous matches are rejected, and the error names each one as a memory or a candidate.",
      "A memory is copied to history/deleted/<slug>.md before it leaves nodes/; a candidate is copied to history/dropped/<slug>.md before it leaves staging/, the same entry a sweep's drop decision writes.",
      `Use ${toolName("memory_restore")} with the slug to undo the deletion: a memory returns to nodes/, a candidate to staging/.`,
    ].join("\n"),
    parameters: Type.Object({
      match: Type.String({
        description: "Exact slug or uniquely identifying substring.",
      }),
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    async execute(
      _toolCallId,
      params,
    ): Promise<AgentToolResult<MemoryDeleteDetails>> {
      const service = requireService(getService);
      const result = await service.delete(params.match);

      return {
        content: [
          {
            type: "text",
            text:
              result.area === "staging"
                ? `Dropped candidate "${result.slug}" to ${result.historyPath}.\n` +
                  `Use ${toolName("memory_restore")} with the slug to return it to staging, where the next sweep will consider it again.`
                : `Moved memory "${result.slug}" to ${result.historyPath}.\n` +
                  `Use ${toolName("memory_restore")} with the slug to undo the deletion while the history entry is retained.`,
          },
        ],
        details: {
          slug: result.slug,
          area: result.area,
          historyPath: result.historyPath,
        },
      };
    },
  });

  pi.registerTool({
    name: toolName("memory_restore"),
    label: "Memory Restore",
    description: [
      `Restore a deleted memory node from its entry under history/deleted, by slug.`,
      "A live node with the same slug is replaced, and its text is stored under history/edited first.",
      "The history entry is removed once the node is back, so a second restore reports that nothing is left to restore.",
    ].join("\n"),
    parameters: Type.Object({
      slug: Type.String({
        description: `Slug of the memory to restore from history.`,
      }),
      timestamp: Type.Optional(
        Type.String({
          description:
            "Version to restore, as listed under history/<kind>/<slug>/. Ignored for deletions; omit to take the deleted entry, or the newest stored version when there is none.",
        }),
      ),
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async execute(
      _toolCallId,
      params,
    ): Promise<AgentToolResult<MemoryRestoreDetails>> {
      const service = requireService(getService);
      const result = await service.restore(params.slug, params.timestamp);

      const lines = [
        result.restoredTo === "staging"
          ? `Restored dropped candidate "${result.slug}" into staging/${result.slug}.md; the next sweep will consider it again.`
          : result.replaced
            ? `Restored memory "${result.slug}" from ${result.restoredFrom}, replacing the live node of the same name (its text was archived under history/edited).`
            : `Restored memory "${result.slug}" from ${result.restoredFrom} into nodes/${result.slug}.md.`,
      ];
      if (result.removedChildren.length > 0) {
        lines.push(
          `Removed split children: ${result.removedChildren.join(", ")}.`,
        );
      }
      if (result.missingChildren.length > 0) {
        lines.push(
          `Split children already absent: ${result.missingChildren.join(", ")}.`,
        );
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: {
          slug: result.slug,
          path: `nodes/${result.slug}.md`,
          restoredFrom: result.restoredFrom,
        },
      };
    },
  });

  pi.registerTool({
    name: toolName("memory_merge"),
    label: "Memory Merge",
    description: [
      "Merge one or more memories into a target memory, in a single operation.",
      "Sources may be canonical memories or staging candidates; the target must be canonical. Every source is",
      "archived under history/merged/ before it is removed, so the merge can be undone.",
      "The merged body is written by the merge model from all sources at once. Supply `body` only when you",
      "have already decided the exact wording — the sources are then merged without a rewrite, and no conflict",
      "note is recorded, so say what you mean in the text itself.",
      "Corrections and superseded facts are not conflicts: newer information simply replaces older.",
    ].join("\n"),
    parameters: Type.Object({
      target: Type.String({
        description: "Canonical memory slug to merge into.",
      }),
      sources: Type.Array(
        Type.String({
          description: "Memory or staging candidate slug to merge from.",
        }),
        {
          minItems: 1,
          description: "One or more memories to merge into the target.",
        },
      ),
      body: Type.Optional(
        Type.String({
          description:
            "Replacement body text. Omit to have the merge model write it from the sources.",
        }),
      ),
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    async execute(
      _toolCallId,
      params,
      _signal,
      _onUpdate,
      ctx,
    ): Promise<AgentToolResult<MemoryMergeDetails>> {
      const service = requireService(getService);
      const origin = operationSource(ctx, "merge");
      const result = await service.mergeCandidates(params.target, params.sources, {
        ...(params.body === undefined ? {} : { body: params.body }),
        ...(origin === undefined ? {} : { origin }),
      });

      const removed = [
        ...result.removedMemories.map((slug) => `"${slug}"`),
        ...result.removedCandidates.map((slug) => `"${slug}" (candidate)`),
      ];
      const lines = [
        `Merged ${removed.join(", ")} into "${result.mergedInto}".`,
      ];
      if (!result.bodySupplied && !result.rewritten) {
        lines.push(
          "The merge writer failed, so the bodies were appended instead; see pi-friend.log.",
        );
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: {
          slug: result.node.slug,
          mergedInto: result.mergedInto,
          removedMemories: result.removedMemories,
          removedCandidates: result.removedCandidates,
          path: `nodes/${result.node.slug}.md`,
        },
      };
    },
  });

  pi.registerTool({
    name: toolName("memory_promote"),
    label: "Memory Promote",
    description: [
      "Promote one auto-captured candidate from staging into canonical memory.",
      "Near-duplicates are merged into an existing active node: the merged body is written by the merge model, while tags, links and speakers are unioned by the code.",
      `Use ${toolName("memory_search")} to find staging candidates when their slug is not already known.`,
    ].join("\n"),
    parameters: Type.Object({
      slug: Type.String({
        description: "Staging candidate slug to promote.",
      }),
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async execute(
      _toolCallId,
      params,
    ): Promise<AgentToolResult<MemoryPromoteDetails>> {
      const service = requireService(getService);
      const result = await service.promoteCandidate(params.slug);

      return {
        content: [
          {
            type: "text",
            text: result.merged
              ? `Merged staging candidate "${params.slug}" into canonical memory "${result.mergedInto}".${
                  result.rewritten === false
                    ? " The merge writer failed, so the bodies were appended instead; see pi-friend.log."
                    : ""
                }`
              : `Promoted staging candidate "${params.slug}" into canonical memory.`,
          },
        ],
        details: {
          slug: result.node.slug,
          merged: result.merged,
          ...(result.mergedInto === undefined
            ? {}
            : { mergedInto: result.mergedInto }),
          path: `nodes/${result.node.slug}.md`,
        },
      };
    },
  });

  pi.registerTool({
    name: toolName("memory_edit"),
    label: "Memory Edit",
    description: [
      "Edit one canonical memory node by slug.",
      "Bumps `last_used`; bumps `edited` only when the memory's `title`, `speaker`, `body`, or `open_thread` changes.",
      "Supply only the fields that should change, replacing the previous value of each supplied field.",
    ].join("\n"),
    parameters: Type.Object({
      slug: Type.String({
        description: "Canonical memory slug to edit.",
      }),
      title: Type.Optional(
        Type.String({
          description: "Replacement short title. The slug does not change.",
        }),
      ),
      // Deliberately a free string with the four ordinary values in its
      // description rather than a five-value enum: `dream` is accepted, for
      // correcting a node that was mis-typed, but it must not be advertised.
      // The handler validates, because one schema serves both jobs here.
      type: Type.Optional(
        Type.String({
          description:
            "Replacement semantic category: `fact`, `preference`, `event`, `person-note`, or `experience`.",
        }),
      ),
      body: Type.Optional(
        Type.String({
          description:
            "The complete replacement body; it replaces the whole body rather than appending to it.",
        }),
      ),
      speaker: Type.Optional(
        Type.Array(
          Type.Object({
            name: Type.String({
              description: SPEAKER_NAME_DESCRIPTION,
            }),
            confident: Type.Boolean({
              description: SPEAKER_CONFIDENT_DESCRIPTION,
            }),
            note: Type.Optional(
              Type.String({ description: SPEAKER_NOTE_DESCRIPTION }),
            ),
          }),
          { description: SPEAKER_ARRAY_DESCRIPTION },
        ),
      ),
      agents: Type.Optional(
        Type.Array(Type.String(), { description: AGENTS_DESCRIPTION }),
      ),
      emotional_flavour: Type.Optional(
        Type.String({ description: EMOTIONAL_FLAVOR_DESCRIPTION }),
      ),
      tags: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Short keywords someone would search for; a handful beats a paragraph.",
        }),
      ),
      links: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "JSON array of other memories' slugs, indicating memories related to this one. Each must name an existing memory.",
        }),
      ),
      open_thread: Type.Optional(
        Type.String({
          description:
            "Replacement open thread for an experience; an empty string clears it.",
        }),
      ),
      reason: Type.Optional(
        Type.String({
          description:
            "Short reason, recorded in the history entry for the version being replaced.",
        }),
      ),
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async execute(
      _toolCallId,
      params,
      _signal,
      _onUpdate,
      ctx,
    ): Promise<AgentToolResult<MemoryEditDetails>> {
      const service = requireService(getService);
      // The parameter is a free string so `dream` can stay accepted without
      // being advertised; this is where the value is actually checked.
      if (params.type !== undefined && !isMemoryType(params.type)) {
        throw new Error(
          `Unknown memory type "${params.type}"; expected one of fact, preference, event, person-note, experience.`,
        );
      }
      // The origin is written only if this edit turns out to be substantive;
      // the service decides, because that is where the comparison lives.
      const origin = operationSource(ctx, "edit");
      const input: MemoryEditInput = {
        title: params.title,
        type: params.type,
        body: params.body,
        speaker: params.speaker,
        agents: params.agents,
        emotionalFlavour: params.emotional_flavour,
        tags: params.tags,
        links: params.links,
        openThread: params.open_thread,
        reason: params.reason,
        ...(origin === undefined ? {} : { origin }),
      };
      const node = await service.edit(params.slug, input);
      const relativePath = `nodes/${node.slug}.md`;
      const edited = node.frontMatter.edited ?? "";
      // `edited` is absent until something substantive changes, so a bare
      // timestamp here would print "at ." on the common metadata-only edit.
      // Say what the date is rather than that this call set it: the handler
      // cannot tell without a second read, and the date is the useful half.
      const editedNote =
        edited === ""
          ? "No substantive change (title, speaker, body and open_thread are unchanged), so `edited` is unset."
          : `Content last changed: ${edited}.`;

      return {
        content: [
          {
            type: "text",
            text: `Updated memory "${node.slug}".\n${editedNote}\nPath: ${relativePath}`,
          },
        ],
        details: {
          slug: node.slug,
          path: relativePath,
          type: node.frontMatter.type,
          status: node.frontMatter.status,
          edited,
        },
      };
    },
  });

  pi.registerTool({
    name: toolName("memory_read"),
    label: "Memory Read",
    description: [
      "Read one memory node by slug.",
      "Canonical nodes are read by default; a staging candidate can be requested explicitly with area: \"staging\".",
      "Returns the complete serialized Markdown node with front matter and body.",
    ].join("\n"),
    parameters: Type.Object({
      slug: Type.String({
        description: "Lowercase hyphenated memory slug.",
      }),
      area: Type.Optional(
        StringEnum(MEMORY_AREAS, {
          description: "Node lifecycle area. Default: canonical.",
        }),
      ),
    }),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async execute(
      _toolCallId,
      params,
    ): Promise<AgentToolResult<MemoryReadDetails>> {
      const service = requireService(getService);
      const area = params.area ?? "canonical";
      const node = await service.read(params.slug, area);
      if (node === null) {
        return {
          content: [
            {
              type: "text",
              text: `No ${area} memory found for "${params.slug}".`,
            },
          ],
          isError: true,
          details: {
            slug: params.slug,
            area,
          },
        };
      }

      // A read is a use: the node was fetched to be looked at. Candidates and
      // history are not, and recordUse ignores both by reading the live area.
      if (area === "canonical") {
        await service.recordUse([node.slug]);
      }

      return {
        content: [
          {
            type: "text",
            text: serializeMemoryNode(node),
          },
        ],
        details: {
          slug: node.slug,
          area,
          type: node.frontMatter.type,
          status: node.frontMatter.status,
        },
      };
    },
  });

  pi.registerTool({
    name: toolName("memory_search"),
    label: "Memory Search",
    description: [
      "Search memory and indexed Markdown. The two corpora are different kinds of thing, not two folders.",
      "corpus memory: canonical nodes, which are memories I decided to keep, plus staging candidates, which are unverified proposals that appear in results labelled as candidates. This is the material automatic recall can inject into a prompt.",
      "corpus documents: imported Markdown (notes, journals, workspace files) and ordinary documents in the tree. Searchable, and never injected automatically — context, not memory.",
      "corpus all (default): both, ranked together.",
      "Exact slug and title matches rank above tag and body matches. Semantic mode uses embeddings; hybrid mode fuses keyword and semantic ranks.",
      "For browsing memories without a query, use memory_list: this tool always ranks results for a query.",
      "Use type to restrict results to one memory-node category; it implies the memory corpus.",
      "since and until keep only entries modified inside that window. They apply to memories only — a document's date is its file modification time, which a backlink or a touch can move without the content changing.",
      "A date without a time means that calendar day in the server's local timezone, inclusive at both ends.",
    ].join("\n"),
    parameters: Type.Object({
      query: Type.String({
        description: "Words, slug, title, tag, or phrase to find.",
      }),
      since: Type.Optional(
        Type.String({
          description:
            "Only entries modified on or after this date. YYYY-MM-DD means the start of that local calendar day; a timestamp such as 2026-11-08T09:00:00Z means that exact instant. Implies corpus memory.",
        }),
      ),
      until: Type.Optional(
        Type.String({
          description:
            "Only entries modified on or before this date, inclusive. YYYY-MM-DD covers the whole local calendar day. Implies corpus memory.",
        }),
      ),
      mode: Type.Optional(
        StringEnum(["keyword", "semantic", "hybrid"] as const, {
          description:
            "Search mode. Omitted means memory.search.default_mode (hybrid unless configured otherwise); falls back to keyword with a note when embeddings are unavailable.",
        }),
      ),
      type: Type.Optional(
        StringEnum(MEMORY_TYPES, {
          description:
            "Restrict results to one memory-node type. Implies corpus memory.",
        }),
      ),
      corpus: Type.Optional(
        StringEnum(["all", "memory", "documents"] as const, {
          description:
            "Which part of the index to search. memory: canonical nodes (remembered) and staging candidates (unverified proposals) — what recall can inject. documents: imported and ordinary Markdown — context, never injected. all (default): both.",
        }),
      ),
      limit: Type.Optional(
        Type.Number({
          description: `Maximum results, from 1 to ${MAX_RESULT_LIMIT}. Default: 5.`,
        }),
      ),
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async execute(
      _toolCallId,
      params,
    ): Promise<AgentToolResult<MemorySearchDetails>> {
      const service = requireService(getService);
      const configuredMode = service.store.config.search.defaultMode;
      const requestedMode = params.mode;
      // A call that named a mode gets exactly what it asked for, including the
      // failure. A call that inherited the configured default degrades to
      // keyword when embeddings are unavailable, so a configuration mistake
      // cannot make the tool look broken.
      const degradeDefault =
        requestedMode === undefined &&
        configuredMode !== "keyword" &&
        !service.canSearchSemantically;
      const mode = degradeDefault ? "keyword" : requestedMode;
      if (params.type !== undefined && params.corpus === "documents") {
        throw new Error(
          "type filters memory nodes, so it cannot be combined with corpus \"documents\".",
        );
      }

      const hasDateFilter =
        params.since !== undefined || params.until !== undefined;
      if (
        hasDateFilter &&
        params.corpus !== undefined &&
        params.corpus !== "memory"
      ) {
        throw new Error(
          `Date filters apply to memories only, because a document's date is its file modification time; they cannot be combined with corpus "${params.corpus}". Use corpus memory, or drop the date filter.`,
        );
      }
      // Throws on an unreadable or inverted window; an empty answer would look
      // like a fact about the store rather than a mistake in the question.
      const window = resolveDateWindow(params.since, params.until);
      const corpus = hasDateFilter ? "memory" : params.corpus;

      const searchOptions: MemorySearchOptions = {
        query: params.query,
        mode,
        type: params.type,
        corpus,
        limit: params.limit,
        ...window,
      };
      const results = await service.search(searchOptions);
      // Every row the tool hands back counts as a use. Candidates and imported
      // documents carry no counters, and recordUse skips both.
      await service.recordUse(
        results.flatMap((result) =>
          result.kind === "node" && result.slug !== undefined
            ? [result.slug]
            : [],
        ),
      );
      const text = formatSearchResults(params.query, results);
      const notes = [
        degradeDefault
          ? `(memory.search.default_mode is "${configuredMode}" but no embedding provider is available; searched with keyword.)`
          : "",
        corpusNote(hasDateFilter, params.corpus),
        limitNote(params.limit),
      ].filter(Boolean);

      return {
        content: [
          {
            type: "text",
            text: `${notes.map((note) => `${note}\n\n`).join("")}${text}`,
          },
        ],
        details: {
          query: params.query,
          mode: mode ?? configuredMode,
          count: results.length,
          results,
          ...window,
        },
      };
    },
  });

  pi.registerTool({
    name: toolName("memory_list"),
    label: "Memory List",
    description: [
      "List memories in this store, newest first, without ranking or searching. Use it to survey what is remembered: which memories repeat each other, what was recorded across a range of days, or what the dreams have been.",
      "Canonical memories only. Staging candidates, imported documents and history are not listed.",
      "Dreams are excluded by default, because a dream is synthesized from memories rather than being one; name type \"dream\" to read them back.",
      "Each block shows the slug, title, type, who it is attributed to, modified date and the body, clamped so one long memory cannot crowd out the rest. The header says how many bodies were cut.",
      "With no date window and no limit it lists everything. That is deliberate and expensive: pass limit or since to keep a scan small.",
    ].join("\n"),
    parameters: Type.Object({
      since: Type.Optional(
        Type.String({
          description:
            "Only memories modified on or after this date. YYYY-MM-DD means the start of that local calendar day; a timestamp such as 2026-11-08T09:00:00Z means that exact instant.",
        }),
      ),
      until: Type.Optional(
        Type.String({
          description:
            "Only memories modified on or before this date, inclusive. YYYY-MM-DD covers the whole local calendar day.",
        }),
      ),
      type: Type.Optional(
        StringEnum(MEMORY_TYPES, {
          description:
            "One memory type: fact, preference, event, person-note, experience, or dream. Default: every type except quarantined ones (currently dream, which holds synthesized dream narratives). Name dream explicitly to list dreams.",
        }),
      ),
      body_chars: Type.Optional(
        Type.Number({
          description:
            "Characters of each body to print before a visible ellipsis. 0 prints whole bodies. Default: 2000, which fits every dream narrative whole and most memories.",
        }),
      ),
      limit: Type.Optional(
        Type.Number({
          description:
            "Maximum memories to print, from 1 to 1000. Default: no limit — every matching memory.",
        }),
      ),
    }),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async execute(
      _toolCallId,
      params,
    ): Promise<AgentToolResult<MemoryListDetails>> {
      const service = requireService(getService);
      const bodyChars = params.body_chars ?? DEFAULT_LIST_BODY_CHARS;
      if (!Number.isInteger(bodyChars) || bodyChars < 0) {
        throw new Error(
          "body_chars must be a whole number of 0 or more; 0 prints whole bodies.",
        );
      }
      if (
        params.limit !== undefined &&
        (!Number.isInteger(params.limit) ||
          params.limit < 1 ||
          params.limit > MAX_LIST_LIMIT)
      ) {
        throw new Error(
          `limit must be a whole number from 1 to ${MAX_LIST_LIMIT}.`,
        );
      }
      // Throws on an unreadable or inverted window, like memory_search: an
      // empty answer would look like a fact about the store rather than a
      // mistake in the question.
      const window = resolveDateWindow(params.since, params.until);
      const nodes = await service.listCanonicalNodes();
      const matching = nodes
        .filter((node) =>
          params.type === undefined
            ? !isQuarantinedMemoryType(node.frontMatter.type)
            : node.frontMatter.type === params.type,
        )
        .filter((node) => {
          const modified = memoryModifiedAt(node);
          if (window.since !== undefined && modified < window.since) {
            return false;
          }
          if (window.until !== undefined && modified > window.until) {
            return false;
          }
          return true;
        })
        .sort(compareByModifiedDescending);
      const printed =
        params.limit === undefined
          ? matching
          : matching.slice(0, params.limit);
      const blocks = printed.map((node) => formatListBlock(node, bodyChars));
      const clamped = blocks.filter((block) => block.clamped).length;
      const header = formatListHeader({
        printed: printed.length,
        total: matching.length,
        type: params.type,
        since: params.since,
        until: params.until,
        bodyChars,
        clamped,
      });
      return {
        content: [
          {
            type: "text",
            text:
              printed.length === 0
                ? header
                : `${header}\n\n${blocks.map((block) => block.text).join("\n\n---\n\n")}`,
          },
        ],
        details: {
          count: printed.length,
          total: matching.length,
          ...(params.type === undefined ? {} : { type: params.type }),
          bodyChars,
          clamped,
          ...window,
        },
      };
    },
  });
}

/**
 * Says that a date filter narrowed the corpus on its own.
 *
 * The default corpus is `all`, so a date-filtered call that did not name a
 * corpus is answered from memories alone — which is the right answer, and not
 * one the caller should have to infer from the results.
 */
function corpusNote(
  hasDateFilter: boolean,
  requestedCorpus: string | undefined,
): string {
  return hasDateFilter && requestedCorpus === undefined
    ? "(Date filters apply to memories, so the corpus is memory; documents are dated by file modification time.)"
    : "";
}

/** Says when a request asked for more results than the tool will return. */
function limitNote(limit: number | undefined): string {
  if (limit === undefined || limit <= MAX_RESULT_LIMIT) {
    return "";
  }
  return `(Showing ${MAX_RESULT_LIMIT} of the ${Math.floor(limit)} requested; the maximum is ${MAX_RESULT_LIMIT}.)`;
}

/** Formats one result block for the model-facing tool response. */
function formatResultBlock(
  result: MemorySearchResult,
  index: number,
): string {
  const heading = result.title ?? result.slug ?? result.relativePath;
  const metadata = [
    `kind: ${result.kind}`,
    result.type === undefined ? "" : `type: ${result.type}`,
    result.status === undefined ? "" : `status: ${result.status}`,
    result.modifiedAt === undefined ? "" : `modified: ${result.modifiedAt}`,
    result.provenance ?? "",
    result.schemaError === undefined ? "" : "schema warning",
  ]
    .filter(Boolean)
    .join(" · ");

  const attribution = formatAttribution(result.speaker);
  return [
    `### ${index + 1}. ${heading}`,
    `Path: ${result.relativePath}`,
    metadata,
    attribution === undefined ? "" : `${ATTRIBUTION_LABEL}: ${attribution}`,
    result.tags.length === 0 ? "" : `tags: ${result.tags.join(", ")}`,
    result.links.length === 0 ? "" : `links: ${result.links.join(", ")}`,
    formatRetrievalExplanation(result),
    result.snippet,
  ]
    .filter(Boolean)
    .join("\n");
}

/** Formats ranked search results for the model-facing tool response. */
function formatSearchResults(
  query: string,
  results: MemorySearchResult[],
): string {
  if (results.length === 0) {
    return `No memories found for "${query}".`;
  }

  const blocks = results.map((result, index) => formatResultBlock(result, index));

  return `Found ${results.length} result${results.length === 1 ? "" : "s"} for "${query}".\n\n${blocks.join("\n\n---\n\n")}`;
}

/** The date a memory is listed and filtered by: `edited` when present. */
function memoryModifiedAt(node: ParsedMemoryNode): string {
  return node.frontMatter.edited ?? node.frontMatter.created;
}

/** Newest first, with the slug as a stable tie-break between equal dates. */
function compareByModifiedDescending(
  left: ParsedMemoryNode,
  right: ParsedMemoryNode,
): number {
  const leftAt = memoryModifiedAt(left);
  const rightAt = memoryModifiedAt(right);
  if (leftAt !== rightAt) {
    return leftAt < rightAt ? 1 : -1;
  }
  return left.slug.localeCompare(right.slug);
}

/**
 * Cuts a body at a character budget, appending a visible ellipsis.
 *
 * Counted in code points rather than UTF-16 units, so the cut cannot land
 * inside an emoji, and the ellipsis is added after the budget so a reader can
 * always tell a cut body from one that happened to end where the budget ran
 * out. A budget of 0 means the whole body.
 */
function clampMemoryBody(
  body: string,
  maxChars: number,
): { text: string; clamped: boolean } {
  const trimmed = body.trim();
  if (maxChars === 0) {
    return { text: trimmed, clamped: false };
  }
  const points = [...trimmed];
  if (points.length <= maxChars) {
    return { text: trimmed, clamped: false };
  }
  return { text: `${points.slice(0, maxChars).join("")}…`, clamped: true };
}

/** Formats one memory block for a listing. */
function formatListBlock(
  node: ParsedMemoryNode,
  bodyChars: number,
): { text: string; clamped: boolean } {
  const front = node.frontMatter;
  // The title leads: a slug is capped by the store's own rules and can end
  // mid-word, which reads as a broken identifier when it is the heading. The
  // slug stays on its own line because every other tool takes one.
  const metadata = [`type: ${front.type}`];
  if (front.status !== "active") {
    metadata.push(`status: ${front.status}`);
  }
  // The date is labelled for what it is: `created` until something substantive
  // has changed the memory, `modified` afterwards.
  metadata.push(
    `${front.edited === undefined ? "created" : "modified"}: ${memoryModifiedAt(node)}`,
  );
  const lines = [
    `### ${front.title}`,
    `slug: ${node.slug}`,
    metadata.join(" · "),
    ...(front.tags.length === 0 ? [] : [`tags: ${front.tags.join(", ")}`]),
    ...(front.links.length === 0 ? [] : [`links: ${front.links.join(", ")}`]),
  ];
  // A dream's speaker is the `pi-friend` stub that says "synthesized dream";
  // the model that wrote it is the interesting attribution, and it lives in
  // `agents`. Printing the stub would read as if a person had said it.
  if (front.type === "dream") {
    if (front.agents.length > 0) {
      lines.push(`agents: ${front.agents.join(", ")}`);
    }
  } else {
    const heardFrom = formatAttribution(front.speaker);
    if (heardFrom !== undefined) {
      lines.push(`${ATTRIBUTION_LABEL}: ${heardFrom}`);
    }
  }
  const body = clampMemoryBody(node.body, bodyChars);
  lines.push("", body.text);
  return { text: lines.join("\n"), clamped: body.clamped };
}

/**
 * The header for a listing: what was selected, how much of it is shown, and
 * whether any body was cut.
 *
 * The clamp count is stated because a listing is often read as if it were the
 * whole memory; a reader who cannot see the cut cannot know to ask for more.
 */
function formatListHeader(input: {
  printed: number;
  total: number;
  type: MemoryType | undefined;
  since: string | undefined;
  until: string | undefined;
  bodyChars: number;
  clamped: number;
}): string {
  const scope = [
    input.type === undefined ? "dreams excluded" : `type: ${input.type}`,
    input.since === undefined ? "" : `since ${input.since}`,
    input.until === undefined ? "" : `until ${input.until}`,
  ]
    .filter(Boolean)
    .join("; ");
  if (input.total === 0) {
    return `No memories match (${scope}).`;
  }
  const header = [
    `${input.total} memor${input.total === 1 ? "y" : "ies"} (${scope}), newest first.`,
  ];
  if (input.printed < input.total) {
    header.push(`Showing ${input.printed} of ${input.total}.`);
  }
  if (input.clamped > 0) {
    // One cut body reads better as a sentence than as a ratio of one to one,
    // which looks like a mistake in the counting.
    const cut = input.bodyChars;
    header.push(
      input.printed === 1
        ? `The printed body was cut at ${cut} characters; pass body_chars: 0 for the whole body.`
        : `${input.clamped} of the ${input.printed} printed bodies ${input.clamped === 1 ? "was" : "were"} cut at ${cut} characters; pass body_chars: 0 for whole bodies.`,
    );
  }
  return header.join(" ");
}

/** Resolves the service or reports that storage initialization failed. */
function requireService(
  getService: () => MemoryNodeService | undefined,
): MemoryNodeService {
  const service = getService();
  if (!service) {
    throw new Error(
      "pi-friend memory storage is unavailable; check the initialization error.",
    );
  }
  return service;
}
