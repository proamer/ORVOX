import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { compile, compileSource, type OpenAPIDocument } from "@orvox/compiler";

const source = `
  import { orvox, t } from "@orvox/core";

  const Page = t.default(t.int({ min: 1, max: 100 }), 20);
  const User = t.object({
    nickname: t.nullable(t.string({ min: 2 })),
    parent: t.nullable(t.object({ id: t.int() })),
    role: t.default(t.enum(["user", "admin"]), "user"),
    tags: t.default(t.array(t.string()), []),
    note: t.default(t.nullable(t.string()), null),
  });

  const app = orvox();
  app.post("/users", { body: User, response: User, handler: ({ body }) => body });
  app.post("/tag", { body: User, handler: ({ body }) => { body.tags.push("seen"); return body.tags; } });
  app.post("/strings", {
    body: t.object({
      slug: t.optional(t.string({ pattern: /^[a-z0-9/-]+$/ })),
      email: t.optional(t.string({ format: "email" })),
      id: t.optional(t.string({ format: "uuid" })),
      day: t.optional(t.string({ format: "date" })),
      at: t.optional(t.string({ format: "date-time" })),
      link: t.optional(t.string({ format: "uri" })),
    }),
    handler: ({ body }) => body,
  });
  app.get("/search/:slug", {
    params: t.object({ slug: t.string({ pattern: /^[a-z]+$/ }) }),
    query: t.object({
      page: Page,
      tag: t.default(t.array(t.string({ min: 2 }), { max: 3 }), []),
      id: t.optional(t.array(t.int())),
      on: t.optional(t.string({ format: "date" })),
    }),
    handler: ({ query }) => query,
  });
  app.get("/need", { query: t.object({ kind: t.array(t.enum(["a", 2]), { min: 1 }) }), handler: ({ query }) => query.kind });
  export default app;
`;

let server: Bun.Server<unknown>;
let directory: string;
let openapi: OpenAPIDocument;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "orvox-values-"));
  const entry = join(directory, "app.ts");
  await writeFile(entry, source, "utf8");
  const output = await compile(entry, { outDir: join(directory, ".orvox") });
  openapi = output.openapi;
  process.env.PORT = "0";
  ({ server } = await import(`${pathToFileURL(output.serverPath).href}?v=${Date.now()}`));
});

afterAll(async () => {
  await server?.stop(true);
  delete process.env.PORT;
  await rm(directory, { recursive: true, force: true });
});

const post = async (path: string, body: unknown) => {
  const response = await fetch(new URL(path, server.url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return response.json();
};
const get = async (path: string) => (await fetch(new URL(path, server.url))).json();
const issue = (result: { issues?: Array<{ path: string; code: string }> }) =>
  result.issues && [result.issues[0]!.path, result.issues[0]!.code];

describe("nullable and default", () => {
  test("null is a value a nullable property may hold, and nothing else may", async () => {
    expect(await post("/users", { nickname: null, parent: { id: 1 }, role: "admin", tags: ["x"], note: "n" }))
      .toEqual({ nickname: null, parent: { id: 1 }, role: "admin", tags: ["x"], note: "n" });
    expect(issue(await post("/users", { nickname: "a", parent: null }))).toEqual(["$.nickname", "min_length"]);
    expect(issue(await post("/users", { nickname: null, parent: { id: "1" } }))).toEqual(["$.parent.id", "invalid_type"]);
    expect(issue(await post("/users", { nickname: null, parent: null, role: null }))).toEqual(["$.role", "invalid_value"]);
    // nullable is not optional
    expect(issue(await post("/users", { parent: null }))).toEqual(["$.nickname", "required"]);
  });

  test("a missing property takes its default, and each request gets its own", async () => {
    expect(await post("/users", { nickname: null, parent: null }))
      .toEqual({ nickname: null, parent: null, role: "user", tags: [], note: null });
    expect(await post("/tag", { nickname: null, parent: null })).toEqual(["seen"]);
    expect(await post("/tag", { nickname: null, parent: null })).toEqual(["seen"]);
  });

  test("the document says what a client may leave out, and what it always gets back", () => {
    const operation = openapi.paths["/users"]!.post as any;
    const request = operation.requestBody.content["application/json"].schema;
    const response = operation.responses["200"].content["application/json"].schema;
    expect(request.required).toEqual(["nickname", "parent"]);
    expect(response.required).toEqual(["nickname", "parent", "role", "tags", "note"]);
    expect(request.properties.nickname).toEqual({ anyOf: [{ type: "string", minLength: 2 }, { type: "null" }] });
    expect(request.properties.role).toEqual({ enum: ["user", "admin"], default: "user" });
  });
});

describe("string pattern and format", () => {
  const cases: Array<[string, string[], string[]]> = [
    ["slug", ["a-b/9"], ["", "A", "a b"]],
    ["email", ["a.b+c@mail.example.com"], ["a", "a@", "@b.co", "a@localhost", "a b@c.co", "a@b..co", "a@-b.co"]],
    ["id", ["3f2504e0-4f89-11d3-9a0c-0305e82c3301", "3F2504E0-4F89-11D3-9A0C-0305E82C3301"], ["3f2504e04f8911d39a0c0305e82c3301", "g"]],
    ["day", ["2024-02-29", "0001-01-01"], ["2026-02-29", "2026-02-30", "2026-13-01", "2026-00-10", "2026-1-1", "2026-01-01T00:00:00Z"]],
    ["at", ["2026-01-31T23:59:59Z", "2026-01-31T00:00:00.123+07:00"], ["2026-02-30T00:00:00Z", "2026-01-31T24:00:00Z", "2026-01-31T23:59:59", "2026-01-31 23:59:59Z", "2026-01-31T23:60:00Z", "2026-01-31T00:00:00+25:00"]],
    ["link", ["https://a.co/x?y=1", "mailto:a@b.co"], ["/x", "a.co", "https://", "https://a b", " https://a.co"]],
  ];
  for (const [name, good, bad] of cases) {
    test(`${name} accepts what it should and names the property when it does not`, async () => {
      for (const value of good) expect(await post("/strings", { [name]: value })).toEqual({ [name]: value });
      for (const value of bad) {
        expect([value, issue(await post("/strings", { [name]: value }))]).toEqual([value, [`$.${name}`, "invalid_format"]]);
      }
    });
  }

  test("a long hostile string is refused quickly", async () => {
    const started = performance.now();
    await post("/strings", { email: "a@" + "a-".repeat(50_000) });
    await post("/strings", { link: "a:" + " ".repeat(100_000) });
    await post("/strings", { at: "2026-01-31T00:00:00." + "1".repeat(100_000) });
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("both reach the document, and params and query are checked the same way", async () => {
    const properties = (openapi.paths["/strings"]!.post as any).requestBody.content["application/json"].schema.properties;
    expect(properties.slug).toEqual({ type: "string", pattern: "^[a-z0-9/-]+$" });
    expect(properties.at).toEqual({ type: "string", format: "date-time" });
    expect(issue(await get("/search/A"))).toEqual(["$.slug", "invalid_format"]);
    expect(issue(await get("/search/a?on=2026-02-30"))).toEqual(["$.on", "invalid_format"]);
  });
});

describe("arrays and defaults in the query", () => {
  test("a repeated parameter becomes a converted array", async () => {
    expect(await get("/search/a?tag=aa&tag=bb&id=1&id=2&page=3")).toEqual({ page: 3, tag: ["aa", "bb"], id: [1, 2] });
    expect(await get("/search/a")).toEqual({ page: 20, tag: [] });
    expect(await get("/need?kind=a&kind=2")).toEqual(["a", 2]);
  });

  test("an issue names the item, and bounds count items", async () => {
    expect(issue(await get("/search/a?tag=aa&tag=b"))).toEqual(["$.tag[1]", "min_length"]);
    expect(issue(await get("/search/a?id=1&id=x"))).toEqual(["$.id[1]", "invalid_type"]);
    expect(issue(await get("/search/a?tag=aa&tag=aa&tag=aa&tag=aa"))).toEqual(["$.tag", "max_items"]);
    expect(issue(await get("/need"))).toEqual(["$.kind", "required"]);
    expect(issue(await get("/search/a?page=0"))).toEqual(["$.page", "min_value"]);
  });

  test("the parameter is documented as an array with its default", () => {
    const parameters = (openapi.paths["/search/{slug}"]!.get as any).parameters;
    expect(parameters.find((item: any) => item.name === "tag")).toEqual({
      name: "tag", in: "query", required: false,
      schema: { type: "array", items: { type: "string", minLength: 2 }, maxItems: 3, default: [] },
    });
  });
});

describe("what the compiler refuses", () => {
  const build = (route: string) => () => compileSource(`
    import { orvox, t } from "@orvox/core";
    const app = orvox();
    ${route}
    export default app;
  `, { entryPath: "src/app.ts" });
  const body = (schema: string) => build(`app.post("/x", { body: ${schema}, handler: () => "x" });`);
  const refusals: Array<[string, () => unknown, RegExp]> = [
    ["a default its own schema rejects", body(`t.object({ n: t.default(t.int({ max: 5 }), 9) })`), /t\.default\(\).*\$: Expected a value less than or equal to 5/],
    ["a default that has to be run", body(`t.object({ n: t.default(t.int(), Date.now()) })`), /literal/],
    ["a default on something that is not a property", body(`t.array(t.default(t.int(), 1))`), /t\.default\(\).*property/],
    ["a default on the whole body", body(`t.default(t.object({}), {})`), /t\.default\(\).*property/],
    ["optional inside nullable", body(`t.object({ n: t.nullable(t.optional(t.int())) })`), /t\.optional\(t\.nullable/],
    ["optional inside default", body(`t.object({ n: t.default(t.optional(t.int()), 1) })`), /t\.default\(\)/],
    ["a flag the document cannot carry", body(`t.object({ s: t.string({ pattern: /a/i }) })`), /flag/],
    ["a pattern that is not a regex literal", body(`t.object({ s: t.string({ pattern: "a" }) })`), /regular expression literal/],
    ["a pattern that does not parse", body(`t.object({ s: t.string({ pattern: /(?<a>x)(?<a>y)/ }) })`), /pattern/],
    ["an unknown format", body(`t.object({ s: t.string({ format: "phone" }) })`), /email.*uuid.*date-time/],
    ["a pattern on a number", body(`t.object({ s: t.int({ pattern: /1/ }) })`), /Unsupported schema option "pattern"/],
    ["an object in the query", build(`app.get("/x", { query: t.object({ o: t.object({}) }), handler: () => "x" });`), /Query parameter "o"/],
    ["an array of arrays in the query", build(`app.get("/x", { query: t.object({ o: t.array(t.array(t.int())) }), handler: () => "x" });`), /Query parameter "o"/],
    ["null in the query", build(`app.get("/x", { query: t.object({ o: t.nullable(t.int()) }), handler: () => "x" });`), /Query parameter "o"/],
    ["an array in the path", build(`app.get("/x/:o", { params: t.object({ o: t.array(t.int()) }), handler: () => "x" });`), /Path param "o"/],
  ];
  for (const [name, run, message] of refusals) test(name, () => { expect(run).toThrow(message); });
});
