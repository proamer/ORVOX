# Changelog

## 1.1.0 — 2026-12-21

### Behaviour that changed — read before upgrading

- **Guards and derives run before validation.** Each part of the request is now parsed just before the first thing that reads it, so a guard on a header answers `401` where the route used to answer `400` with the name of a missing field. A guard that reads `body`, `params`, or `query` still gets them validated. A header-only derive with side effects now also runs for requests that then fail validation ([ADR-0005](docs/decisions/ADR-0005-guards-run-before-the-body.md)).
- **Middleware covers WebSockets.** `app.use()` applies to every `app.ws()` declared after it. It was silently skipped before, so a guarded app may have had open sockets. Browsers cannot set headers on a WebSocket: if a guard reads `authorization`, let it accept a cookie or a query parameter as well, or declare a public socket above the `app.use()`.
- Middleware that reads the body off `request` on a route that parses it fails the build. It used to fail the request. Read `request.clone()`.
- A syntax error in an imported `.ts` file fails the build.

### Added

- `use` on `app.ws()`, and `ws()` inside groups. What middleware derives is on `socket.data`, typed. A `ws()` in a group used to be dropped without a word.
- `t.nullable(inner)`, and `t.default(inner, value)` for object properties and query parameters. A default is checked against its own schema at build time.
- `t.string({ pattern, format })`, with `email`, `uuid`, `date`, `date-time`, and `uri`. Dates have to exist: `2026-02-30` is a `400`. The new issue code is `invalid_format`.
- Arrays in a query: `?tag=a&tag=b` with `tag: t.array(t.string())`.
- Build errors say where. The CLI prints `file:line:column` and the line; `CompileError` carries it as `location`.

### Fixed

- A socket handler that takes no parameters left a type error in the generated file.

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
