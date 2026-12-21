# ADR-0004: Names resolve in the module that wrote them

- Status: accepted
- Date: 2026-12-21

## Decision

An identifier the compiler follows — a schema, a middleware, a handler, a path — is resolved from the file it appears in: that file's own declarations first, then its imports, through re-exports, to the declaration that made it. `packages/compiler/src/modules.ts` is the only place that does this.

The generated server is still one flat file. When inlining would put two different declarations under one name there, the build fails and names both files.

## Why

Through 1.0.0, declarations from every reachable module went into one table keyed by bare name, and the first one read won. Two modules that each had a private `const check = guard(...)` therefore shared one of them, so an admin route could run the user guard. It compiled without a warning. Schemas had the same fault, in whichever direction the imports happened to be ordered.

Refusing any name declared twice would also have closed the hole, but private names repeat across modules in ordinary code, and most of those declarations are compiled away and never meet.

## Consequences

- Barrel files, `export *`, `import * as`, default exports, and several aliases of one export all resolve, because they are followed rather than looked up.
- Two handler files may import the same binding; it reaches the output once.
- Same-named *type* aliases from two modules keep the first. Types are erased before the file runs, so the cost is a type error in the generated file and never a different answer.
