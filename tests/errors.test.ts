import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CompileError, compileSource } from "@orvox/compiler";

/**
 * `^` marks where the error should point: it is removed before compiling, and
 * the reported line and column have to be the place it was.
 */
const cases: Array<[string, Record<string, string>]> = [
  ["a schema option, at the builder that has it", {
    "app.ts": `app.post("/x", {\n  body: t.object({\n    ok: t.string(),\n    email: ^t.string({ format: "phone" }),\n  }),\n  handler: () => "x",\n});`,
  }],
  ["a schema in another file, in that file", {
    "app.ts": `import { User } from "./schemas.ts";\napp.post("/x", { body: User, handler: () => "x" });`,
    "schemas.ts": `import { t } from "@orvox/core";\n\nexport const User = t.object({\n\tage: ^t.int({ min: 5, max: 1 }),\n});`,
  }],
  ["a context property nothing provides", {
    "app.ts": `app.get("/x", ({ query, ^usr }) => usr);`,
  }],
  ["the same, off a context identifier", {
    "app.ts": `app.get("/x", ctx => {\n  return ^ctx.usr;\n});`,
  }],
  ["middleware in another file", {
    "app.ts": `import { auth } from "./auth.ts";\napp.use(auth);\napp.get("/x", () => "x");`,
    "auth.ts": `import { guard } from "@orvox/core";\nconst check = () => {};\nexport const auth = ^guard(check);`,
  }],
  ["an unknown route option", {
    "app.ts": `app.get("/x", {\n  handler: () => "x",\n  ^cache: 5,\n});`,
  }],
  ["the second of two duplicate routes", {
    "app.ts": `app.get("/x", () => "a");\n^app.get("/x", () => "b");`,
  }],
  ["a route inside a group", {
    "app.ts": `app.group("/a", { use: [] }, a => {\n  ^a.get("/x?y", () => "b");\n});`,
  }],
  ["a route registered in a loop", {
    "app.ts": `app.get("/x", () => "a");\nfor (const path of ["/a"]) {\n  ^app.get(path, () => "b");\n}`,
  }],
  ["a syntax error in the entry", {
    "app.ts": `app.get("/x", () => {\n  return ^);\n});`,
  }],
  ["a syntax error in an imported file", {
    "app.ts": `import { User } from "./schemas.ts";\napp.post("/x", { body: User, handler: () => "x" });`,
    "schemas.ts": `import { t } from "@orvox/core";\nexport const User = t.object({ a: ^};`,
  }],
];

const header = `import { derive, guard, orvox, t } from "@orvox/core";\nconst app = orvox();\n`;

const compileFiles = (files: Record<string, string>): CompileError => {
  try {
    compileSource(files["app.ts"]!, {
      entryPath: "app.ts",
      readModule: specifier => {
        const path = specifier.slice(2);
        return files[path] === undefined ? undefined : { path, text: files[path]! };
      },
    });
  } catch (error) {
    if (error instanceof CompileError) return error;
    throw error;
  }
  throw new Error("It compiled.");
};

for (const [name, marked] of cases) {
  test(`${name} is reported where it is`, () => {
    const files: Record<string, string> = {};
    let expected: object | undefined;
    for (const [file, body] of Object.entries(marked)) {
      const source = file === "app.ts" ? `${header}${body}\nexport default app;\n` : body;
      const lines = source.split("\n");
      const line = lines.findIndex(item => item.includes("^"));
      files[file] = source.replace("^", "");
      if (line >= 0) {
        expected = { file, line: line + 1, column: lines[line]!.indexOf("^") + 1, text: lines[line]!.replace("^", "") };
      }
    }
    expect(compileFiles(files).location).toEqual(expected as never);
  });
}

test("the code and message are what they were without a location", () => {
  const error = compileFiles({ "app.ts": `${header}app.get("/x", { handler: 5 });\nexport default app;` });
  expect([error.code, error.message]).toEqual([
    "ORVOX_INLINE_HANDLER_REQUIRED",
    "Route handlers must be inline arrow or function expressions, or a top-level const holding one.",
  ]);
  expect(compileFiles({ "app.ts": "export default 1;" }).location).toBeUndefined();
});

test("a file that is not TypeScript may still be imported", () => {
  expect(() => compileSource(`${header}import data from "./data.json";\napp.get("/x", () => data);\nexport default app;`, {
    entryPath: "app.ts",
    readModule: () => ({ path: "data.json", text: `{ "a": 1 }` }),
  })).not.toThrow();
});

test("the CLI prints the place and the line, and exits 1", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvox-errors-"));
  try {
    await writeFile(join(directory, "app.ts"), `${header}app.get("/x", {\n\tquery: 1,\n\thandler: () => "x",\n});\nexport default app;\n`, "utf8");
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "..", "packages", "cli", "src", "index.ts"), "build", "app.ts"],
      { cwd: directory, stdout: "pipe", stderr: "pipe" },
    );
    expect(await child.exited).toBe(1);
    expect((await new Response(child.stderr).text()).trimEnd()).toBe([
      "app.ts:4:9 ORVOX_STATIC_SCHEMA_REQUIRED: Schemas must use the imported t builders.",
      "",
      "  4 | \tquery: 1,",
      "      \t       ^",
    ].join("\n"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
