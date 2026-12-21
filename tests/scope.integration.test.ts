import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { compile } from "@orvox/compiler";

/**
 * Names mean what they mean in the file that wrote them. Everything reachable
 * from the entry used to land in one map keyed by bare name, so two modules that
 * each had a private `check` shared whichever was read first -- and the admin
 * route ran the user guard.
 */
let directory: string | undefined;
let server: Bun.Server<unknown> | undefined;

afterEach(async () => {
  await server?.stop(true);
  server = undefined;
  delete process.env.PORT;
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

const build = async (files: Record<string, string>) => {
  directory = await mkdtemp(join(tmpdir(), "orvox-scope-"));
  for (const [name, contents] of Object.entries(files)) {
    await writeFile(join(directory, name), contents, "utf8");
  }
  return compile(join(directory, "app.ts"), { outDir: join(directory, ".orvox") });
};

const start = async (files: Record<string, string>) => {
  const result = await build(files);
  process.env.PORT = "0";
  ({ server } = await import(`${pathToFileURL(result.serverPath).href}?s=${Date.now()}`));
  return { url: server!.url, code: result.code };
};

const json = (body: unknown) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

const guardModule = (key: string, name: string) => `
  import { guard } from "@orvox/core";
  const check = guard(({ headers }) =>
    headers.authorization === "${key}" ? undefined : new Response("no", { status: 401 }));
  export const ${name} = [check];
`;

test("two modules with a private guard of the same name keep their own", async () => {
  const { url } = await start({
    "user.ts": guardModule("user", "userOnly"),
    "admin.ts": guardModule("admin", "adminOnly"),
    "app.ts": `
      import { orvox } from "@orvox/core";
      import { userOnly } from "./user.ts";
      import { adminOnly } from "./admin.ts";
      const app = orvox();
      app.get("/me", { use: userOnly, handler: () => "me" });
      app.get("/admin", { use: adminOnly, handler: () => "admin" });
      export default app;
    `,
  });
  const status = async (path: string, authorization: string) =>
    (await fetch(new URL(path, url), { headers: { authorization } })).status;

  expect(await status("/admin", "user")).toBe(401);
  expect(await status("/admin", "admin")).toBe(200);
  expect(await status("/me", "user")).toBe(200);
  expect(await status("/me", "admin")).toBe(401);
});

test("two modules with a private schema of the same name keep their own", async () => {
  const { url } = await start({
    "a.ts": `
      import { t } from "@orvox/core";
      const Name = t.string({ max: 100 });
      export const A = t.object({ name: Name });
    `,
    "b.ts": `
      import { t } from "@orvox/core";
      const Name = t.string({ max: 5 });
      export const B = t.object({ name: Name });
    `,
    "app.ts": `
      import { orvox } from "@orvox/core";
      import { A } from "./a.ts";
      import { B } from "./b.ts";
      const app = orvox();
      app.post("/a", { body: A, handler: ({ body }) => body });
      app.post("/b", { body: B, handler: ({ body }) => body });
      export default app;
    `,
  });
  const name = "x".repeat(20);
  expect((await fetch(new URL("/a", url), json({ name }))).status).toBe(200);
  expect((await fetch(new URL("/b", url), json({ name }))).status).toBe(400);
});

test("the same schema name in the entry does not capture an imported module's", async () => {
  const { url } = await start({
    "b.ts": `
      import { t } from "@orvox/core";
      const Name = t.string({ max: 5 });
      export const B = t.object({ name: Name });
    `,
    "app.ts": `
      import { orvox, t } from "@orvox/core";
      import { B } from "./b.ts";
      const Name = t.string();
      const app = orvox();
      app.post("/a", { body: t.object({ name: Name }), handler: ({ body }) => body });
      app.post("/b", { body: B, handler: ({ body }) => body });
      export default app;
    `,
  });
  expect((await fetch(new URL("/b", url), json({ name: "x".repeat(20) }))).status).toBe(400);
  expect((await fetch(new URL("/a", url), json({ name: "x".repeat(20) }))).status).toBe(200);
});

const schemaModule = `
  import { t } from "@orvox/core";
  export const A = t.object({ a: t.string() });
`;

test.each([
  ["a barrel", { "index.ts": `export { A } from "./s.ts";` }, `import { A } from "./index.ts";`, "A"],
  ["a renaming barrel", { "index.ts": `export { A as Z } from "./s.ts";` }, `import { Z } from "./index.ts";`, "Z"],
  ["export *", { "index.ts": `export * from "./s.ts";` }, `import { A } from "./index.ts";`, "A"],
  ["import then export", { "index.ts": `import { A } from "./s.ts"; export { A };` }, `import { A } from "./index.ts";`, "A"],
  ["a namespace import", {}, `import * as s from "./s.ts";`, "s.A"],
  ["a default export", { "d.ts": `import { A } from "./s.ts"; export default A;` }, `import D from "./d.ts";`, "D"],
  ["a second alias of one export", {}, `import { A } from "./s.ts"; import { A as B } from "./s.ts";`, "B"],
])("a schema resolves through %s", async (_label, files, imports, reference) => {
  const { url, code } = await start({
    "s.ts": schemaModule,
    ...files,
    "app.ts": `
      import { orvox } from "@orvox/core";
      ${imports}
      const app = orvox();
      app.post("/x", { body: ${reference}, handler: ({ body }) => body });
      export default app;
    `,
  });
  expect((await fetch(new URL("/x", url), json({ a: 1 }))).status).toBe(400);
  expect((await fetch(new URL("/x", url), json({ a: "ok" }))).status).toBe(200);
  // compiled into checks, so nothing is left to import
  expect(code).not.toContain("import ");
});

test("handlers in different files may share an import", async () => {
  const { url, code } = await start({
    "db.ts": `export type Row = { id: string }; export const db = new Map<string, Row>([["a", { id: "a" }]]);`,
    "index.ts": `export { db } from "./db.ts";`,
    "users.ts": `import { db } from "./db.ts"; export const getUser = () => db.get("a");`,
    "posts.ts": `import { db, type Row } from "./db.ts"; export const getPost = (): Row => db.get("a")!;`,
    // the same binding again, through a barrel this time
    "tags.ts": `import { db } from "./index.ts"; export const getTag = () => db.get("a");`,
    "app.ts": `
      import { orvox } from "@orvox/core";
      import type { Row } from "./db.ts";
      import { getUser } from "./users.ts";
      import { getPost } from "./posts.ts";
      import { getTag } from "./tags.ts";
      const fallback: Row = { id: "none" };
      const app = orvox();
      app.get("/users", getUser);
      app.get("/posts", getPost);
      app.get("/tags", getTag);
      app.get("/none", () => fallback.id);
      export default app;
    `,
  });
  for (const path of ["/users", "/posts", "/tags"]) {
    expect(await (await fetch(new URL(path, url))).json()).toEqual({ id: "a" });
  }
  expect(await (await fetch(new URL("/none", url))).text()).toBe("none");
  expect(code.match(/import \{ db/g)).toHaveLength(1);
});

test("an inlined helper that collides with one in the entry fails the build", async () => {
  // It used to emit both and die at startup with "fmt has already been declared".
  await expect(build({
    "users.ts": `const fmt = (x: string) => "users " + x; export const getUser = () => fmt("a");`,
    "app.ts": `
      import { orvox } from "@orvox/core";
      import { getUser } from "./users.ts";
      const fmt = (x: string) => "entry " + x;
      const app = orvox();
      app.get("/users", getUser);
      app.get("/", () => fmt("b"));
      export default app;
    `,
  })).rejects.toThrow(/"fmt" is declared in both .*app\.ts and .*users\.ts/);
});

test("a type only a helper's signature names comes over with the helper", async () => {
  const { code } = await build({
    "db.ts": `
      type Id = string;
      export type Row = { id: Id };
      export const rows: Row[] = [{ id: "a" }];
    `,
    "users.ts": `
      import { rows, type Row } from "./db.ts";
      const present = (row: Row): { id: string } => ({ id: row.id });
      export const list = () => rows.map(present);
    `,
    "app.ts": `
      import { orvox } from "@orvox/core";
      import { list } from "./users.ts";
      const app = orvox();
      app.get("/users", list);
      export default app;
    `,
  });
  expect(code).toMatch(/type Row = \{\s*id: Id;?\s*\}/);
  expect(code).toMatch(/type Id = string/);
});
