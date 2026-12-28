/**
 * pi-friend
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from "node:assert/strict";
import { readdir, readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  LIVE_HOST_OPERATION,
  OPERATIONS,
  OPERATION_NAME,
  OPERATION_NAME_MAX_LENGTH,
  PLUGIN_ID,
} from "../../web/browser/operations.js";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("every peer operation name satisfies the host's rule", () => {
  for (const operation of OPERATIONS) {
    assert.match(operation, OPERATION_NAME);
    assert.ok(operation.length <= OPERATION_NAME_MAX_LENGTH);
  }
  assert.match(LIVE_HOST_OPERATION, OPERATION_NAME);
});

test("package.json declares the PI WEB plugin without changing the Pi extension entry", async () => {
  const packageJson = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8"));
  assert.deepEqual(packageJson.pi?.extensions, ["./index.ts"]);
  const plugins = packageJson.piWeb?.plugins;
  assert.ok(Array.isArray(plugins) && plugins.length === 1);
  const plugin = plugins[0];
  assert.equal(plugin.id, PLUGIN_ID);
  assert.equal(plugin.browserRoot, "web/browser");
  assert.equal(plugin.module, "web/browser/pi-web-plugin.js");
  assert.equal(plugin.serverModule, "web/server-plugin.js");
  assert.equal(plugin.machineSpecific, true);

  const browserRoot = path.join(packageRoot, plugin.browserRoot);
  for (const relative of [plugin.module, plugin.serverModule]) {
    const info = await stat(path.join(packageRoot, relative));
    assert.equal(info.isFile(), true, `${relative} exists`);
  }
  const serverRelative = path.relative(browserRoot, path.join(packageRoot, plugin.serverModule));
  assert.ok(serverRelative.startsWith(".."), "server code stays outside the browser-public root");

  const files = await readdir(browserRoot);
  for (const name of files) {
    assert.ok(!name.startsWith("server"), "server code is not inside browserRoot");
  }
  assert.ok(packageJson.files.includes("web"), "the web directory is included when the package is installed");
});

test("the extension source carries no pi-web package import", async () => {
  const sources = [path.join(packageRoot, "index.ts")];
  sources.push(...(await collectTs(path.join(packageRoot, "src"))));
  for (const file of sources) {
    const text = await readFile(file, "utf8");
    assert.equal(
      /from\s+["']@jmfederico\/pi-web|import\(\s*["']@jmfederico\/pi-web/u.test(text),
      false,
      `${path.relative(packageRoot, file)} must not import pi-web at module load or elsewhere`,
    );
  }
});

async function collectTs(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...(await collectTs(full)));
    else if (entry.name.endsWith(".ts")) result.push(full);
  }
  return result;
}
