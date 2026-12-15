/**
 * pi-friend
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  BeforeAgentStartEvent,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { hasPromptEdits, loadPromptConfig } from "./src/config.ts";
import { promptDebugLog } from "./src/debug-log.ts";
import { applyPromptConfig } from "./src/editor.ts";
import { applyMessageConfig } from "./src/message-editor.ts";
import {
  resolvePromptConfig,
  type ResolvedPromptMessageChange,
} from "./src/prompt-files.ts";
import { loadSystemPromptApi } from "./src/system-prompt-compat.ts";
import {
  analyzePromptDelivery,
  readWebUiPromptSettings,
} from "./src/web-ui-diagnostics.ts";

/** Prompt state captured for one run and inspected after later handlers. */
interface PromptRunState {
  options: BeforeAgentStartEvent["systemPromptOptions"];
  narrative?: string;
}

/**
 * Registers configurable prompt editing for system prompt sections and user
 * messages.
 *
 * The extension reads config and prompt files on every agent start so changes
 * become visible without restarting Pi. Failed builds are reported each time
 * and retried on the next request. Message changes are applied to each
 * request-local context copy; the stored transcript is never modified.
 */
export default function registerPiFriendPrompt(pi: ExtensionAPI): void {
  const promptRuns = new Map<string, PromptRunState>();
  const messageRuns = new Map<string, ResolvedPromptMessageChange[]>();

  pi.on("before_agent_start", async (event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    promptRuns.set(sessionId, {
      options: event.systemPromptOptions,
    });
    try {
      const config = await loadPromptConfig();
      if (!hasPromptEdits(config)) {
        messageRuns.delete(sessionId);
        return;
      }

      const resolvedConfig = await resolvePromptConfig(config);
      // Unreadable prompt files are reported but not fatal: the rest of the
      // configuration still applies to this request.
      for (const warning of resolvedConfig.warnings) {
        reportWarning(ctx, warning);
      }
      if (resolvedConfig.messageChanges.length > 0) {
        messageRuns.set(sessionId, resolvedConfig.messageChanges);
      } else {
        messageRuns.delete(sessionId);
      }
      if (resolvedConfig.changes.length > 0) {
        const api = await loadSystemPromptApi();
        const result = applyPromptConfig(
          event.systemPromptOptions,
          resolvedConfig,
          api.buildSystemPromptSections,
        );
        promptRuns.set(sessionId, {
          options: event.systemPromptOptions,
          ...(result.narrative === undefined
            ? {}
            : { narrative: result.narrative }),
        });
      }
    } catch (error) {
      promptDebugLog("prompt build failed", {
        sessionId,
        message: describeError(error),
        error: describeErrorForLog(error),
      });
      reportWarning(ctx, describeError(error));
    }
  });

  pi.on("context", (event, ctx) => {
    const changes = messageRuns.get(ctx.sessionManager.getSessionId());
    if (changes === undefined || changes.length === 0) {
      return;
    }
    try {
      const messages = applyMessageConfig(event.messages, changes);
      if (messages === event.messages) {
        return;
      }
      return { messages };
    } catch (error) {
      promptDebugLog("message transform failed", {
        sessionId: ctx.sessionManager.getSessionId(),
        message: describeError(error),
        error: describeErrorForLog(error),
      });
      reportWarning(ctx, describeError(error));
      return;
    }
  });

  pi.on("context_with_system", async (event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    const state = promptRuns.get(sessionId);
    promptRuns.delete(sessionId);

    const finalPrompt = ctx.getSystemPrompt();
    const webUi = readWebUiPromptSettings();
    const delivery = analyzePromptDelivery(
      finalPrompt,
      state?.narrative,
      state?.options.forceSystemPrompt,
      webUi,
    );

    promptDebugLog("web-ui prompt diagnostics", {
      sessionId,
      ...delivery,
      webUi,
    });
  });

  pi.on("agent_settled", (_event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    promptRuns.delete(sessionId);
    messageRuns.delete(sessionId);
  });

  pi.on("session_shutdown", () => {
    promptRuns.clear();
    messageRuns.clear();
  });
}

/** Raises one warning banner, or logs it when the host has no UI. */
function reportWarning(ctx: ExtensionContext, message: string): void {
  const text = `pi-friend-prompt: ${message}`;
  if (ctx.hasUI) {
    ctx.ui.notify(text, "warning");
  } else {
    console.error(text);
  }
}

/** Formats unknown thrown values for a warning. */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Builds a bounded, function-free error chain for the debug log. */
function describeErrorForLog(
  error: unknown,
  depth = 0,
): {
  name: string;
  message: string;
  code?: string;
  cause?: ReturnType<typeof describeErrorForLog>;
} {
  if (!(error instanceof Error)) {
    return {
      name: "NonError",
      message: String(error),
    };
  }

  const code = readErrorCode(error);
  return {
    name: error.name,
    message: error.message,
    ...(code === undefined ? {} : { code }),
    ...(depth >= 4 || error.cause === undefined
      ? {}
      : { cause: describeErrorForLog(error.cause, depth + 1) }),
  };
}

/** Reads a Node-style string error code without using an any cast. */
function readErrorCode(error: Error): string | undefined {
  const code = (error as Error & { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}
