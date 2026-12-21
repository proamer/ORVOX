import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { compile } from "@orvox/compiler";

let directory: string | undefined;
let server: Bun.Server<unknown> | undefined;

afterEach(async () => {
  await server?.stop(true);
  server = undefined;
  delete process.env.PORT;
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

const start = async (routes: string) => {
  directory = await mkdtemp(join(tmpdir(), "orvox-edges-"));
  const entry = join(directory, "app.ts");
  await writeFile(entry, `
    import { orvox, t } from "@orvox/core";
    const app = orvox();
    ${routes}
    export default app;
  `, "utf8");
  const result = await compile(entry, { outDir: join(directory, ".orvox") });
  process.env.PORT = "0";
  ({ server } = await import(`${pathToFileURL(result.serverPath).href}?r=${Date.now()}`));
  return { url: server!.url, code: result.code };
};

test("a handler that returns nothing answers 204", async () => {
  const { url } = await start(`
    const seen = new Map<string, string>();
    app.delete("/block", () => { seen.clear(); });
    app.get("/lookup/:id", ({ params }) => seen.get(params.id));
    app.get("/null", () => { return null; });
  `);
  const block = await fetch(new URL("/block", url), { method: "DELETE" });
  expect([block.status, await block.text()]).toEqual([204, ""]);
  expect((await fetch(new URL("/lookup/a", url))).status).toBe(204);
  // null is a JSON value, not an absence
  const none = await fetch(new URL("/null", url));
  expect([none.status, await none.text()]).toEqual([200, "null"]);
});

test("an error hook that returns nothing still answers 500", async () => {
  const { url } = await start(`
    app.get("/boom", () => { throw new Error("secret"); });
    app.onError(() => {});
  `);
  const response = await fetch(new URL("/boom", url));
  expect([response.status, await response.text()]).toEqual([500, "Internal Server Error"]);
});

test("a wildcard path answers 405 for the methods it does not have", async () => {
  const { url } = await start(`
    app.get("/files/*", () => "wild");
    app.post("/files/one", () => "one");
    app.get("/plain", () => "plain");
  `);
  expect(await (await fetch(new URL("/files/a/b", url))).text()).toBe("wild");
  const post = await fetch(new URL("/files/a/b", url), { method: "POST" });
  expect([post.status, post.headers.get("allow")]).toEqual([405, "GET, HEAD, OPTIONS"]);
  // the exact path is more specific, so it answers for itself
  const put = await fetch(new URL("/files/one", url), { method: "PUT" });
  expect([put.status, put.headers.get("allow")]).toEqual([405, "POST, OPTIONS"]);
  expect((await fetch(new URL("/other", url))).status).toBe(404);
});

test("onRequest without a parameter is called without an argument", async () => {
  const { code } = await start(`
    app.onRequest(() => {});
    app.get("/x", ({ query }) => query);
  `);
  expect(code).not.toContain(")(req);");
});
