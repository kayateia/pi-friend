/**
 * pi-friend
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Peer operation names, in one place.
 *
 * The host validates every operation against `/^[a-z][a-z0-9.-]*$/u` and a 128
 * character limit, so a capitalised operation is rejected at the transport
 * layer before the plugin sees it. One list is imported by the server plugin
 * and the browser panel, and a test checks every name against the host rule.
 */

export const STATUS_OPERATION = "status";
export const LIST_OPERATION = "list";
export const NODE_OPERATION = "node";
export const SEARCH_OPERATION = "search";

export const OPERATIONS = Object.freeze([
  STATUS_OPERATION,
  LIST_OPERATION,
  NODE_OPERATION,
  SEARCH_OPERATION,
]);

/** The host's rule, mirrored so a test can hold the list to it. */
export const OPERATION_NAME = /^[a-z][a-z0-9.-]*$/u;
export const OPERATION_NAME_MAX_LENGTH = 128;

/**
 * Companion bridge identifiers, shared with the extension side.
 *
 * The extension cannot import this module (Pi's extension loader does not
 * resolve pi-web's package for extensions installed outside its tree), so
 * `src/memory/live-bridge.ts` carries the same strings and a test holds the two
 * copies equal.
 */
export const PLUGIN_ID = "pi-friend-memory";
export const LIVE_HOST_OPERATION = "memory-host";
export const LIVE_REQUEST_TYPE = "memory-request";
export const LIVE_RESPONSE_TYPE = "memory-response";
