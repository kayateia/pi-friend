# pi-friend

Monorepo for Pi extensions built around friendship-oriented memory and related
agent capabilities.

## Packages

- [`pi-friend-memory`](./packages/pi-friend-memory/) — canonical Markdown memory,
  retrieval, auto-capture, consolidation, and dreaming. The same package can
  declare an optional PI WEB memory browser under `piWeb.plugins`; Pi ignores
  that key, so plain Pi installations are unaffected.
- [`pi-friend-prompt`](./packages/pi-friend-prompt/) — configurable edits to
  Pi's generated system prompt.

The shared design document remains at
[`docs/pi-friend-memory-spec.md`](./docs/pi-friend-memory-spec.md).

The memory extension reads:

```text
~/.pi/agent/pi-friend/pi-friend-memory.yml
```

The prompt extension reads:

```text
~/.pi/agent/pi-friend/pi-friend-prompt.yml
```

See
[`pi-friend-memory.example.yml`](./packages/pi-friend-memory/pi-friend-memory.example.yml)
for the memory configuration and
[`pi-friend-prompt.example.yml`](./packages/pi-friend-prompt/pi-friend-prompt.example.yml)
for the prompt configuration.

## Development

Each package stands on its own: it has its own `package.json`, its own
`package-lock.json` and its own `node_modules`, so it can be installed,
mounted or published without the parent directory. The repository root has no
dependencies; it only runs the per-package scripts.

Install a package's dependencies from its own directory:

```sh
cd packages/pi-friend-memory && npm install
cd packages/pi-friend-prompt && npm install
```

Type-check and test every package from the repository root:

```sh
npm run typecheck
npm test
```

Work on one package:

```sh
npm --prefix packages/pi-friend-memory test
npm --prefix packages/pi-friend-memory run typecheck
npm --prefix packages/pi-friend-prompt test
npm --prefix packages/pi-friend-prompt run typecheck
```

## Using the memory extension

Load it directly during development:

```sh
pi --extension ./packages/pi-friend-memory/index.ts
```

Install the package from its package directory:

```sh
pi install ./packages/pi-friend-memory
```

## Using the prompt extension

Load it directly during development:

```sh
pi --extension ./packages/pi-friend-prompt/index.ts
```

Install the package from its package directory:

```sh
pi install ./packages/pi-friend-prompt
```
