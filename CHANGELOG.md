# Changelog

## 1.0.1 — 2026-12-21

**Security. Upgrade if your app spans more than one file, then rebuild and redeploy — the fault is in the generated server, not in a dependency it loads.**

- Two modules that each declared a middleware or schema under the same private name shared whichever one was read first. An admin route could run another module's guard, and a body could be checked against another module's bounds. Nothing warned. Names now resolve in the file that wrote them ([ADR-0004](docs/decisions/ADR-0004-names-resolve-per-module.md)).

Fixed:

- Two handler files importing the same binding — a shared `db`, say — failed the build as if it were declared twice.
- An inlined helper sharing a name with one in the entry produced a server that died at startup. The build now fails and names both files.
- An inlined handler lost a value import when the entry imported only types from the same module.
- Schemas, middleware, and handlers resolve through barrels, `export *`, `import * as`, default exports, and a second alias of one export.
- A handler that returns nothing answered `500`. It is a `204`. An `onError` hook that returns nothing still answers `500`.
- A wildcard path such as `/files/*` answered `404` for a method it does not have. It is a `405` with `Allow`.
- `onRequest(() => ...)` and `Infer<typeof X>` inside a handler body each left a type error in the generated file.
