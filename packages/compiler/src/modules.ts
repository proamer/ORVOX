import { dirname, resolve } from "node:path";
import ts from "typescript";
import { refuseSyntaxErrors } from "./errors.ts";

export type ModuleReader = (specifier: string, fromPath: string) =>
  { path: string; text: string } | undefined;

/** What a name refers to once every import and re-export has been followed. */
export type Origin =
  | { kind: "value"; file: ts.SourceFile; name: string; initializer?: ts.Expression }
  | { kind: "type"; file: ts.SourceFile; name: string; alias: ts.TypeAliasDeclaration }
  | { kind: "module"; file: ts.SourceFile }
  /** A package, or a file whose declarations the compiler cannot read. */
  | { kind: "external"; from: string; name: string };

/** `const Task` and `type Task` are different things that share a name. */
type Space = "value" | "type";

const slash = (value: string) => value.replaceAll("\\", "/");

/** Every name a declaration binds, destructuring included. */
export const bindingNames = (name: ts.BindingName, into: Set<string>) => {
  if (ts.isIdentifier(name)) {
    into.add(name.text);
    return;
  }
  for (const element of name.elements) {
    if (ts.isBindingElement(element)) bindingNames(element.name, into);
  }
};

/** The runtime names a top-level statement declares. */
export const declaredNames = (statement: ts.Statement) => {
  const names = new Set<string>();
  if (ts.isVariableStatement(statement)) {
    for (const declaration of statement.declarationList.declarations) {
      bindingNames(declaration.name, names);
    }
  } else if (
    (ts.isFunctionDeclaration(statement) ||
      ts.isClassDeclaration(statement) ||
      ts.isEnumDeclaration(statement)) &&
    statement.name
  ) {
    names.add(statement.name.text);
  }
  return names;
};

export type Modules = ReturnType<typeof createModules>;

/**
 * Resolves names the way the language does: in the file that wrote them.
 *
 * Every node carries the file it was parsed from, so an identifier is enough to
 * know which scope to look in. That is what keeps two modules with a private
 * `check` apart -- a single table of names cannot.
 *
 * Schemas and middleware are consumed at build time, so following them across a
 * module boundary costs nothing at runtime.
 */
export const createModules = (entry: ts.SourceFile, read: ModuleReader | undefined) => {
  /** Names that came from a relative import the reader could not open. */
  const unresolved = new Map<string, string>();
  const files = new Map<string, ts.SourceFile>([[slash(entry.fileName), entry]]);
  const opened = new Map<string, ts.SourceFile | undefined>();

  const open = (specifier: string, from: ts.SourceFile) => {
    const request = `${from.fileName}\0${specifier}`;
    if (opened.has(request)) return opened.get(request);
    const source = read?.(specifier, from.fileName);
    let file: ts.SourceFile | undefined;
    if (source) {
      const path = slash(source.path);
      file = files.get(path);
      if (!file) {
        file = ts.createSourceFile(
          source.path,
          source.text,
          ts.ScriptTarget.Latest,
          true,
          ts.ScriptKind.TS,
        );
        // Anything can be imported; only TypeScript is expected to parse as it.
        // Before it is remembered, so asking again is refused again.
        if (/\.[cm]?ts$/.test(path)) refuseSyntaxErrors(file);
        files.set(path, file);
      }
    }
    opened.set(request, file);
    return file;
  };

  const declared = (file: ts.SourceFile, name: string, space: Space): Origin | undefined => {
    for (const statement of file.statements) {
      if (space === "type") {
        if (ts.isTypeAliasDeclaration(statement) && statement.name.text === name) {
          return { kind: "type", file, name, alias: statement };
        }
        continue;
      }
      if (!declaredNames(statement).has(name)) continue;
      const declaration = ts.isVariableStatement(statement)
        ? statement.declarationList.declarations.find(item =>
            ts.isIdentifier(item.name) && item.name.text === name)
        : undefined;
      return {
        kind: "value",
        file,
        name,
        ...(declaration?.initializer ? { initializer: declaration.initializer } : {}),
      };
    }
    return undefined;
  };

  /** Follows `name` into the module a specifier points at; `*` is the module itself. */
  const through = (
    file: ts.SourceFile,
    specifier: ts.Expression,
    name: string,
    space: Space,
    seen: Set<string>,
  ): Origin | undefined => {
    if (!ts.isStringLiteral(specifier)) return undefined;
    if (!specifier.text.startsWith(".")) return { kind: "external", from: specifier.text, name };
    const target = open(specifier.text, file);
    if (!target) {
      if (read) unresolved.set(name, specifier.text);
      return {
        kind: "external",
        from: slash(resolve(dirname(file.fileName), specifier.text)),
        name,
      };
    }
    return name === "*" ? { kind: "module", file: target } : exported(target, name, space, seen);
  };

  const exported = (
    file: ts.SourceFile,
    name: string,
    space: Space,
    seen: Set<string>,
  ): Origin | undefined => {
    const key = `${file.fileName}\0${name}`;
    if (seen.has(key)) return undefined;
    seen.add(key);
    for (const statement of file.statements) {
      if (ts.isExportAssignment(statement) && !statement.isExportEquals && name === "default") {
        return ts.isIdentifier(statement.expression)
          ? lookup(file, statement.expression.text, space, seen)
          : { kind: "value", file, name, initializer: statement.expression };
      }
      if (!ts.isExportDeclaration(statement) || !statement.exportClause) continue;
      if (ts.isNamespaceExport(statement.exportClause)) {
        if (statement.exportClause.name.text !== name) continue;
        return through(file, statement.moduleSpecifier!, "*", space, seen);
      }
      for (const element of statement.exportClause.elements) {
        if (element.name.text !== name) continue;
        const inner = (element.propertyName ?? element.name).text;
        return statement.moduleSpecifier
          ? through(file, statement.moduleSpecifier, inner, space, seen)
          : lookup(file, inner, space, seen);
      }
    }
    const own = declared(file, name, space);
    if (own) return own;
    if (name === "default") return undefined;
    for (const statement of file.statements) {
      if (!ts.isExportDeclaration(statement) || statement.exportClause) continue;
      // Nothing says which star a name came from, so a package behind one is not
      // an answer -- only a declaration that was actually found is.
      const found = through(file, statement.moduleSpecifier!, name, space, seen);
      if (found && found.kind !== "external") return found;
    }
    return undefined;
  };

  /** What `name` means at the top level of `file`. */
  const lookup = (
    file: ts.SourceFile,
    name: string,
    space: Space = "value",
    seen = new Set<string>(),
  ): Origin | undefined => {
    const own = declared(file, name, space);
    if (own) return own;
    for (const statement of file.statements) {
      if (!ts.isImportDeclaration(statement) || !statement.importClause) continue;
      const { name: byDefault, namedBindings: bindings } = statement.importClause;
      let imported: string | undefined;
      if (byDefault?.text === name) imported = "default";
      else if (bindings && ts.isNamespaceImport(bindings)) {
        if (bindings.name.text === name) imported = "*";
      } else if (bindings) {
        const element = bindings.elements.find(item => item.name.text === name);
        if (element) imported = (element.propertyName ?? element.name).text;
      }
      if (!imported) continue;
      const found = through(file, statement.moduleSpecifier, imported, space, seen);
      if (found) {
        const missing = unresolved.get(imported);
        if (missing && found.kind === "external" && found.from !== missing) {
          unresolved.set(name, missing);
        }
        return found;
      }
      // Readable, but the name is nothing the compiler can follow: a JSON module,
      // say. Where it lives is still enough to tell two of them apart.
      const specifier = (statement.moduleSpecifier as ts.StringLiteral).text;
      return {
        kind: "external",
        from: slash(open(specifier, file)?.fileName ?? specifier),
        name: imported,
      };
    }
    return undefined;
  };

  /** What `X` or `namespace.X` refers to, read from the file it was written in. */
  const origin = (node: ts.Expression): Origin | undefined => {
    if (ts.isIdentifier(node)) return lookup(node.getSourceFile(), node.text);
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      const base = lookup(node.getSourceFile(), node.expression.text);
      return base?.kind === "module"
        ? exported(base.file, node.name.text, "value", new Set())
        : undefined;
    }
    return undefined;
  };

  return {
    entry,
    unresolved,
    lookup,
    /** True for something that names a declaration rather than being one. */
    isReference: (node: ts.Expression): node is ts.Identifier | ts.PropertyAccessExpression =>
      ts.isIdentifier(node) || (ts.isPropertyAccessExpression(node) && !!origin(node)),
    /** The expression a reference was declared with, if the compiler can read it. */
    initializer: (node: ts.Expression) => {
      const found = origin(node);
      return found?.kind === "value" ? found.initializer : undefined;
    },
    /** `t`, `guard`, and the rest -- by what was imported, not what it was renamed to. */
    orvoxExport: (node: ts.Expression) => {
      const found = ts.isIdentifier(node) ? origin(node) : undefined;
      return found?.kind === "external" && ["@orvox/core", "@orvox/schema"].includes(found.from)
        ? found.name
        : undefined;
    },
  };
};
