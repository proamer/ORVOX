import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { compile, compileSource } from "@orvox/compiler";

let directory: string | undefined;
let server: Bun.Server<unknown> | undefined;

afterEach(async () => {
  await server?.stop(true);
  server = undefined;
  delete process.env.PORT;
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

// Only when a route uses it: a declaration nothing compiles away is copied
// through, and would bring its import along.
const AUTH = `const auth = guard(({ headers }) =>
    headers.authorization === "key" ? undefined : new Response("Unauthorized", { status: 401 }));`;

const app = (routes: string) => `
  import { derive, guard, header, orvox, t } from "@orvox/core";
  ${routes.includes("auth") ? AUTH : ""}
  const app = orvox();
  ${routes}
  export default app;
`;

const start = async (routes: string) => {
  directory = await mkdtemp(join(tmpdir(), "orvox-guards-"));
  const entry = join(directory, "app.ts");
  await writeFile(entry, app(routes), "utf8");
  const result = await compile(entry, { outDir: join(directory, ".orvox") });
  process.env.PORT = "0";
  ({ server } = await import(`${pathToFileURL(result.serverPath).href}?g=${Date.now()}`));
  return { url: server!.url, code: result.code };
};

const post = (body: string, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body,
});

describe("guards and validation", () => {
  test("a guard answers before the body, query, or params are checked", async () => {
    const { url } = await start(`
      app.use(header("x-service", "a"));
      app.use(auth);
      app.post("/users/:id", {
        params: t.object({ id: t.int() }),
        query: t.object({ page: t.int() }),
        body: t.object({ secret: t.string() }),
        handler: ({ params, query, body }) => ({ params, query, body }),
      });
    `);
    const stranger = await fetch(new URL("/users/nope", url), post("{ not json"));
    expect([stranger.status, await stranger.text(), stranger.headers.get("x-service")])
      .toEqual([401, "Unauthorized", "a"]);

    const known = { authorization: "key" };
    const bad = await fetch(new URL("/users/1?page=2", url), post("{}", known));
    expect([bad.status, (await bad.json()).issues[0].path]).toEqual([400, "$.secret"]);
    const good = await fetch(new URL("/users/1?page=2", url), post(`{"secret":"s"}`, known));
    expect(await good.json()).toEqual({ params: { id: 1 }, query: { page: 2 }, body: { secret: "s" } });
  });

  test("a guard that reads the body still sees a validated one", async () => {
    const { url } = await start(`
      app.post("/x", {
        body: t.object({ owner: t.string() }),
        use: guard(({ body }) => body.owner.length > 1 ? undefined : new Response("no", { status: 403 })),
        handler: ({ body }) => body,
      });
    `);
    expect((await fetch(new URL("/x", url), post(`{"owner":1}`))).status).toBe(400);
    expect((await fetch(new URL("/x", url), post(`{"owner":"a"}`))).status).toBe(403);
    expect((await fetch(new URL("/x", url), post(`{"owner":"ab"}`))).status).toBe(200);
  });

  test("a guard that reads params or query sees them converted", async () => {
    const { url } = await start(`
      app.get("/n/:id", {
        params: t.object({ id: t.int() }),
        query: t.object({ max: t.int() }),
        use: guard(({ params, query }) => params.id + 1 > query.max ? new Response("big", { status: 403 }) : undefined),
        handler: ({ params }) => ({ id: params.id }),
      });
    `);
    expect((await fetch(new URL("/n/x?max=5", url))).status).toBe(400);
    expect((await fetch(new URL("/n/5?max=5", url))).status).toBe(403);
    expect(await (await fetch(new URL("/n/4?max=5", url))).json()).toEqual({ id: 4 });
  });

  test("a guard may read a clone of the body, but not the body itself", async () => {
    const { url } = await start(`
      app.post("/hook", {
        body: t.object({ n: t.int() }),
        use: guard(async ({ request }) =>
          (await request.clone().text()).includes("7") ? undefined : new Response("bad signature", { status: 401 })),
        handler: ({ body }) => body,
      });
    `);
    expect((await fetch(new URL("/hook", url), post(`{"n":1}`))).status).toBe(401);
    expect(await (await fetch(new URL("/hook", url), post(`{"n":7}`))).json()).toEqual({ n: 7 });

    expect(() => compileSource(app(`
      app.post("/hook", {
        body: t.object({ n: t.int() }),
        use: guard(async ({ request }) => { await request.text(); }),
        handler: ({ body }) => body,
      });
    `), { entryPath: "src/app.ts" })).toThrow(/POST \/hook.*request\.text\(\).*request\.clone\(\)/);
  });
});

/** Resolves with the first message, or with "refused" if the upgrade is. */
const connect = (url: URL, path: string, headers: Record<string, string> = {}, send?: string) =>
  new Promise<string>(resolve => {
    const target = new URL(path, url);
    target.protocol = "ws:";
    const socket = new WebSocket(target, { headers } as never);
    socket.addEventListener("open", () => { if (send) socket.send(send); }, { once: true });
    socket.addEventListener("message", event => { resolve(String(event.data)); socket.close(); }, { once: true });
    socket.addEventListener("error", () => resolve("refused"), { once: true });
  });

describe("guards and WebSockets", () => {
  test("global middleware covers the sockets declared after it", async () => {
    const { url } = await start(`
      app.ws("/open", { message: (socket, message) => socket.send("open:" + message) });
      app.use(header("x-service", "a"));
      app.use(auth);
      app.ws("/closed", { message: (socket, message) => socket.send("closed:" + message) });
    `);
    expect(await connect(url, "/open", {}, "hi")).toBe("open:hi");
    expect(await connect(url, "/closed", {}, "hi")).toBe("refused");
    expect(await connect(url, "/closed", { authorization: "key" }, "hi")).toBe("closed:hi");

    const refused = await fetch(new URL("/closed", url));
    expect([refused.status, refused.headers.get("x-service")]).toEqual([401, "a"]);
    const plain = await fetch(new URL("/closed", url), { headers: { authorization: "key" } });
    expect([plain.status, plain.headers.get("x-service")]).toEqual([426, "a"]);
  });

  test("derived values arrive on socket.data, from the route, its group, and the app", async () => {
    const { url } = await start(`
      app.use(derive(() => ({ service: "chat" })));
      app.group("/v1", { use: auth }, v1 => {
        v1.ws("/room", {
          use: [derive(({ headers, query, service }) => ({ who: service + "/" + headers["x-user"] + "/" + query.room }))],
          open: socket => socket.send(socket.data.who + "/" + socket.data.service),
          message: () => {},
        });
      });
    `);
    expect(await connect(url, "/v1/room?room=9", { "x-user": "amp" })).toBe("refused");
    expect(await connect(url, "/v1/room?room=9", { "x-user": "amp", authorization: "key" }))
      .toBe("chat/amp/9/chat");
  });

  test("an upgrade has no body, so middleware reading one sees undefined", async () => {
    const { url } = await start(`
      app.ws("/s", {
        use: guard(({ body }) => body === undefined ? undefined : new Response("body?", { status: 400 })),
        message: (socket, message) => socket.send(message),
      });
    `);
    expect(await connect(url, "/s", {}, "ok")).toBe("ok");
  });

  test("a socket handler without parameters is called without arguments", async () => {
    const { code } = await start(`app.ws("/s", { message: () => {} });`);
    expect(code).not.toContain(")(ws, message)");
  });

  test("a socket or hook hidden in a group callback fails the build", () => {
    const build = (body: string) => () => compileSource(
      app(`app.get("/", () => "a"); app.group("/g", { use: [] }, g => { ${body} });`),
      { entryPath: "src/app.ts" },
    );
    expect(build(`if (Date.now()) g.ws("/s", { message: () => {} });`)).toThrow(/top-level statements/);
    expect(build(`g.onStop(() => {});`)).toThrow(/onStop\(\).*app/);
  });
});
