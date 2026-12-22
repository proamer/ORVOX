# ADR-0005: Guards run before the body is read

- Status: accepted
- Date: 2026-12-21

## Decision

Middleware runs in declared order, and each part of the request — body, params, query, headers, cookies — is parsed and validated immediately before the first middleware that reads it. Whatever no middleware read is produced after the last one, before the handler.

WebSocket routes go through the same steps ahead of `server.upgrade()`. What their middleware derives becomes `socket.data`.

## Why

Through 1.0.1 a route validated everything first. A request with no credentials was answered with the name of the field it had missed, and the server parsed up to a full body for a caller it was about to refuse. WebSocket routes ran no middleware at all: a global guard looked as if it covered them and did not, and nothing said so.

The compiler already knows what each middleware reads, so it can order the work without the author annotating anything.

Running every guard before any validation was the simpler rule. It would hand a guard that reads `body` or a converted `params.id` an unchecked value under a type that says otherwise.

## Consequences

- A guard or derive that reads only headers now runs for requests that go on to fail validation. One with a side effect sees traffic it did not see before.
- A guard that reads `body` keeps its old position: the body is validated first.
- Middleware on a route that parses its body may read `request.clone()`, for a signature say, but not `request` itself. That would leave the route an empty stream, so it fails the build.
- `raw` routes still skip all of this.
