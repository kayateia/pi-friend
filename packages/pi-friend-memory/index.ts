/**
 * pi-friend-memory
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { registerHookLogging } from "./src/debug/hook-log.ts";
import {
  debugLog,
  formatErrorChain,
  isDebugEnabled,
  logError,
  logNotice,
  resolveDebugLogPath,
} from "./src/debug/log.ts";
import {
  DEFAULT_MEMORY_TOOL_PREFIX,
  defaultLivedInjectionConfig,
  defaultRagInjectionConfig,
  defaultRecencyInjectionConfig,
  loadMemoryConfig,
  type LivedInjectionConfig,
  type RecencyInjectionConfig,
} from "./src/memory/config.ts";
import {
  defaultAutoCaptureConfig,
  type AutoCaptureConfig,
  defaultSweepConfig,
  type SweepConfig,
  defaultDreamingConfig,
  type DreamingConfig,
  defaultMergeConfig,
  type MergeConfig,
} from "./src/memory/config.ts";
import {
  buildCaptureWindow,
  captureStartIndex,
  CaptureResponseError,
} from "./src/memory/capture.ts";
import { compileQueryPrefixes } from "./src/memory/query-prefixes.ts";
import {
  createCaptureRepairer,
  runCaptureModel,
  stageCaptureDrafts,
} from "./src/memory/capture-runner.ts";
import { createMergeWriter } from "./src/memory/merge-writer.ts";
import { AutoCaptureScheduler } from "./src/memory/capture-scheduler.ts";
import {
  captureStatePath,
  cursorBelongsToHost,
  readCaptureCursor,
  resolveHostIdentity,
  stampCaptureHost,
  writeCaptureCursor,
} from "./src/memory/capture-state.ts";
import {
  OpenRouterEmbeddingProvider,
  resolveOpenRouterApiKey,
} from "./src/memory/embedding.ts";
import { ExternalIndexManager } from "./src/memory/external-index-manager.ts";
import {
  convertSourceField,
  pruneDanglingLinks,
  runPendingMigrations,
  stripCandidateEditedFields,
  stripSupersededFields,
} from "./src/memory/migrations.ts";
import type { MemoryStore } from "./src/memory/store.ts";
import { MemoryNodeRepository } from "./src/memory/repository.ts";
import { buildRagContext } from "./src/memory/rag.ts";
import type { RagBlock } from "./src/memory/rag.ts";
import type { RagRetrievalDiagnostics } from "./src/memory/rag.ts";
import {
  buildRagQuery,
  containsRagContext,
  injectRagContext,
  ragBlockForDelivery,
  type QueryPrefix,
} from "./src/memory/rag-injection.ts";
import { runDailySweep } from "./src/memory/sweep.ts";
import type { SemanticSearchDependencies } from "./src/memory/service.ts";
import { MemoryNodeService } from "./src/memory/service.ts";
import { connectLiveBridge } from "./src/memory/live-bridge.ts";
import { SqliteVectorIndex } from "./src/memory/vector-index.ts";
import {
  registerMemoryCommands,
  registerMemoryTools,
} from "./src/tools/memory-tools.ts";

/** Request-local RAG result cached for one user turn within a session. */
interface RagSessionState {
  userIndex: number;
  query: string;
  /** Resolves to the blocks to inject, in order. */
  context: Promise<RagBlock[]>;
  text?: string;
}

/**
 * Pi-facing composition root for the pi-friend-memory extension.
 *
 * Lifecycle hooks and memory tools will be registered here. The temporary
 * command keeps package loading independently testable while storage and
 * retrieval are still being designed.
 */
export default async function registerPiFriend(
  pi: ExtensionAPI,
): Promise<void> {
  // The memory service is session-scoped and shared by all memory tools.
  let memoryService: MemoryNodeService | undefined;
  let semanticSearch: SemanticSearchDependencies | undefined;
  let externalIndexManager: ExternalIndexManager | undefined;
  const ragSessions = new Map<string, RagSessionState>();
  let injectionConfig = defaultRagInjectionConfig();
  let recencyConfig: RecencyInjectionConfig = defaultRecencyInjectionConfig();
  let livedConfig: LivedInjectionConfig = defaultLivedInjectionConfig();
  let queryPrefixes: readonly QueryPrefix[] = [];
  // The last injection this session produced, for the memory_last_rag tool.
  let lastRetrieval:
    | { diagnostics: RagRetrievalDiagnostics; at: string }
    | undefined;
  let autoCaptureConfig: AutoCaptureConfig = defaultAutoCaptureConfig();
  let captureScheduler: AutoCaptureScheduler | undefined;
  // Whether a real user message has arrived since the last settled run. Only
  // that explains a settlement: a run started by an extension-injected message
  // or a queued follow-up is housekeeping, and counting it would capture a
  // conversation on a host nobody is speaking to.
  let sawRealUserMessage = false;
  let sweepConfig: SweepConfig = defaultSweepConfig();
  let mergeConfig: MergeConfig = defaultMergeConfig();
  let dreamingConfig: DreamingConfig = defaultDreamingConfig();
  let sweepInFlight = false;
  let backgroundSweepTimer: ReturnType<typeof setTimeout> | undefined;
  let backgroundSweep: Promise<void> | undefined;
  let sweepAbortController: AbortController | undefined;
  let toolPrefix = DEFAULT_MEMORY_TOOL_PREFIX;
  // The optional PI WEB companion bridge. Its absence is the ordinary case:
  // plain Pi has no plugin backend listening, so discovery returns undefined.
  let liveBridgeController: AbortController | undefined;
  let liveBridgeHandle: { close(): void } | undefined;

  /** Closes any live memory browser channel for this session. */
  const stopLiveBridge = (): void => {
    liveBridgeController?.abort();
    liveBridgeController = undefined;
    liveBridgeHandle?.close();
    liveBridgeHandle = undefined;
  };

  /**
   * Offers this session's live memory service to the PI WEB memory browser.
   * Not awaited by session_start: failure is silent outside PI WEB, and a slow
   * host must not delay the session.
   */
  const startLiveBridge = (sessionId: string): void => {
    stopLiveBridge();
    const controller = new AbortController();
    liveBridgeController = controller;
    void connectLiveBridge({
      events: pi.events,
      sessionId,
      service: () => memoryService,
      controller,
      reportError: (label, error) => logError(label, error),
    })
      .then((handle) => {
        if (handle === undefined) return;
        if (controller.signal.aborted) {
          handle.close();
          return;
        }
        liveBridgeHandle = handle;
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          logError("live memory bridge", error);
        }
      });
  };

  // Tools must be registered before session_start. Load the prefix here and
  // repeat the full validation in session_start, where startup errors can be
  // reported through Pi's UI.
  try {
    toolPrefix = (await loadMemoryConfig()).toolPrefix;
  } catch {
    // The session_start handler reports the actionable configuration error.
  }

  // Temporary opt-in instrumentation for inspecting Pi's lifecycle payloads.
  registerHookLogging(pi);
  registerMemoryTools(pi, () => memoryService, toolPrefix, () => lastRetrieval);
  registerMemoryCommands(pi, () => lastRetrieval, toolPrefix, () => memoryService);

  /** Runs one transcript capture and advances the cursor on success. */
  const executeCapture = async (
    ctx: ExtensionContext,
    service: MemoryNodeService,
    config: AutoCaptureConfig,
  ): Promise<void> => {
    try {
      const sessionId = ctx.sessionManager.getSessionId();
      const statePath = captureStatePath();
      // One cursor per session, read fresh on every capture: several sessions
      // run at once and a house switches between them, so a process-wide
      // variable would let one session's position answer for another's. A
      // reload, resume or restart used to re-read the whole branch and stage
      // the same material twice; the file makes that read continue instead of
      // repeat.
      const restored = await readCaptureCursor(statePath, sessionId);
      if (restored.warning !== undefined) {
        reportCaptureWarning(
          ctx,
          `pi-friend auto-capture: ${restored.warning}`,
        );
      }
      const cursor = restored.cursor?.lastEntryId;

      const branch = ctx.sessionManager.getBranch();
      // A known cursor is exact. An unknown one is bounded to the most recent
      // turns rather than to the whole session: the previous capture almost
      // certainly covered the older material, and the 24,000-character cap
      // would drop it anyway — after paying to send it.
      const { startIndex, cursorFound } = captureStartIndex(
        branch,
        cursor,
        config.everyTurns,
      );
      if (cursor !== undefined && !cursorFound) {
        reportCaptureWarning(
          ctx,
          "pi-friend auto-capture: the saved capture cursor is not in this session branch; capturing only the most recent turns.",
        );
      }
      const entries = branch.slice(startIndex);
      // One call yields the transcript and the names it can support: the
      // transcript is bounded, so a hint gathered from the whole window could
      // name a person whose message was dropped from it.
      const { transcript, names } = buildCaptureWindow(entries);
      if (transcript.trim() === "") {
        return;
      }

      const drafts = await runCaptureModel(
        ctx,
        config,
        transcript,
        { names },
        (message) => reportCaptureWarning(ctx, message),
      );
      // The record names the entry the window begins at, which is where this
      // capture's material starts rather than the message that happened to
      // trigger it.
      const staged = await stageCaptureDrafts(
        service,
        drafts,
        ctx.sessionManager.getSessionId(),
        entries[0]?.id,
        createCaptureRepairer(ctx, config, (message) =>
          reportCaptureWarning(ctx, message),
        ),
      );
      if (staged.rejected.length > 0) {
        reportCaptureWarning(
          ctx,
          `pi-friend auto-capture: could not store ${staged.rejected.length} of ${drafts.length} candidates, even after asking for a rewrite, and skipped them so the same window is not read again: ${staged.rejected
            .map((entry) => `${entry.draft.title} (${entry.error})`)
            .join("; ")}.`,
        );
      }

      const finalEntry = branch[branch.length - 1];
      if (finalEntry) {
        // A capture claims the session for this host, so ownership follows
        // whoever last moved the cursor rather than only who last spoke.
        const host = resolveHostIdentity();
        await writeCaptureCursor(statePath, sessionId, {
          lastEntryId: finalEntry.id,
          ...(host === undefined ? {} : { host }),
        }).catch((error: unknown) => {
          reportCaptureWarning(
            ctx,
            `pi-friend auto-capture: could not save the capture cursor (${
              formatErrorChain(error)
            }).`,
          );
        });
      }
      debugRag("capture", {
        candidates: drafts.length,
      });
    } catch (error) {
      logError("auto-capture", error);
      debugRag("capture-failed", { error });
      // A rejected reply is already in the log with the model's text; saying so
      // turns an unexplained warning into a place to look.
      const where =
        error instanceof CaptureResponseError
          ? ` The model's reply was written to ${resolveDebugLogPath()}.`
          : "";
      reportCaptureWarning(
        ctx,
        `pi-friend auto-capture failed: ${formatErrorChain(error)}${where}`,
      );
    }
  };

  /**
   * Reports whether a session loaded now holds material its cursor has not passed.
   *
   * Derived, not stored. The cursor already records how far capture got, and the
   * branch is the authority on what has happened since; a flag written on every
   * message would be a second copy of that truth, able to lag behind it after a
   * failed write and to lie differently about which session it describes.
   *
   * An unknown cursor deliberately does not count. Its fallback re-reads the most
   * recent turns, which may already have been captured, and arming on every
   * resume would then stage duplicates each time a session is opened — so that
   * case stays with the next settle, where it has always belonged.
   *
   * A session owned by another host does not count either. Syncing a transcript
   * and a cursor to a second machine leaves it looking exactly like a session
   * with uncaptured work, and the two would then extract the same turns into
   * duplicate candidates. Ownership is recorded when a user message arrives, so
   * it is the one fact that can tell the two states apart.
   */
  const hasUncapturedEntries = async (
    ctx: ExtensionContext,
    config: AutoCaptureConfig,
  ): Promise<boolean> => {
    const branch = ctx.sessionManager.getBranch();
    if (branch.length === 0) {
      return false;
    }
    const restored = await readCaptureCursor(
      captureStatePath(),
      ctx.sessionManager.getSessionId(),
    );
    if (!cursorBelongsToHost(restored.cursor, resolveHostIdentity())) {
      return false;
    }
    const cursor = restored.cursor?.lastEntryId;
    const { startIndex, cursorFound } = captureStartIndex(
      branch,
      cursor,
      config.everyTurns,
    );
    // An unknown cursor does not count — no record, a host-only record, or a
    // cursor whose entry is gone from the branch. Its fallback re-reads recent
    // turns that may already be captured; arming here would stage duplicates
    // every time an old session is opened. It stays with the next settle.
    if (!cursorFound) {
      return false;
    }
    return buildCaptureWindow(branch.slice(startIndex)).transcript.trim() !== "";
  };

  /** Runs one sweep and reports its outcome without throwing to Pi hooks. */
  const executeSweep = async (
    ctx: ExtensionContext,
    service: MemoryNodeService,
    config: SweepConfig,
    dreaming: DreamingConfig,
    signal?: AbortSignal,
  ): Promise<void> => {
    try {
      const result = await runDailySweep(ctx, service, config, {
        dreaming,
        signal,
        reportWarning: (message) => reportCaptureWarning(ctx, message),
        reportError: (label, error) => logError(label, error),
      });
      debugRag("sweep", { ...result });
      if (result.error && !signal?.aborted) {
        reportCaptureWarning(
          ctx,
          `pi-friend daily sweep failed: ${result.error}`,
        );
      }
    } catch (error) {
      logError("daily sweep", error);
      debugRag("sweep-failed", { error });
      if (!signal?.aborted) {
        reportCaptureWarning(
          ctx,
          `pi-friend daily sweep failed: ${formatErrorChain(error)}`,
        );
      }
    }
  };

  /** Starts a sweep on the next task without delaying agent settlement. */
  const scheduleBackgroundSweep = (
    ctx: ExtensionContext,
    service: MemoryNodeService,
    config: SweepConfig,
    dreaming: DreamingConfig,
  ): void => {
    const controller = new AbortController();
    sweepAbortController = controller;
    backgroundSweepTimer = setTimeout(() => {
      backgroundSweepTimer = undefined;
      const tracked = executeSweep(
        ctx,
        service,
        config,
        dreaming,
        controller.signal,
      ).finally(() => {
        if (sweepAbortController === controller) {
          sweepAbortController = undefined;
        }
        backgroundSweep = undefined;
        sweepInFlight = false;
      });
      backgroundSweep = tracked;
    }, 0);
  };

  // A user message is the one thing that moves ownership of a session, so it is
  // stamped when it arrives rather than inferred later from the transcript: the
  // transcript records what was said, never which machine it was typed on. A
  // stamp is written only when the recorded owner differs, because every write
  // changes the file's timestamp and the sync tool compares those.
  //
  // Extension-injected messages are excluded. They are housekeeping, and must
  // not claim a conversation for a host.
  pi.on("input", async (event, ctx) => {
    if (event.source !== "interactive" && event.source !== "rpc") {
      return;
    }
    sawRealUserMessage = true;
    if (!autoCaptureConfig.enabled) {
      return;
    }
    const host = resolveHostIdentity();
    if (host === undefined) {
      return;
    }
    await stampCaptureHost(
      captureStatePath(),
      ctx.sessionManager.getSessionId(),
      host,
    ).catch((error: unknown) => logError("capture host stamp", error));
  });

  pi.on("session_start", async (_event, ctx) => {
    ragSessions.delete(ctx.sessionManager.getSessionId());
    try {
      await externalIndexManager?.stop();
      externalIndexManager = undefined;

      const repository = await MemoryNodeRepository.open();
      // Before anything parses a node. The spelling change is a hard failure on
      // either side of the rename, and this is the one moment where nothing has
      // read the store yet; a migration that ran later would be competing with
      // the error it exists to prevent.
      await reportMigrations(repository.store, ctx);
      injectionConfig = repository.store.config.injection;
      recencyConfig = repository.store.config.recencyInjection;
      livedConfig = repository.store.config.livedInjection;
      queryPrefixes = compileQueryPrefixes(
        repository.store.config.queryPrefixes.patterns,
      );
      autoCaptureConfig = repository.store.config.autoCapture;
      sweepConfig = repository.store.config.sweep;
      mergeConfig = repository.store.config.merge;
      dreamingConfig = repository.store.config.dreaming;
      const reportWarning = (message: string): void => {
        // A toast is gone in seconds and, on some front ends, before it can be
        // read; the log line is what a warning leaves behind.
        logNotice("warning", message);
        if (ctx.hasUI) {
          ctx.ui.notify(message, "warning");
        } else {
          console.error(message);
        }
      };
      // Configuration problems that do not stop startup: unknown fields, or
      // prompt text naming vocabulary the parser cannot honour.
      for (const warning of repository.store.config.warnings) {
        reportWarning(`pi-friend memory configuration: ${warning}`);
      }
      semanticSearch = createSemanticSearch(repository, reportWarning);
      externalIndexManager = new ExternalIndexManager({
        indexPaths: repository.store.config.indexPaths,
        indexExclude: repository.store.config.indexExclude,
        memoryRoot: repository.store.root,
        semantic: semanticSearch,
        chunkSize: repository.store.config.vector.chunkSize,
        reportWarning,
        reportError: (label, error) => logError(label, error),
      });
      memoryService = new MemoryNodeService(
        repository,
        undefined,
        semanticSearch,
        externalIndexManager,
        createMergeWriter(ctx, mergeConfig, reportWarning),
      );
      await externalIndexManager.start();
      const service = memoryService;
      const config = autoCaptureConfig;
      captureScheduler?.shutdown();
      captureScheduler = new AutoCaptureScheduler({
        everyTurns: config.everyTurns,
        idleTimeoutMs: config.idleTimeout * 1_000,
        isIdle: () => ctx.isIdle(),
        capture: () => executeCapture(ctx, service, config),
        reportError: (label, error) => logError(label, error),
      });
      // A reload or resume lands here with the session's history already in the
      // branch, and nothing else will arm a capture until someone speaks. If the
      // cursor has not passed that history, arm the idle debounce now so the work
      // is captured even in a session nobody returns to.
      if (config.enabled && (await hasUncapturedEntries(ctx, config))) {
        captureScheduler.armIdleCapture();
      }
      startLiveBridge(ctx.sessionManager.getSessionId());
    } catch (error) {
      logError("memory initialization", error);
      const message = `pi-friend memory initialization failed: ${formatErrorChain(error)}`;
      if (ctx.hasUI) {
        ctx.ui.notify(message, "error");
      } else {
        console.error(message);
      }
    }
  });

  pi.on("session_shutdown", async () => {
    stopLiveBridge();
    if (backgroundSweepTimer !== undefined) {
      clearTimeout(backgroundSweepTimer);
      backgroundSweepTimer = undefined;
      sweepInFlight = false;
    }
    sweepAbortController?.abort();
    await backgroundSweep;
    await externalIndexManager?.stop();
    externalIndexManager = undefined;
    sweepAbortController = undefined;
    memoryService = undefined;
    captureScheduler?.shutdown();
    captureScheduler = undefined;
    ragSessions.clear();
    semanticSearch?.index.close();
    semanticSearch = undefined;
    autoCaptureConfig = defaultAutoCaptureConfig();
    sweepConfig = defaultSweepConfig();
    dreamingConfig = defaultDreamingConfig();
    sweepInFlight = false;
  });

  pi.on("context", async (event, ctx) => {
    if (
      !memoryService ||
      (!injectionConfig.enabled && !recencyConfig.enabled && !livedConfig.enabled)
    ) {
      debugRag("skipped", {
        hasService: memoryService !== undefined,
        enabled: injectionConfig.enabled,
        recencyEnabled: recencyConfig.enabled,
      });
      return;
    }

    const ragQuery = buildRagQuery(event.messages, queryPrefixes);
    if (!ragQuery) {
      return;
    }

    const sessionId = ctx.sessionManager.getSessionId();
    let state = ragSessions.get(sessionId);
    if (
      state?.userIndex !== ragQuery.userIndex ||
      state.query !== ragQuery.query
    ) {
      const service = memoryService;
      state = {
        userIndex: ragQuery.userIndex,
        query: ragQuery.query,
        context: buildRagContext(
          service,
          ragQuery.query,
          injectionConfig,
          recencyConfig,
          {
            reportError: (label, error) => logError(label, error),
            livedInjection: livedConfig,
          },
        )
          .then((rag) => {
            lastRetrieval = {
              diagnostics: rag.diagnostics,
              at: new Date().toISOString(),
            };
            debugRag("retrieved", {
              rawQuery: ragQuery.query,
              userPromptChars: ragQuery.userPrompt.length,
              assistantTextChars: ragQuery.assistantText?.length ?? 0,
              contextChars: rag.blocks.reduce(
                (total, block) => total + block.text.length,
                0,
              ),
              ...rag.diagnostics,
            });
            return rag.blocks;
          })
          .catch((error: unknown) => {
            logError("RAG context", error);
            debugRag("failed", { error });
            return [] as RagBlock[];
          }),
      };
      ragSessions.set(sessionId, state);
    }

    const retrieved = await state.context;
    if (retrieved.length === 0) {
      // A debug run marks the spot even when nothing was selected, so a missing
      // block is distinguishable from an injection pass that never ran.
      const marker = ragBlockForDelivery("", isDebugEnabled());
      if (marker === "") {
        return;
      }
      state.text = marker;
      return {
        messages: injectRagContext(event.messages, marker, injectionConfig.position),
      };
    }

    // One block when both sections share a position; two otherwise, each in its
    // own target turn. Prepending does not change message indices, so the
    // second injection still lands on the turn it was computed for.
    let messages = event.messages;
    for (const block of retrieved) {
      messages = injectRagContext(messages, block.text, block.position);
    }
    state.text = retrieved.map((block) => block.text).join("\n\n");

    debugRag("injected", {
      contextChars: state.text.length,
      blocks: retrieved.map((block) => ({
        position: block.position,
        chars: block.text.length,
      })),
    });
    return { messages };
  });

  pi.on("context_with_system", (event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    const state = ragSessions.get(sessionId);
    if (!state?.text) {
      return;
    }
    debugRag(
      containsRagContext(event.messages, state.text)
        ? "delivery-confirmed"
        : "delivery-failed",
      {
        sessionId,
        userIndex: state.userIndex,
        contextChars: state.text.length,
      },
    );
  });

  pi.on("agent_settled", async (event, ctx) => {
    ragSessions.delete(ctx.sessionManager.getSessionId());
    // A settlement only explains a capture when a person caused it. Without
    // this, a run started by an extension-injected message would count toward
    // `every_turns` and arm the idle timer on a host that was only mirroring
    // the conversation. The flag is consumed here either way: an aborted run
    // does not capture, and leaving the flag set would let the next settlement
    // — whatever caused it — inherit this one's user message.
    const causedByUser = sawRealUserMessage;
    sawRealUserMessage = false;
    if (
      !causedByUser ||
      event.aborted ||
      !memoryService ||
      !autoCaptureConfig.enabled ||
      !captureScheduler
    ) {
      return;
    }
    await captureScheduler.onSettled();
  });

  pi.on("agent_settled", (event, ctx) => {
    if (
      event.aborted ||
      sweepInFlight ||
      !memoryService ||
      !sweepConfig.enabled
    ) {
      return;
    }
    sweepInFlight = true;
    const service = memoryService;
    const config = { ...sweepConfig };
    const dreaming = { ...dreamingConfig };
    if (config.background) {
      scheduleBackgroundSweep(ctx, service, config, dreaming);
      return;
    }

    const controller = new AbortController();
    sweepAbortController = controller;
    return executeSweep(ctx, service, config, dreaming, controller.signal)
      .finally(() => {
        if (sweepAbortController === controller) {
          sweepAbortController = undefined;
        }
        sweepInFlight = false;
      });
  });

  pi.registerCommand("hello", {
    description: "Show a greeting",
    handler: async (name, ctx) => {
      // An empty argument should still produce a friendly greeting.
      const recipient = name?.trim() || "world";

      ctx.ui.notify(`Hello, ${recipient}!`, "info");
    },
  });
}

/** Creates semantic search when a stored OpenRouter key is available. */
function createSemanticSearch(
  repository: MemoryNodeRepository,
  reportWarning: (message: string) => void,
): SemanticSearchDependencies | undefined {
  const apiKey = resolveOpenRouterApiKey();
  if (!apiKey) {
    return undefined;
  }

  try {
    const configuredModel = repository.store.config.embeddings.model;
    const model = configuredModel.startsWith("openrouter/")
      ? configuredModel.slice("openrouter/".length)
      : configuredModel;
    const provider = new OpenRouterEmbeddingProvider({ apiKey, model });
    const index = SqliteVectorIndex.open({
      databasePath: path.join(repository.store.paths.index, "vectors.sqlite"),
      model: provider.model,
      dimensions: provider.dimensions,
    });
    if (index.rebuilt) {
      reportWarning(
        "pi-friend semantic index was discarded and is being rebuilt: its schema or embedding model changed. Every entry will be embedded again.",
      );
    }
    return { provider, index };
  } catch (error) {
    logError("semantic index initialization", error);
    reportWarning(
      `pi-friend semantic index unavailable: ${formatErrorChain(error)}`,
    );
    return undefined;
  }
}

/**
 * Runs pending store migrations and says what happened.
 *
 * Rewriting the memory store is not something to do quietly: the message names
 * how many files changed and where the pre-migration copy is. A migration that
 * nobody notices is only slightly better than one that fails.
 */
async function reportMigrations(
  store: MemoryStore,
  ctx: ExtensionContext,
): Promise<void> {
  const notify = (message: string, level: "info" | "warning" | "error") => {
    if (level !== "error") {
      logNotice(level, message);
    }
    if (ctx.hasUI) {
      ctx.ui.notify(message, level);
    } else {
      console.error(message);
    }
  };

  // First of all: `supersedes` and `superseded_by` are no longer schema keys,
  // so every stored file that still carries them fails the strict parser. Both
  // later passes parse files, so they would report the whole store as damaged
  // rather than migrating it.
  try {
    const supersededOutcome = await stripSupersededFields(store);
    if (supersededOutcome !== null && supersededOutcome.changed.length > 0) {
      // Say only what happened: on most stores there are no tombstones left to
      // move, and a notice that claims a move invites a search for files that
      // were never there.
      const moved = supersededOutcome.changed.filter((path) =>
        path.startsWith("history/deleted/"),
      ).length;
      const movedNote =
        moved === 0
          ? ""
          : ` Moved ${moved} tombstoned node${moved === 1 ? "" : "s"} into history/deleted.`;
      notify(
        `pi-friend memory: removed the retired supersedes fields from ${
          supersededOutcome.changed.length
        } of ${supersededOutcome.scanned} files.${movedNote}`,
        supersededOutcome.skipped.length === 0 ? "info" : "warning",
      );
    }
  } catch (error) {
    logError("memory migration", error);
    notify(
      `pi-friend memory migration failed: ${formatErrorChain(error)}`,
      "error",
    );
    return;
  }

  // Same slot and same reason as the superseded pass: `source` is no longer a
  // schema key, so a file still carrying it fails the strict parser and every
  // later pass would report it as damaged.
  try {
    const sourceOutcome = await convertSourceField(store);
    if (sourceOutcome !== null && sourceOutcome.changed.length > 0) {
      notify(
        `pi-friend memory: converted the retired \`source\` field into \`sources\` in ${
          sourceOutcome.changed.length
        } of ${sourceOutcome.scanned} files.`,
        sourceOutcome.skipped.length === 0 ? "info" : "warning",
      );
    }
  } catch (error) {
    logError("memory migration", error);
    notify(
      `pi-friend memory migration failed: ${formatErrorChain(error)}`,
      "error",
    );
    return;
  }

  // Before the rename: the strict parser refuses a staging file carrying
  // `edited`, and the rename migration would report such a file as unparseable
  // instead of migrating it.
  try {
    const candidateOutcome = await stripCandidateEditedFields(store);
    if (candidateOutcome !== null && candidateOutcome.changed.length > 0) {
      notify(
        `pi-friend memory: removed an uneditable \`edited\` timestamp from ${
          candidateOutcome.changed.length
        } staging candidate${
          candidateOutcome.changed.length === 1 ? "" : "s"
        }, so a draft cannot claim to be newer than it is.`,
        candidateOutcome.skipped.length === 0 ? "info" : "warning",
      );
    }
  } catch (error) {
    logError("memory migration", error);
    notify(
      `pi-friend memory migration failed: ${formatErrorChain(error)}`,
      "error",
    );
    return;
  }

  let outcome;
  try {
    outcome = await runPendingMigrations(store);
  } catch (error) {
    logError("memory migration", error);
    notify(
      `pi-friend memory migration failed: ${formatErrorChain(error)}`,
      "error",
    );
    return;
  }

  // After the schema passes, because it parses every file: links written before
  // they were checked cannot be retargeted, only removed.
  try {
    const linkOutcome = await pruneDanglingLinks(store);
    if (linkOutcome !== null && linkOutcome.changed.length > 0) {
      notify(
        `pi-friend memory: removed dead links from ${linkOutcome.changed.length} of ${linkOutcome.scanned} live memories; each named nothing that still exists.`,
        linkOutcome.skipped.length === 0 ? "info" : "warning",
      );
    }
  } catch (error) {
    logError("memory migration", error);
    notify(
      `pi-friend memory migration failed: ${formatErrorChain(error)}`,
      "error",
    );
    return;
  }

  if (outcome === null) {
    return;
  }

  const skipped = outcome.skipped.length;
  const skippedNote =
    skipped === 0
      ? ""
      : ` ${skipped} file${skipped === 1 ? "" : "s"} could not be parsed and ${
          skipped === 1 ? "was" : "were"
        } left untouched (${outcome.skipped
          .slice(0, 3)
          .map((entry) => entry.path)
          .join(", ")}${skipped > 3 ? ", …" : ""}).`;

  if (outcome.status === "applied") {
    if (outcome.changed.length === 0 && skipped === 0) {
      return;
    }
    notify(
      `pi-friend memory: renamed emotional_flavor to emotional_flavour in ${outcome.changed.length} of ${outcome.scanned} files. A copy from before the migration is at ${outcome.backupPath ?? "(unknown)"}.${skippedNote}`,
      skipped === 0 ? "info" : "warning",
    );
    return;
  }

  if (outcome.status === "retired-backup") {
    notify(
      "pi-friend memory: the pre-migration copy was removed after a clean check of the store.",
      "info",
    );
    return;
  }

  if (outcome.status === "already-applied" && skipped > 0) {
    notify(
      `pi-friend memory: ${skipped} stored file${skipped === 1 ? "" : "s"} could not be parsed, so the pre-migration copy at ${outcome.backupPath ?? "(unknown)"} has been kept.${skippedNote}`,
      "warning",
    );
  }
}

/** Emits opt-in diagnostics for the retrieval and injection pipeline. */function debugRag(label: string, value: Record<string, unknown>): void {
  debugLog(`rag ${label}`, value);
}

/** Reports capture-model configuration issues without interrupting the session. */
function reportCaptureWarning(
  ctx: ExtensionContext,
  message: string,
): void {
  logNotice("warning", message);
  if (ctx.hasUI) {
    ctx.ui.notify(message, "warning");
  } else {
    console.error(message);
  }
}
