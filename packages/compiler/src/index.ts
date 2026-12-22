import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import ts from "typescript";
import { at, CompileError, locate, refuseSyntaxErrors } from "./errors.ts";
import {
  bindingNames,
  createModules,
  declaredNames,
  type ModuleReader,
  type Modules,
} from "./modules.ts";
import {
  emitStringMapValidation,
  emitValidation,
  isWireValue,
  MISPLACED_DEFAULT,
  parseSchemaExpression,
  propertyToOpenAPI,
  schemaToOpenAPI,
  schemaToTypeText,
  type SchemaIR,
} from "./schema.ts";

export { CompileError, type SourceLocation } from "./errors.ts";
export type { ModuleReader } from "./modules.ts";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type ResponseMode =
  | "static"
  | "text"
  | "json"
  | "response"
  | "dynamic";

export type RouteNeeds = {
  body: boolean;
  query: boolean;
  headers: string[] | false;
  cookies: boolean;
  server: boolean;
  rawRequest: boolean;
};

export type MiddlewareManifestEntry =
  | { kind: "header"; name: string; value: string }
  | { kind: "guard" }
  | { kind: "derive"; keys: string[] };

export type RouteManifestEntry = {
  method: HttpMethod;
  path: string;
  params: string[];
  needs: RouteNeeds;
  middleware: MiddlewareManifestEntry[];
  responseMode: ResponseMode;
  schema?: SchemaIR;
  querySchema?: SchemaIR;
  paramsSchema?: SchemaIR;
  responseSchema?: SchemaIR;
};

export type RoutesManifest = {
  version: 1;
  entry: string;
  routes: RouteManifestEntry[];
};

export type AnalysisWarning = {
  code: string;
  route: string;
  message: string;
};

export type AnalysisReport = {
  version: 1;
  entry: string;
  warnings: AnalysisWarning[];
};

export type CompileSourceOptions = {
  entryPath: string;
  outputPath?: string;
  /**
   * Opens a relative import so schemas and middleware can live in their own
   * files. `compile()` supplies a filesystem-backed one; without it only the
   * entry file's declarations are visible.
   */
  readModule?: ModuleReader;
};

export type CompileResult = {
  code: string;
  manifest: RoutesManifest;
  analysis: AnalysisReport;
  openapi: OpenAPIDocument;
};

export type OpenAPIDocument = {
  openapi: "3.1.0";
  info: { title: string; version: string };
  paths: Record<string, Record<string, unknown>>;
};

export type CompileFilesResult = CompileResult & {
  serverPath: string;
  manifestPath: string;
  analysisPath: string;
  openapiPath: string;
};

type HandlerNode = ts.ArrowFunction | ts.FunctionExpression;

type CompiledMiddleware =
  | { kind: "header"; name: string; value: string }
  | { kind: "guard"; handler: HandlerNode }
  | { kind: "derive"; handler: HandlerNode; keys: string[] };

/** What one handler reads. The manifest's `needs` is the union over a route. */
type ContextReads = RouteNeeds & { params: boolean };

/** Middleware placed on a route, knowing what it reads there. */
type PlacedMiddleware =
  | Extract<CompiledMiddleware, { kind: "header" }>
  | (Exclude<CompiledMiddleware, { kind: "header" }> & { reads: ContextReads });

/** Everything that has to happen before a handler -- or an upgrade -- runs. */
type RequestPlan = {
  needs: RouteNeeds;
  middlewareNodes: PlacedMiddleware[];
  schema?: SchemaIR;
  querySchema?: SchemaIR;
  paramsSchema?: SchemaIR;
};

type CompiledRoute = RouteManifestEntry & RequestPlan & {
  handler: HandlerNode;
  raw: boolean;
};

type RuntimeHooks = {
  maxRequestBodySize: number;
  openapi: { title: string; version: string };
  onRequest?: HandlerNode;
  onError?: HandlerNode;
  onStop?: HandlerNode;
};

type CompiledWebSocketRoute = RequestPlan & {
  path: string;
  open?: HandlerNode;
  message: HandlerNode;
  close?: HandlerNode;
};

const routeMethods = new Map<string, HttpMethod>([
  ["get", "GET"],
  ["post", "POST"],
  ["put", "PUT"],
  ["patch", "PATCH"],
  ["delete", "DELETE"],
]);

const emptyNeeds = (): RouteNeeds => ({
  body: false,
  query: false,
  headers: false,
  cookies: false,
  server: false,
  rawRequest: false,
});

const slash = (value: string) => value.replaceAll("\\", "/");

const unwrap = (expression: ts.Expression): ts.Expression => {
  while (ts.isParenthesizedExpression(expression)) {
    expression = expression.expression;
  }
  return expression;
};

const isHandler = (node: ts.Node | undefined): node is HandlerNode =>
  !!node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));

const isStaticValue = (input: ts.Expression): boolean => {
  const expression = unwrap(input);
  if (
    ts.isStringLiteralLike(expression) ||
    ts.isNumericLiteral(expression) ||
    expression.kind === ts.SyntaxKind.TrueKeyword ||
    expression.kind === ts.SyntaxKind.FalseKeyword ||
    expression.kind === ts.SyntaxKind.NullKeyword
  ) {
    return true;
  }
  if (ts.isPrefixUnaryExpression(expression)) {
    return (
      [ts.SyntaxKind.MinusToken, ts.SyntaxKind.PlusToken].includes(
        expression.operator,
      ) && ts.isNumericLiteral(expression.operand)
    );
  }
  if (ts.isArrayLiteralExpression(expression)) {
    return expression.elements.every(
      element => ts.isExpression(element) && isStaticValue(element),
    );
  }
  if (ts.isObjectLiteralExpression(expression)) {
    return expression.properties.every(
      property =>
        ts.isPropertyAssignment(property) &&
        !ts.isComputedPropertyName(property.name) &&
        isStaticValue(property.initializer),
    );
  }
  return false;
};

const isTextExpression = (input: ts.Expression) => {
  const expression = unwrap(input);
  return (
    ts.isStringLiteralLike(expression) ||
    ts.isTemplateExpression(expression) ||
    ts.isNoSubstitutionTemplateLiteral(expression)
  );
};

const isJsonExpression = (input: ts.Expression) => {
  const expression = unwrap(input);
  return (
    ts.isObjectLiteralExpression(expression) ||
    ts.isArrayLiteralExpression(expression) ||
    ts.isNumericLiteral(expression) ||
    expression.kind === ts.SyntaxKind.TrueKeyword ||
    expression.kind === ts.SyntaxKind.FalseKeyword ||
    expression.kind === ts.SyntaxKind.NullKeyword
  );
};

const isResponseExpression = (input: ts.Expression) => {
  const expression = unwrap(input);
  if (
    ts.isNewExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    expression.expression.text === "Response"
  ) {
    return true;
  }
  return (
    ts.isCallExpression(expression) &&
    ts.isPropertyAccessExpression(expression.expression) &&
    ts.isIdentifier(expression.expression.expression) &&
    expression.expression.expression.text === "Response"
  );
};

const inferResponseMode = (handler: HandlerNode): ResponseMode => {
  if (ts.isBlock(handler.body)) return "dynamic";
  const expression = unwrap(handler.body);
  if (handler.parameters.length === 0 && isStaticValue(expression)) {
    return "static";
  }
  if (isResponseExpression(expression)) return "response";
  if (isTextExpression(expression)) return "text";
  if (isJsonExpression(expression)) return "json";
  return "dynamic";
};

const pathParams = (path: string) => {
  const params: string[] = [];
  for (const segment of path.split("/")) {
    if (!segment.startsWith(":")) continue;
    const name = segment.slice(1);
    if (!/^[A-Za-z_$][\w$]*$/.test(name)) {
      throw new CompileError(
        "ORVOX_INVALID_PATH_PARAM",
        `Invalid route parameter "${name}" in "${path}".`,
      );
    }
    if (params.includes(name)) {
      throw new CompileError(
        "ORVOX_DUPLICATE_PATH_PARAM",
        `Duplicate route parameter "${name}" in "${path}".`,
      );
    }
    params.push(name);
  }
  return params;
};

const validatePath = (path: string) => {
  if (!path.startsWith("/") || path.includes("?") || path.includes("#")) {
    throw new CompileError(
      "ORVOX_INVALID_PATH",
      `Route path must start with "/" and exclude query/hash: "${path}".`,
    );
  }
  pathParams(path);
};

const routePattern = (path: string) =>
  path
    .split("/")
    .map(segment => (segment.startsWith(":") ? ":" : segment))
    .join("/");

const hookNames: ReadonlySet<string> = new Set(["onRequest", "onError", "onStop"]);

const isCallTo = (node: ts.Node, target: string, method: string): node is ts.CallExpression =>
  ts.isCallExpression(node) &&
  ts.isPropertyAccessExpression(node.expression) &&
  ts.isIdentifier(node.expression.expression) &&
  node.expression.expression.text === target &&
  node.expression.name.text === method;

const appRouteCall = (node: ts.Node, appName: string) => {
  if (!ts.isCallExpression(node)) return undefined;
  const callee = node.expression;
  if (
    !ts.isPropertyAccessExpression(callee) ||
    !ts.isIdentifier(callee.expression) ||
    callee.expression.text !== appName
  ) {
    return undefined;
  }
  return routeMethods.has(callee.name.text) || callee.name.text === "raw"
    ? node
    : undefined;
};

const literalText = (node: ts.Node | undefined, code: string, message: string) => {
  if (!node || !ts.isStringLiteralLike(node)) {
    throw new CompileError(code, message);
  }
  return node.text;
};

const literalNumber = (node: ts.Expression | undefined) => {
  if (!node) return undefined;
  node = unwrap(node);
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (
    ts.isPrefixUnaryExpression(node) &&
    ts.isNumericLiteral(node.operand) &&
    [ts.SyntaxKind.MinusToken, ts.SyntaxKind.PlusToken].includes(node.operator)
  ) {
    const value = Number(node.operand.text);
    return node.operator === ts.SyntaxKind.MinusToken ? -value : value;
  }
  return undefined;
};

const accessName = (node: ts.Node) => {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (
    ts.isElementAccessExpression(node) &&
    node.argumentExpression &&
    ts.isStringLiteralLike(node.argumentExpression)
  ) {
    return node.argumentExpression.text;
  }
  return undefined;
};

const collectHeaderNames = (
  handler: HandlerNode,
  localNames: Set<string>,
  contextName?: string,
) => {
  const names: string[] = [];
  const add = (name: string) => {
    name = name.toLowerCase();
    if (!names.includes(name)) names.push(name);
  };
  const isBase = (node: ts.Node) => {
    if (ts.isIdentifier(node) && localNames.has(node.text)) return true;
    if (!contextName) return false;
    return (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === contextName &&
      accessName(node) === "headers"
    );
  };
  const visit = (node: ts.Node) => {
    if (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      isBase(node.expression)
    ) {
      add(accessName(node) ?? "*");
    } else if (isBase(node)) {
      const parent = node.parent;
      const consumedByAccess =
        (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
        parent.expression === node;
      if (!consumedByAccess) add("*");
    }
    ts.forEachChild(node, visit);
  };
  visit(handler.body);
  return names;
};

const contextNeeds = (
  handler: HandlerNode,
  raw: boolean,
  route: string,
  warnings: AnalysisWarning[],
  extensions: ReadonlySet<string> = new Set(),
): ContextReads => {
  const needs: ContextReads = { ...emptyNeeds(), params: false };
  if (raw) {
    needs.rawRequest = true;
    needs.server = handler.parameters.length > 1;
    return needs;
  }
  const parameter = handler.parameters[0];
  if (!parameter) return needs;
  const mark = (key: string, node: ts.Node) => {
    if (key === "params") needs.params = true;
    else if (key === "body") needs.body = true;
    else if (key === "query") needs.query = true;
    else if (key === "cookies") needs.cookies = true;
    else if (key === "request" || key === "rawRequest") needs.rawRequest = true;
    else if (key === "server") needs.server = true;
    else if (key !== "headers" && !extensions.has(key)) {
      throw new CompileError(
        "ORVOX_UNSUPPORTED_CONTEXT",
        `Context property "${key}" is not declared by this route.`,
        locate(node),
      );
    }
  };
  if (ts.isIdentifier(parameter.name)) {
    const contextName = parameter.name.text;
    let conservative = false;
    const visit = (node: ts.Node) => {
      if (
        (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === contextName
      ) {
        const key = accessName(node);
        if (key) mark(key, node);
        else conservative = true;
      } else if (ts.isIdentifier(node) && node.text === contextName) {
        const parent = node.parent;
        const directAccess =
          (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
          parent.expression === node;
        if (!directAccess) conservative = true;
      }
      ts.forEachChild(node, visit);
    };
    visit(handler.body);
    const headerNames = collectHeaderNames(handler, new Set(), contextName);
    if (headerNames.length) needs.headers = headerNames;
    if (conservative) {
      needs.params = true;
      needs.body = true;
      needs.query = true;
      needs.headers = ["*"];
      needs.cookies = true;
      needs.rawRequest = true;
      needs.server = true;
      warnings.push({
        code: "ORVOX_CONSERVATIVE_CONTEXT",
        route,
        message: "Dynamic context access materializes all request data.",
      });
    }
    return needs;
  }
  if (!ts.isObjectBindingPattern(parameter.name)) {
    throw new CompileError(
      "ORVOX_UNSUPPORTED_CONTEXT",
      "Handler context must be an object binding pattern or identifier.",
    );
  }
  const headerLocals = new Set<string>();
  for (const element of parameter.name.elements) {
    if (element.dotDotDotToken || !ts.isIdentifier(element.name)) {
      throw new CompileError(
        "ORVOX_UNSUPPORTED_CONTEXT",
        "Nested and rest context bindings are not supported in v0.1.",
        locate(element),
      );
    }
    const key = element.propertyName ?? element.name;
    const keyText =
      ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : "";
    mark(keyText, element);
    if (keyText === "headers") headerLocals.add(element.name.text);
  }
  const headerNames = collectHeaderNames(handler, headerLocals);
  if (headerLocals.size) needs.headers = headerNames.length ? headerNames : ["*"];
  return needs;
};

const mergeNeeds = (target: RouteNeeds, source: RouteNeeds) => {
  target.body ||= source.body;
  target.query ||= source.query;
  target.cookies ||= source.cookies;
  target.server ||= source.server;
  target.rawRequest ||= source.rawRequest;
  if (source.headers) {
    if (!target.headers) target.headers = [];
    if (source.headers.includes("*") || target.headers.includes("*")) {
      target.headers = ["*"];
    } else {
      for (const name of source.headers) {
        if (!target.headers.includes(name)) target.headers.push(name);
      }
    }
  }
};

const findAppName = (sourceFile: ts.SourceFile) => {
  const orvoxBindings = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== "@orvox/core"
    ) {
      continue;
    }
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      if ((element.propertyName ?? element.name).text === "orvox") {
        orvoxBindings.add(element.name.text);
      }
    }
  }

  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (
        ts.isIdentifier(declaration.name) &&
        declaration.initializer &&
        ts.isCallExpression(declaration.initializer) &&
        ts.isIdentifier(declaration.initializer.expression) &&
        orvoxBindings.has(declaration.initializer.expression.text)
      ) {
        return declaration.name.text;
      }
    }
  }
  throw new CompileError(
    "ORVOX_APP_REQUIRED",
    'Expected a top-level "const app = orvox()" declaration.',
  );
};

const deriveKeys = (handler: HandlerNode) => {
  let output: ts.Expression | undefined;
  if (!ts.isBlock(handler.body)) output = unwrap(handler.body);
  else {
    const returns = handler.body.statements.filter(ts.isReturnStatement);
    if (returns.length === 1 && returns[0]!.expression) output = unwrap(returns[0]!.expression);
  }
  if (!output || !ts.isObjectLiteralExpression(output)) {
    throw new CompileError(
      "ORVOX_STATIC_DERIVE_REQUIRED",
      "derive() handlers must return an object literal directly.",
    );
  }
  const keys: string[] = [];
  for (const property of output.properties) {
    let name: string | undefined;
    if (
      (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) &&
      (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name))
    ) name = property.name.text;
    if (!name) {
      throw new CompileError(
        "ORVOX_STATIC_DERIVE_REQUIRED",
        "derive() results must use static properties without spreads.",
        locate(property),
      );
    }
    if (keys.includes(name)) {
      throw new CompileError("ORVOX_DERIVE_KEY", `Duplicate derived context key "${name}".`, locate(property));
    }
    keys.push(name);
  }
  return keys;
};

const parseMiddleware = (
  input: ts.Expression,
  modules: Modules,
  usedDeclarations: Set<string>,
  resolving = new Set<ts.Node>(),
): CompiledMiddleware =>
  at(input, () => readMiddleware(input, modules, usedDeclarations, resolving));

const readMiddleware = (
  input: ts.Expression,
  modules: Modules,
  usedDeclarations: Set<string>,
  resolving: Set<ts.Node>,
): CompiledMiddleware => {
  input = unwrap(input);
  if (modules.isReference(input)) {
    const name = input.getText();
    const initializer = modules.initializer(input);
    if (!initializer) {
      throw new CompileError(
        "ORVOX_STATIC_MIDDLEWARE_REQUIRED",
        `Middleware "${name}" must be a top-level const.`,
      );
    }
    if (resolving.has(initializer)) {
      throw new CompileError("ORVOX_MIDDLEWARE_CYCLE", `Middleware "${name}" references itself.`);
    }
    if (input.getSourceFile() === modules.entry) usedDeclarations.add(name);
    resolving.add(initializer);
    const middleware = parseMiddleware(initializer, modules, usedDeclarations, resolving);
    resolving.delete(initializer);
    return middleware;
  }
  const kind = ts.isCallExpression(input) ? modules.orvoxExport(input.expression) : undefined;
  if (!ts.isCallExpression(input) || (kind !== "header" && kind !== "guard" && kind !== "derive")) {
    throw new CompileError(
      "ORVOX_STATIC_MIDDLEWARE_REQUIRED",
      "Middleware must use an imported header(), guard(), or derive() builder.",
    );
  }
  if (kind === "header") {
    const name = literalText(
      input.arguments[0],
      "ORVOX_LITERAL_HEADER_REQUIRED",
      "Middleware header names must be string literals.",
    ).toLowerCase();
    const value = literalText(
      input.arguments[1],
      "ORVOX_LITERAL_HEADER_REQUIRED",
      "Middleware header values must be string literals.",
    );
    try {
      new Headers([[name, value]]);
    } catch {
      throw new CompileError("ORVOX_INVALID_HEADER", `Invalid response header "${name}".`);
    }
    return { kind, name, value };
  }
  const handler = input.arguments[0];
  if (!isHandler(handler)) {
    throw new CompileError(
      "ORVOX_INLINE_MIDDLEWARE_REQUIRED",
      `${kind}() handlers must be inline arrow or function expressions.`,
    );
  }
  return kind === "guard"
    ? { kind, handler }
    : { kind, handler, keys: deriveKeys(handler) };
};

const parseMiddlewareInput = (
  input: ts.Expression | undefined,
  modules: Modules,
  usedDeclarations: Set<string>,
) => {
  if (!input) return [];
  input = unwrap(input);
  if (modules.isReference(input)) {
    const initializer = modules.initializer(input);
    if (initializer && ts.isArrayLiteralExpression(unwrap(initializer))) {
      if (input.getSourceFile() === modules.entry) usedDeclarations.add(input.getText());
      input = unwrap(initializer);
    }
  }
  const expressions = ts.isArrayLiteralExpression(input)
    ? input.elements.map(element => {
        if (!ts.isExpression(element) || ts.isSpreadElement(element)) {
          throw new CompileError(
            "ORVOX_STATIC_MIDDLEWARE_REQUIRED",
            "Middleware arrays cannot contain spreads.",
            locate(element),
          );
        }
        return element;
      })
    : [input];
  return expressions.map(expression =>
    parseMiddleware(expression, modules, usedDeclarations),
  );
};

const middlewareManifest = (middleware: CompiledMiddleware[]): MiddlewareManifestEntry[] =>
  middleware.map(item => item.kind === "header"
    ? { kind: item.kind, name: item.name, value: item.value }
    : item.kind === "derive"
      ? { kind: item.kind, keys: item.keys }
      : { kind: item.kind });

const joinRoutePath = (prefix: string, path: string) => {
  if (!prefix || prefix === "/") return path;
  return path === "/" ? prefix : `${prefix}${path}`;
};


const BODY_READERS = ["json", "text", "arrayBuffer", "formData", "blob", "bytes"];

/**
 * A declared body schema makes the emitted route call `req.json()`, which
 * consumes the stream. A handler that then reads the body again off `request`
 * gets an empty one -- it compiles, and 500s on every request. The compiler can
 * see both facts, so it should say so instead.
 */
const rereadsBody = (handler: HandlerNode): string | undefined => {
  const parameter = handler.parameters[0];
  if (!parameter || !ts.isObjectBindingPattern(parameter.name)) return undefined;
  let local: string | undefined;
  for (const element of parameter.name.elements) {
    const key = element.propertyName ?? element.name;
    if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && key.text === "request") {
      if (ts.isIdentifier(element.name)) local = element.name.text;
    }
  }
  if (!local) return undefined;

  let found: string | undefined;
  const visit = (node: ts.Node) => {
    if (
      !found &&
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === local
    ) {
      const property = node.name.text;
      if (property === "body") found = "request.body";
      else if (BODY_READERS.includes(property)) found = `request.${property}()`;
    }
    ts.forEachChild(node, visit);
  };
  visit(handler.body);
  return found;
};

const parseRoutes = (
  sourceFile: ts.SourceFile,
  appName: string,
  warnings: AnalysisWarning[],
  modules: Modules,
) => {
  /** Follows a top-level const to the literal it holds, so paths and prefixes can be shared. */
  const literalFrom = (node: ts.Expression | undefined, code: string, message: string) => {
    const resolved = node && (modules.initializer(unwrap(node)) ?? node);
    return literalText(resolved && unwrap(resolved), code, message);
  };
  const usedSchemas = new Set<string>();
  const parseSchema = (input: ts.Expression) => {
    const schema = parseSchemaExpression(input, modules, usedSchemas, (code, message) => {
      throw new CompileError(code, message);
    });
    if (schema.kind === "default") throw new CompileError("ORVOX_SCHEMA_OPTION", MISPLACED_DEFAULT);
    return schema;
  };
  const usedMiddleware = new Set<string>();
  const addGroup = (
    call: ts.CallExpression,
    parentPrefix: string,
    parentMiddleware: CompiledMiddleware[],
  ) => {
    const localPrefix = literalFrom(
      call.arguments[0],
      "ORVOX_LITERAL_GROUP_PREFIX_REQUIRED",
      "Group prefixes must be string literals, or a top-level const holding one.",
    );
    validatePath(localPrefix);
    if (localPrefix.length > 1 && localPrefix.endsWith("/")) {
      throw new CompileError("ORVOX_INVALID_GROUP_PREFIX", "Group prefixes cannot end with a slash.");
    }
    const prefix = joinRoutePath(parentPrefix, localPrefix);
    const options = call.arguments[1] && unwrap(call.arguments[1]);
    if (!options || !ts.isObjectLiteralExpression(options)) {
      throw new CompileError("ORVOX_STATIC_GROUP_REQUIRED", "Group options must be an object literal.");
    }
    let groupUse: ts.Expression | undefined;
    for (const property of options.properties) {
      if (
        !ts.isPropertyAssignment(property) ||
        (!ts.isIdentifier(property.name) && !ts.isStringLiteralLike(property.name)) ||
        property.name.text !== "use"
      ) {
        throw new CompileError("ORVOX_STATIC_GROUP_REQUIRED", "Group options only support a static use property.", locate(property));
      }
      groupUse = property.initializer;
    }
    const configure = call.arguments[2];
    if (!isHandler(configure) || !ts.isBlock(configure.body)) {
      throw new CompileError("ORVOX_STATIC_GROUP_REQUIRED", "Group callbacks must be inline function blocks.");
    }
    const groupParameter = configure.parameters[0]?.name;
    if (!groupParameter || !ts.isIdentifier(groupParameter)) {
      throw new CompileError("ORVOX_STATIC_GROUP_REQUIRED", "Group callbacks require an identifier parameter.");
    }
    // Middleware accumulates outward-in: a nested group runs everything its
    // ancestors declared, then its own.
    const groupMiddleware = [
      ...parentMiddleware,
      ...parseMiddlewareInput(groupUse, modules, usedMiddleware),
    ];
    const directGroupCalls = new Set<ts.CallExpression>();
    for (const groupStatement of configure.body.statements) {
      if (!ts.isExpressionStatement(groupStatement)) continue;
      const expression = unwrap(groupStatement.expression);
      if (isCallTo(expression, groupParameter.text, "group")) {
        directGroupCalls.add(expression);
        at(expression, () => addGroup(expression, prefix, groupMiddleware));
        continue;
      }
      if (isCallTo(expression, groupParameter.text, "ws")) {
        directGroupCalls.add(expression);
        at(expression, () => addWebSocket(expression, prefix, groupMiddleware));
        continue;
      }
      const groupCall = appRouteCall(groupStatement.expression, groupParameter.text);
      if (!groupCall) continue;
      directGroupCalls.add(groupCall);
      at(groupCall, () => addRoute(groupCall, prefix, groupMiddleware));
    }
    const inspectGroup = (node: ts.Node) => {
      const groupCall = appRouteCall(node, groupParameter.text);
      if (groupCall && !directGroupCalls.has(groupCall)) {
        throw new CompileError(
          "ORVOX_STATIC_ROUTE_REQUIRED",
          "Routes must be registered as top-level statements.",
          locate(node),
        );
      }
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === groupParameter.text &&
        !directGroupCalls.has(node)
      ) {
        const called = node.expression.name.text;
        if (called === "use") {
          throw new CompileError(
            "ORVOX_STATIC_DSL_REQUIRED",
            "group.use() is not supported; declare middleware in the group options.",
            locate(node),
          );
        }
        if (called === "group") {
          throw new CompileError(
            "ORVOX_STATIC_DSL_REQUIRED",
            "Nested groups must be registered as top-level statements of their group.",
            locate(node),
          );
        }
        if (called === "ws") {
          throw new CompileError(
            "ORVOX_STATIC_DSL_REQUIRED",
            "WebSocket routes must be registered as top-level statements of their group.",
            locate(node),
          );
        }
        if (hookNames.has(called)) {
          throw new CompileError(
            "ORVOX_STATIC_DSL_REQUIRED",
            `${called}() covers the whole server; register it on the app, not a group.`,
            locate(node),
          );
        }
      }
      ts.forEachChild(node, inspectGroup);
    };
    inspectGroup(configure.body);
  };

  const directAppCalls = new Set<ts.CallExpression>();
  const seen = new Set<string>();
  const patterns = new Map<string, string>();
  const routes: CompiledRoute[] = [];

  /** Works out what each middleware reads here, given what the ones before it derived. */
  const placeMiddleware = (nodes: CompiledMiddleware[], key: string) => {
    const needs = emptyNeeds();
    const extensions = new Set<string>();
    const placed = nodes.map((middleware): PlacedMiddleware => {
      if (middleware.kind === "header") return middleware;
      const reads = at(middleware.handler, () =>
        contextNeeds(middleware.handler, false, key, warnings, extensions));
      mergeNeeds(needs, reads);
      if (middleware.kind === "derive") {
        for (const name of middleware.keys) extensions.add(name);
      }
      return { ...middleware, reads };
    });
    return { needs, extensions, placed };
  };

  const websockets: CompiledWebSocketRoute[] = [];
  const addWebSocket = (
    call: ts.CallExpression,
    prefix: string,
    inheritedMiddleware: CompiledMiddleware[],
  ) => {
    const path = joinRoutePath(prefix, literalFrom(
      call.arguments[0],
      "ORVOX_LITERAL_PATH_REQUIRED",
      "WebSocket paths must be string literals, or a top-level const holding one.",
    ));
    validatePath(path);
    if (pathParams(path).length) {
      throw new CompileError(
        "ORVOX_STATIC_WEBSOCKET_PATH_REQUIRED",
        "WebSocket paths cannot contain parameters.",
      );
    }
    if (websockets.some(item => item.path === path)) {
      throw new CompileError("ORVOX_DUPLICATE_WEBSOCKET", `Duplicate WebSocket route: "${path}".`);
    }
    const options = call.arguments[1] && unwrap(call.arguments[1]);
    if (!options || !ts.isObjectLiteralExpression(options)) {
      throw new CompileError("ORVOX_STATIC_WEBSOCKET_REQUIRED", "WebSocket handlers must be an object literal.");
    }
    const handlers = new Map<string, HandlerNode>();
    let use: ts.Expression | undefined;
    for (const property of options.properties) {
      const name = ts.isPropertyAssignment(property) &&
        (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name))
        ? property.name.text
        : undefined;
      if (name === "use") {
        use = (property as ts.PropertyAssignment).initializer;
        continue;
      }
      if (
        !name ||
        !["open", "message", "close"].includes(name) ||
        !isHandler((property as ts.PropertyAssignment).initializer)
      ) {
        throw new CompileError(
          "ORVOX_STATIC_WEBSOCKET_REQUIRED",
          "WebSocket open, message, and close handlers must be inline functions.",
          locate(property),
        );
      }
      if (handlers.has(name)) {
        throw new CompileError("ORVOX_WEBSOCKET_HANDLER", `Duplicate WebSocket ${name} handler.`, locate(property));
      }
      handlers.set(name, (property as ts.PropertyAssignment).initializer as HandlerNode);
    }
    const message = handlers.get("message");
    if (!message) {
      throw new CompileError("ORVOX_WEBSOCKET_HANDLER", "WebSocket routes require a message handler.");
    }
    const { needs, placed } = placeMiddleware(
      [...inheritedMiddleware, ...parseMiddlewareInput(use, modules, usedMiddleware)],
      `GET ${path}`,
    );
    // An upgrade is a GET without a body, so there is nothing to parse.
    needs.body = false;
    websockets.push({
      path,
      needs,
      middlewareNodes: placed,
      message,
      ...(handlers.get("open") ? { open: handlers.get("open")! } : {}),
      ...(handlers.get("close") ? { close: handlers.get("close")! } : {}),
    });
  };

  const addRoute = (
    call: ts.CallExpression,
    prefix: string,
    inheritedMiddleware: CompiledMiddleware[],
  ) => {
    const callee = call.expression as ts.PropertyAccessExpression;
    const raw = callee.name.text === "raw";
    const method = raw
      ? literalText(
          call.arguments[0],
          "ORVOX_LITERAL_METHOD_REQUIRED",
          "Raw route methods must be string literals.",
        ).toUpperCase()
      : routeMethods.get(callee.name.text)!;
    if (!(["GET", "POST", "PUT", "PATCH", "DELETE"] as string[]).includes(method)) {
      throw new CompileError(
        "ORVOX_UNSUPPORTED_METHOD",
        `Unsupported HTTP method "${method}".`,
      );
    }
    const localPath = literalFrom(
      call.arguments[raw ? 1 : 0],
      "ORVOX_LITERAL_PATH_REQUIRED",
      "Route paths must be string literals, or a top-level const holding one.",
    );
    const path = joinRoutePath(prefix, localPath);
    validatePath(path);
    const routeInput = call.arguments[raw ? 2 : 1];
    let handler: ts.Expression | undefined = routeInput;
    let schema: SchemaIR | undefined;
    let querySchema: SchemaIR | undefined;
    let paramsSchema: SchemaIR | undefined;
    let responseSchema: SchemaIR | undefined;
    let routeMiddleware: CompiledMiddleware[] = [];
    if (!raw && routeInput && ts.isObjectLiteralExpression(unwrap(routeInput))) {
      const options = unwrap(routeInput) as ts.ObjectLiteralExpression;
      const properties = new Map<string, ts.Expression>();
      for (const property of options.properties) {
        if (
          !ts.isPropertyAssignment(property) ||
          (!ts.isIdentifier(property.name) && !ts.isStringLiteralLike(property.name))
        ) {
          throw new CompileError(
            "ORVOX_STATIC_ROUTE_OPTIONS_REQUIRED",
            "Route options must use static property assignments.",
            locate(property),
          );
        }
        if (!["handler", "body", "query", "params", "response", "use"].includes(property.name.text)) {
          throw new CompileError(
            "ORVOX_ROUTE_OPTION",
            `Unsupported route option "${property.name.text}".`,
            locate(property),
          );
        }
        properties.set(property.name.text, property.initializer);
      }
      handler = properties.get("handler");
      const bodySchema = properties.get("body");
      if (bodySchema) {
        schema = parseSchema(bodySchema);
      }
      const queryOption = properties.get("query");
      if (queryOption) {
        querySchema = parseSchema(queryOption);
        if (querySchema.kind !== "object") {
          throw new CompileError("ORVOX_ROUTE_OPTION", "A query schema must be t.object().", locate(queryOption));
        }
        for (const property of querySchema.properties) {
          if (!isWireValue(property.schema.kind === "array" ? property.schema.items : property.schema)) {
            throw new CompileError(
              "ORVOX_ROUTE_OPTION",
              `Query parameter "${property.name}" must be a primitive, literal, or enum, or an array of one.`,
              locate(queryOption),
            );
          }
        }
      }
      const paramsOption = properties.get("params");
      if (paramsOption) {
        paramsSchema = parseSchema(paramsOption);
        if (paramsSchema.kind !== "object") {
          throw new CompileError("ORVOX_ROUTE_OPTION", "A params schema must be t.object().", locate(paramsOption));
        }
        const declared = new Set(pathParams(path));
        for (const property of paramsSchema.properties) {
          if (!declared.has(property.name)) {
            throw new CompileError(
              "ORVOX_ROUTE_OPTION",
              `Path "${path}" declares no param "${property.name}".`,
              locate(paramsOption),
            );
          }
          // A matched route always supplies every param in its path, so an
          // optional one describes a state the router cannot produce.
          if (!property.required) {
            throw new CompileError(
              "ORVOX_ROUTE_OPTION",
              `Path param "${property.name}" cannot be optional.`,
              locate(paramsOption),
            );
          }
          if (!isWireValue(property.schema)) {
            throw new CompileError(
              "ORVOX_ROUTE_OPTION",
              `Path param "${property.name}" must be a primitive, literal, or enum.`,
              locate(paramsOption),
            );
          }
        }
      }
      const responseOption = properties.get("response");
      if (responseOption) {
        responseSchema = parseSchema(responseOption);
      }
      routeMiddleware = parseMiddlewareInput(
        properties.get("use"),
        modules,
        usedMiddleware,
      );
    }
    // A handler named by a top-level const is still statically readable: resolve
    // it the way schemas and middleware already resolve, and let the declaration
    // be erased once its body has been inlined.
    const reference = handler && unwrap(handler);
    if (reference && modules.isReference(reference)) {
      const name = reference.getText();
      const initializer = modules.initializer(reference);
      if (!initializer) {
        throw new CompileError(
          "ORVOX_INLINE_HANDLER_REQUIRED",
          `Route handler "${name}" must be a top-level const holding a function expression.`,
          locate(reference),
        );
      }
      if (!isHandler(unwrap(initializer))) {
        throw new CompileError(
          "ORVOX_INLINE_HANDLER_REQUIRED",
          `Route handler "${name}" must hold an arrow or function expression.`,
          locate(reference),
        );
      }
      if (reference.getSourceFile() === modules.entry) usedSchemas.add(name);
      handler = unwrap(initializer);
    }
    if (!isHandler(handler)) {
      throw new CompileError(
        "ORVOX_INLINE_HANDLER_REQUIRED",
        "Route handlers must be inline arrow or function expressions, or a top-level const holding one.",
        handler && locate(handler),
      );
    }
    const key = `${method} ${path}`;
    if (seen.has(key)) {
      throw new CompileError(
        "ORVOX_DUPLICATE_ROUTE",
        `Duplicate route: ${method} "${path}".`,
      );
    }
    seen.add(key);
    const patternKey = `${method} ${routePattern(path)}`;
    const existingPattern = patterns.get(patternKey);
    if (existingPattern) {
      throw new CompileError(
        "ORVOX_AMBIGUOUS_ROUTE",
        `Ambiguous route pattern: ${method} "${path}" conflicts with "${existingPattern}".`,
      );
    }
    patterns.set(patternKey, path);
    const { needs, extensions, placed: middlewareNodes } = placeMiddleware(
      raw ? [] : [...inheritedMiddleware, ...routeMiddleware],
      key,
    );
    let responseMode = raw ? "response" : inferResponseMode(handler);
    if (
      responseMode === "static" &&
      middlewareNodes.some(item => item.kind !== "header") &&
      !ts.isBlock(handler.body)
    ) {
      responseMode = isTextExpression(handler.body) ? "text" : "json";
    }
    if (!raw && ts.isBlock(handler.body)) {
      warnings.push({
        code: "ORVOX_BLOCK_HANDLER_FALLBACK",
        route: key,
        message: "Block handler uses the conservative response adapter in v0.1.",
      });
    }
    mergeNeeds(needs, contextNeeds(handler, raw, key, warnings, extensions));
    if (schema) {
      needs.body = true;
      const reread = rereadsBody(handler);
      if (reread) {
        throw new CompileError(
          "ORVOX_UNSUPPORTED_CONTEXT",
          `The body of "${key}" is already parsed by its body schema; ${reread} would read an empty stream.`,
          locate(handler),
        );
      }
    }
    for (const middleware of needs.body ? middlewareNodes : []) {
      const consumed = middleware.kind !== "header" && rereadsBody(middleware.handler);
      if (consumed) {
        throw new CompileError(
          "ORVOX_UNSUPPORTED_CONTEXT",
          `Middleware on "${key}" reads ${consumed}, which leaves nothing for the route to parse; read it from request.clone() instead.`,
          locate(middleware.handler),
        );
      }
    }
    if (querySchema) needs.query = true;
    routes.push({
      method: method as HttpMethod,
      path,
      params: pathParams(path),
      needs,
      middleware: middlewareManifest(middlewareNodes),
      responseMode,
      handler,
      raw,
      middlewareNodes,
      ...(schema ? { schema } : {}),
      ...(querySchema ? { querySchema } : {}),
      ...(paramsSchema ? { paramsSchema } : {}),
      ...(responseSchema ? { responseSchema } : {}),
    });
  };

  let globalMiddleware: CompiledMiddleware[] = [];
  for (const statement of sourceFile.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) continue;
    const call = statement.expression;
    if (
      !ts.isPropertyAccessExpression(call.expression) ||
      !ts.isIdentifier(call.expression.expression) ||
      call.expression.expression.text !== appName
    ) continue;
    const name = call.expression.name.text;
    if (![...routeMethods.keys(), "raw", "use", "group", "ws"].includes(name)) continue;
    directAppCalls.add(call);
    if (name === "ws") {
      at(call, () => addWebSocket(call, "", globalMiddleware));
      continue;
    }
    if (name === "use") {
      const covered = routes[routes.length - 1] ?? websockets[websockets.length - 1];
      if (covered) {
        warnings.push({
          code: "ORVOX_LATE_GLOBAL_MIDDLEWARE",
          route: `${"method" in covered ? covered.method : "GET"} ${covered.path}`,
          message: "app.use() only applies to routes declared after it.",
        });
      }
      globalMiddleware = [
        ...globalMiddleware,
        ...parseMiddlewareInput(call.arguments[0], modules, usedMiddleware),
      ];
      continue;
    }
    if (name !== "group") {
      at(call, () => addRoute(call, "", globalMiddleware));
      continue;
    }

    at(call, () => addGroup(call, "", globalMiddleware));
  }

  const inspectNested = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === appName &&
      [...routeMethods.keys(), "raw", "use", "group", "ws"].includes(node.expression.name.text) &&
      !directAppCalls.has(node)
    ) {
      if (routeMethods.has(node.expression.name.text) || node.expression.name.text === "raw") {
        throw new CompileError(
          "ORVOX_STATIC_ROUTE_REQUIRED",
          "Routes must be registered as top-level statements.",
          locate(node),
        );
      }
      throw new CompileError(
        "ORVOX_STATIC_DSL_REQUIRED",
        node.expression.name.text === "ws"
          ? "WebSocket routes must be registered as top-level statements."
          : "Middleware and groups must be registered as top-level statements.",
        locate(node),
      );
    }
    ts.forEachChild(node, inspectNested);
  };
  inspectNested(sourceFile);

  const globalHeaders = new Map<string, string>();
  for (const middleware of globalMiddleware) {
    if (middleware.kind === "header") globalHeaders.set(middleware.name, middleware.value);
  }

  return {
    routes,
    websockets,
    globalHeaders,
    usedSchemas: new Set([...usedSchemas, ...usedMiddleware]),
  };
};

const parseRuntime = (sourceFile: ts.SourceFile, appName: string) => {
  // The spec describes the user's API, not this compiler, so the version has to
  // come from them. "0.0.0" is the honest placeholder until it does.
  const hooks: RuntimeHooks = {
    maxRequestBodySize: 1_048_576,
    openapi: { title: "ORVOX API", version: "0.0.0" },
  };
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (
        !ts.isIdentifier(declaration.name) ||
        declaration.name.text !== appName ||
        !declaration.initializer ||
        !ts.isCallExpression(declaration.initializer)
      ) continue;
      const options = declaration.initializer.arguments[0] && unwrap(declaration.initializer.arguments[0]);
      if (!options) continue;
      if (!ts.isObjectLiteralExpression(options)) {
        throw new CompileError("ORVOX_STATIC_OPTIONS_REQUIRED", "orvox() options must be an object literal.", locate(options));
      }
      for (const property of options.properties) {
        if (
          !ts.isPropertyAssignment(property) ||
          (!ts.isIdentifier(property.name) && !ts.isStringLiteralLike(property.name)) ||
          !["maxRequestBodySize", "openapi"].includes(property.name.text)
        ) {
          throw new CompileError(
            "ORVOX_SERVER_OPTION",
            "Only maxRequestBodySize and openapi are supported in orvox() options.",
            locate(property),
          );
        }
        if (property.name.text === "openapi") {
          const document = unwrap(property.initializer);
          if (!ts.isObjectLiteralExpression(document)) {
            throw new CompileError("ORVOX_SERVER_OPTION", "openapi must be an object literal.", locate(property));
          }
          for (const field of document.properties) {
            // Read the name first so `{ version }` shorthand reports the value
            // problem it actually has instead of looking like an unknown key.
            const named = ts.isPropertyAssignment(field) || ts.isShorthandPropertyAssignment(field);
            const name = named && (ts.isIdentifier(field.name) || ts.isStringLiteralLike(field.name))
              ? field.name.text
              : undefined;
            if (!name || !["title", "version"].includes(name)) {
              throw new CompileError("ORVOX_SERVER_OPTION", "openapi accepts only title and version.", locate(field));
            }
            const message = `openapi.${name} must be a non-empty string literal.`;
            if (!ts.isPropertyAssignment(field)) {
              throw new CompileError("ORVOX_SERVER_OPTION", message, locate(field));
            }
            const text = at(field, () =>
              literalText(unwrap(field.initializer), "ORVOX_SERVER_OPTION", message));
            if (!text) throw new CompileError("ORVOX_SERVER_OPTION", message, locate(field));
            hooks.openapi[name as "title" | "version"] = text;
          }
          continue;
        }
        const value = literalNumber(property.initializer);
        if (value === undefined || !Number.isSafeInteger(value) || value <= 0) {
          throw new CompileError(
            "ORVOX_SERVER_OPTION",
            "maxRequestBodySize must be a positive integer literal.",
            locate(property),
          );
        }
        hooks.maxRequestBodySize = value;
      }
    }
  }

  const directCalls = new Set<ts.CallExpression>();
  for (const statement of sourceFile.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) continue;
    const call = statement.expression;
    if (
      !ts.isPropertyAccessExpression(call.expression) ||
      !ts.isIdentifier(call.expression.expression) ||
      call.expression.expression.text !== appName
    ) continue;
    const name = call.expression.name.text;
    if (!hookNames.has(name)) continue;
    directCalls.add(call);
    const handler = call.arguments[0];
    if (!isHandler(handler)) {
      throw new CompileError(
        "ORVOX_INLINE_HOOK_REQUIRED",
        `${name}() handlers must be inline arrow or function expressions.`,
        locate(call),
      );
    }
    if (hooks[name as "onRequest" | "onError" | "onStop"]) {
      throw new CompileError("ORVOX_DUPLICATE_HOOK", `Duplicate ${name}() hook.`, locate(call));
    }
    hooks[name as "onRequest" | "onError" | "onStop"] = handler;
  }

  const inspectNested = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === appName &&
      hookNames.has(node.expression.name.text) &&
      !directCalls.has(node)
    ) {
      throw new CompileError(
        "ORVOX_STATIC_DSL_REQUIRED",
        "Hooks must be registered as top-level statements.",
        locate(node),
      );
    }
    ts.forEachChild(node, inspectNested);
  };
  inspectNested(sourceFile);
  return hooks;
};

const isDefaultAppExport = (statement: ts.Statement, appName: string) =>
  ts.isExportAssignment(statement) &&
  !statement.isExportEquals &&
  ts.isIdentifier(statement.expression) &&
  statement.expression.text === appName;

const rewriteRelativeModule = (
  statement: ts.Statement,
  entryPath: string,
  outputPath: string,
) => {
  const rewrite = (specifier: ts.Expression | undefined) => {
    if (
      !specifier ||
      !ts.isStringLiteral(specifier) ||
      !specifier.text.startsWith(".")
    ) {
      return specifier;
    }
    const target = resolve(dirname(resolve(entryPath)), specifier.text);
    let next = slash(relative(dirname(resolve(outputPath)), target));
    if (!next.startsWith(".")) next = `./${next}`;
    return ts.factory.createStringLiteral(next);
  };
  if (ts.isImportDeclaration(statement)) {
    return ts.factory.updateImportDeclaration(
      statement,
      statement.modifiers,
      statement.importClause,
      rewrite(statement.moduleSpecifier)!,
      statement.attributes,
    );
  }
  if (ts.isExportDeclaration(statement)) {
    return ts.factory.updateExportDeclaration(
      statement,
      statement.modifiers,
      statement.isTypeOnly,
      statement.exportClause,
      rewrite(statement.moduleSpecifier),
      statement.attributes,
    );
  }
  return statement;
};

/**
 * Free identifiers -- the ones that could name a top-level declaration.
 *
 * Two things it has to see past. A name position (`{ caller: 1 }`, `row.caller`)
 * is not a reference, and neither is a shadowed one: the emitted handler for a
 * derive is `({ caller }) => caller`, whose `caller` is its own parameter. Counting
 * either kept every `const caller = derive(() => ({ caller }))` -- the natural way
 * to write one -- and dragged @orvox/core into the deployed file with it.
 *
 * Parent links are unavailable (the source is parsed without them and the emitted
 * nodes are synthetic), so scope is tracked on the way down instead.
 */

/**
 * The file a node was parsed from. The printer slices original text -- template
 * literals especially -- out of the source file it is handed, so printing a node
 * from another module against the entry file splices in whatever characters
 * happen to sit at those offsets. That corrupts the output silently.
 */
const ownerFile = (node: ts.Node, fallback: ts.SourceFile): ts.SourceFile => {
  try {
    return node.getSourceFile() ?? fallback;
  } catch {
    return fallback;
  }
};


/**
 * Rewrites `Infer<typeof S>` into the shape S describes, wherever it appears --
 * alone, or inside something larger like `Infer<typeof S> & { id: string }`.
 *
 * Done on printed text rather than on nodes: a node parsed from a scratch file
 * carries that file's offsets, and the printer slices original text from
 * whatever source file it is handed, so synthesising one produced output spliced
 * together from unrelated characters.
 */
const expandInferText = (text: string, schemaTypes: ReadonlyMap<string, string>) => {
  let result = text;
  for (const [name, type] of schemaTypes) {
    // the printer writes exactly this, so no pattern matching is needed
    result = result.split(`Infer<typeof ${name}>`).join(type);
  }
  return result;
};

/** The types a file's own `Infer<typeof X>` expressions expand to, by schema name. */
type SchemaTypes = (file: ts.SourceFile) => ReadonlyMap<string, string>;

/** Like referencedNames, but it never descends into a type. */
const valueReferencedNames = (nodes: readonly ts.Node[]) => {
  const names = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isTypeNode(node) || ts.isTypeAliasDeclaration(node)) return;
    if (ts.isIdentifier(node)) {
      names.add(node.text);
      return;
    }
    if (ts.isPropertyAccessExpression(node)) {
      visit(node.expression);
      return;
    }
    if (ts.isPropertyAssignment(node)) {
      if (ts.isComputedPropertyName(node.name)) visit(node.name);
      visit(node.initializer);
      return;
    }
    ts.forEachChild(node, visit);
  };
  for (const node of nodes) visit(node);
  return names;
};

const referencedNames = (
  nodes: readonly ts.Node[],
  /** Schemas whose `Infer<typeof X>` is expanded at print time. */
  expandable: ReadonlySet<string> = new Set(),
) => {
  const names = new Set<string>();
  const visit = (node: ts.Node, bound: ReadonlySet<string>) => {
    // An expanded `Infer<typeof X>` names neither Infer nor X by the time the
    // file is written, so counting either keeps a declaration alive for nothing.
    if (
      expandable.size &&
      ts.isTypeReferenceNode(node) &&
      ts.isIdentifier(node.typeName) &&
      node.typeName.text === "Infer" &&
      node.typeArguments?.length === 1
    ) {
      const argument = node.typeArguments[0]!;
      if (
        ts.isTypeQueryNode(argument) &&
        ts.isIdentifier(argument.exprName) &&
        expandable.has(argument.exprName.text)
      ) return;
    }
    if (ts.isIdentifier(node)) {
      if (!bound.has(node.text)) names.add(node.text);
      return;
    }
    if (ts.isPropertyAccessExpression(node)) {
      visit(node.expression, bound);
      return;
    }
    if (ts.isPropertyAssignment(node)) {
      if (ts.isComputedPropertyName(node.name)) visit(node.name, bound);
      visit(node.initializer, bound);
      return;
    }
    if (ts.isPropertySignature(node) || ts.isMethodSignature(node)) {
      if (node.type) visit(node.type, bound);
      return;
    }
    if (ts.isFunctionLike(node)) {
      const inner = new Set(bound);
      for (const parameter of node.parameters) bindingNames(parameter.name, inner);
      for (const parameter of node.typeParameters ?? []) inner.add(parameter.name.text);
      if ("body" in node && node.body) {
        for (const statement of ts.isBlock(node.body) ? node.body.statements : []) {
          if (!ts.isVariableStatement(statement)) continue;
          for (const declaration of statement.declarationList.declarations) {
            bindingNames(declaration.name, inner);
          }
        }
      }
      for (const parameter of node.parameters) {
        if (parameter.initializer) visit(parameter.initializer, bound);
        // `(row: Row): Task` names two types the output has to be able to say
        if (parameter.type) visit(parameter.type, inner);
      }
      if (node.type) visit(node.type, inner);
      if ("body" in node && node.body) visit(node.body, inner);
      return;
    }
    if (ts.isBindingElement(node)) {
      if (node.propertyName && ts.isComputedPropertyName(node.propertyName)) {
        visit(node.propertyName, bound);
      }
      if (node.initializer) visit(node.initializer, bound);
      return;
    }
    ts.forEachChild(node, child => visit(child, bound));
  };
  for (const node of nodes) visit(node, new Set());
  return names;
};

/** The local names an import introduces, and how each one is spelled. */
const importedBindings = (statement: ts.ImportDeclaration) => {
  const clause = statement.importClause;
  if (!clause) return [];
  const typeOnly = clause.phaseModifier === ts.SyntaxKind.TypeKeyword;
  const result: Array<{ name: string; text: string; named: boolean; typeOnly: boolean }> = [];
  if (clause.name) {
    result.push({ name: clause.name.text, text: clause.name.text, named: false, typeOnly });
  }
  const bindings = clause.namedBindings;
  if (bindings && ts.isNamespaceImport(bindings)) {
    result.push({ name: bindings.name.text, text: `* as ${bindings.name.text}`, named: false, typeOnly });
  } else if (bindings) {
    for (const element of bindings.elements) {
      result.push({
        name: element.name.text,
        text: `${element.propertyName ? `${element.propertyName.text} as ` : ""}${element.name.text}`,
        named: true,
        typeOnly: typeOnly || element.isTypeOnly,
      });
    }
  }
  return result;
};

const isAppDslStatement = (statement: ts.Statement, appName: string) =>
  ts.isExpressionStatement(statement) &&
  ts.isCallExpression(statement.expression) &&
  ts.isPropertyAccessExpression(statement.expression.expression) &&
  ts.isIdentifier(statement.expression.expression.expression) &&
  statement.expression.expression.expression.text === appName &&
  [...routeMethods.keys(), "raw", "use", "group", "onRequest", "onError", "onStop", "ws"].includes(
    statement.expression.expression.name.text,
  );

const retainedSource = (
  sourceFile: ts.SourceFile,
  appName: string,
  entryPath: string,
  outputPath: string,
  usedSchemas: ReadonlySet<string>,
  printedNodes: readonly ts.Node[],
  modules: Modules,
  typesIn: SchemaTypes,
) => {
  const schemaTypes = typesIn(sourceFile);
  const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed });
  const print = (statement: ts.Statement) =>
    expandInferText(
      printer.printNode(
        ts.EmitHint.Unspecified,
        rewriteRelativeModule(statement, entryPath, outputPath),
        ownerFile(statement, sourceFile),
      ),
      schemaTypes,
    );
  const body = sourceFile.statements.filter(statement =>
    !isDefaultAppExport(statement, appName) && !isAppDslStatement(statement, appName));

  // Compiled schema and middleware declarations disappear into the generated
  // checks, but only when nothing that survives compilation still names them.
  const compiled = new Map<string, ts.VariableDeclaration>();
  // A node inlined from another module names that module's declarations, so it
  // has no say in what the entry keeps.
  const roots: ts.Node[] = printedNodes.filter(node => ownerFile(node, sourceFile) === sourceFile);
  for (const statement of body) {
    // An import naming X is not a use of X. Counting it made every import
    // justify itself, so nothing could ever be narrowed away.
    if (ts.isImportDeclaration(statement)) continue;
    if (!ts.isVariableStatement(statement)) {
      roots.push(statement);
      continue;
    }
    for (const declaration of statement.declarationList.declarations) {
      const name = ts.isIdentifier(declaration.name) ? declaration.name.text : "";
      if (name === appName) continue;
      if (usedSchemas.has(name)) compiled.set(name, declaration);
      else roots.push(declaration);
    }
  }
  const references = referencedNames(roots, new Set(schemaTypes.keys()));

  // Names the output will hold, and which declaration each one stands for. The
  // output is one flat file, so a second meaning for a name has nowhere to go.
  const claims = new Map<string, { origin: string; file: string; release?: () => void }>();
  const originOf = (file: ts.SourceFile, name: string) => {
    const origin = modules.lookup(file, name);
    if (origin?.kind === "value") return `${origin.file.fileName}#${origin.name}`;
    if (origin?.kind === "external") return `${origin.from}#${origin.name}`;
    return `${origin?.kind === "module" ? origin.file.fileName : file.fileName}#${origin ? "*" : name}`;
  };

  // A type alias from another module is written out rather than imported: the
  // module it came from has its own dependencies, and this file does not need them.
  // ponytail: two modules' same-named aliases keep the first; types are erased
  // before the file runs, so the cost is a type error, never a wrong answer.
  const hoistedTypes: string[] = [];
  const hoistedTypeNames = new Set<string>();
  const entryTypeNames = new Set(
    body.filter(ts.isTypeAliasDeclaration).map(statement => statement.name.text),
  );
  const hoistType = (name: string, file: ts.SourceFile): boolean => {
    if (hoistedTypeNames.has(name)) return true;
    const origin = modules.lookup(file, name, "type");
    if (
      origin?.kind !== "type" ||
      origin.file === sourceFile ||
      origin.name !== name ||
      entryTypeNames.has(name)
    ) return false;
    // already imported as a value, and that import brings the type along
    if (claims.get(name)?.origin === originOf(file, name)) return true;
    hoistedTypeNames.add(name);
    const types = typesIn(origin.file);
    hoistedTypes.push(expandInferText(
      printer.printNode(ts.EmitHint.Unspecified, origin.alias, origin.file),
      types,
    ));
    for (const inner of referencedNames([origin.alias], new Set(types.keys()))) {
      hoistType(inner, origin.file);
    }
    return true;
  };
  // A schema const and the type named after it share a name by convention, so
  // the const being compiled away is exactly when the type has to come over --
  // and only when nothing still uses the name as a value.
  const valueReferences = valueReferencedNames(roots);
  for (const name of [...references]) {
    if (!valueReferences.has(name) && hoistType(name, sourceFile)) references.delete(name);
  }

  const retained = new Set<string>();
  for (let changed = true; changed; ) {
    changed = false;
    for (const [name, declaration] of compiled) {
      if (retained.has(name) || !references.has(name)) continue;
      retained.add(name);
      changed = true;
      for (const reference of referencedNames([declaration], new Set(schemaTypes.keys()))) {
        references.add(reference);
      }
    }
  }

  const dropped = (name: string) =>
    name === appName || (usedSchemas.has(name) && !retained.has(name));

  // Entry imports that were type-only until an inlined handler needed the value.
  const upgraded = new Set<string>();
  const claimEntry = (name: string, release?: () => void) =>
    claims.set(name, {
      origin: originOf(sourceFile, name),
      file: sourceFile.fileName,
      ...(release ? { release } : {}),
    });
  for (const statement of body) {
    for (const name of declaredNames(statement)) if (!dropped(name)) claimEntry(name);
    if (!ts.isImportDeclaration(statement)) continue;
    for (const { name, typeOnly } of importedBindings(statement)) {
      if (references.has(name)) claimEntry(name, typeOnly ? () => upgraded.add(name) : undefined);
    }
  }

  // Handlers and middleware inlined from another module leave their file behind,
  // but not the helpers they call. Those have to come with them or the output
  // references names it never declares -- which only shows up as a 500.
  const hoisted: string[] = [];
  const hoistedImports = new Map<string, Map<string, string>>();
  const hoistedBindings: string[] = [];
  const foreign = new Map<ts.SourceFile, ts.Node[]>();
  for (const node of printedNodes) {
    const owner = ownerFile(node, sourceFile);
    if (owner !== sourceFile) foreign.set(owner, [...(foreign.get(owner) ?? []), node]);
  }
  for (const [file, nodes] of foreign) {
    const types = typesIn(file);
    const expandable = new Set(types.keys());
    const provides = new Map<string, ts.Statement>();
    for (const statement of file.statements) {
      for (const name of declaredNames(statement)) provides.set(name, statement);
      if (!ts.isImportDeclaration(statement)) continue;
      for (const { name } of importedBindings(statement)) provides.set(name, statement);
    }

    const take = new Set<ts.Statement>();
    const claim = (name: string, release?: () => void) => {
      const origin = originOf(file, name);
      const existing = claims.get(name);
      if (existing && existing.origin !== origin) {
        throw new CompileError(
          "ORVOX_STATIC_DSL_REQUIRED",
          `"${name}" is declared in both ${existing.file} and ${file.fileName}; the inlined code cannot say which one it meant. Rename one of them.`,
          locate(provides.get(name)!),
        );
      }
      // Already there -- unless what is there is a type and this is not.
      if (existing && (!existing.release || release)) return false;
      existing?.release?.();
      claims.set(name, { origin, file: file.fileName, ...(release ? { release } : {}) });
      return true;
    };
    const visited = new Set<string>();
    const need = (node: ts.Node) => {
      const values = valueReferencedNames([node]);
      for (const name of referencedNames([node], expandable)) {
        const key = `${values.has(name)}:${name}`;
        if (visited.has(key)) continue;
        visited.add(key);
        // `present(row: Row): Task` names two types the output has to spell out
        if (!values.has(name) && hoistType(name, file)) continue;
        const statement = provides.get(name);
        if (!statement || take.has(statement)) continue;
        if (!ts.isImportDeclaration(statement)) {
          const names = [...declaredNames(statement)];
          // the same declaration may already have arrived through someone's import
          if (!names.map(item => claim(item)).includes(true)) continue;
          take.add(statement);
          need(statement);
          continue;
        }
        const rewritten = rewriteRelativeModule(statement, file.fileName, outputPath) as ts.ImportDeclaration;
        const source = JSON.stringify((rewritten.moduleSpecifier as ts.StringLiteral).text);
        const binding = importedBindings(statement).find(item => item.name === name)!;
        if (!binding.named) {
          const attributes = statement.attributes
            ? ` ${printer.printNode(ts.EmitHint.Unspecified, statement.attributes, file)}`
            : "";
          if (claim(name)) {
            hoistedBindings.push(`import ${binding.typeOnly ? "type " : ""}${binding.text} from ${source}${attributes};`);
          }
          continue;
        }
        // Collected rather than printed: two modules asking for the same binding
        // would otherwise emit it twice, and a duplicate import binding is a
        // syntax error.
        const names = hoistedImports.get(source) ?? new Map<string, string>();
        if (!claim(name, binding.typeOnly ? () => names.delete(name) : undefined)) continue;
        names.set(name, `${binding.typeOnly ? "type " : ""}${binding.text}`);
        hoistedImports.set(source, names);
      }
    };
    for (const node of nodes) need(node);
    for (const statement of file.statements) {
      if (!take.has(statement)) continue;
      hoisted.push(expandInferText(
        printer.printNode(
          ts.EmitHint.Unspecified,
          rewriteRelativeModule(statement, file.fileName, outputPath),
          file,
        ),
        types,
      ));
    }
  }
  for (const [source, names] of hoistedImports) {
    if (!names.size) hoistedImports.delete(source);
  }

  return body
    .flatMap(statement => {
      // Named imports are narrowed to what survives, whoever they came from: a
      // schema compiled into checks leaves its import behind otherwise, and the
      // file that is supposed to be the only one you deploy still names the
      // module it came from.
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
        const clause = statement.importClause;
        const bindings = clause?.namedBindings;
        // A bare `import "./setup.ts"` is there for its side effects; a default
        // or namespace import is kept whenever anything still names it.
        if (!clause) return [print(statement)];
        if (!bindings || !ts.isNamedImports(bindings)) {
          const bound = clause.name?.text
            ?? (bindings && ts.isNamespaceImport(bindings) ? bindings.name.text : undefined);
          return bound && !references.has(bound) ? [] : [print(statement)];
        }
        const kept = bindings.elements.filter(element =>
          references.has(element.name.text) && !upgraded.has(element.name.text));
        if (!kept.length) return [];
        // the specifier has to come from the rewritten statement, or a relative
        // path ends up resolved against the wrong directory
        const rewritten = rewriteRelativeModule(statement, entryPath, outputPath);
        const target = ts.isImportDeclaration(rewritten) && ts.isStringLiteral(rewritten.moduleSpecifier)
          ? rewritten.moduleSpecifier.text
          : (statement.moduleSpecifier as ts.StringLiteral).text;
        const typeOnly = clause.phaseModifier === ts.SyntaxKind.TypeKeyword;
        const names = kept.map(element => {
          const alias = element.propertyName ? `${element.propertyName.text} as ` : "";
          return `${!typeOnly && element.isTypeOnly ? "type " : ""}${alias}${element.name.text}`;
        });
        // `import type { ... }` erases everything in it, so a value cannot join one
        const extra = typeOnly ? undefined : hoistedImports.get(JSON.stringify(target));
        if (extra) {
          names.push(...extra.values());
          hoistedImports.delete(JSON.stringify(target));
        }
        return [
          `import ${typeOnly ? "type " : ""}{ ${names.join(", ")} } from ${JSON.stringify(target)};`,
        ];
      }
      if (ts.isVariableStatement(statement)) {
        const declarations = statement.declarationList.declarations.filter(
          declaration =>
            !(ts.isIdentifier(declaration.name) && dropped(declaration.name.text)),
        );
        if (declarations.length !== statement.declarationList.declarations.length) {
          if (!declarations.length) return [];
          return [
            print(
              ts.factory.updateVariableStatement(
                statement,
                statement.modifiers,
                ts.factory.updateVariableDeclarationList(
                  statement.declarationList,
                  declarations,
                ),
              ),
            ),
          ];
        }
      }
      return [print(statement)];
    })
    .concat(
      [...hoistedImports].map(([source, names]) =>
        `import { ${[...names.values()].join(", ")} } from ${source};`),
      hoistedBindings,
      hoistedTypes,
      hoisted,
    )
    .join("\n");
};


/**
 * Hooks are inlined and called directly, so passing an argument a handler never
 * declared is a type error in the file we just wrote. `app.onStop(() => ...)` is
 * the normal way to write one.
 */
const callWith = (handler: HandlerNode, printed: string, argument: string) =>
  handler.parameters.length ? `(${printed})(${argument})` : `(${printed})()`;


/** Every name an `Infer<typeof X>` mentions, wherever it appears. */
const inferredNames = (nodes: readonly ts.Node[]) => {
  const names = new Set<string>();
  const visit = (node: ts.Node) => {
    if (
      ts.isTypeReferenceNode(node) &&
      ts.isIdentifier(node.typeName) &&
      node.typeName.text === "Infer" &&
      node.typeArguments?.length === 1
    ) {
      const argument = node.typeArguments[0]!;
      if (ts.isTypeQueryNode(argument) && ts.isIdentifier(argument.exprName)) {
        names.add(argument.exprName.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  for (const node of nodes) visit(node);
  return names;
};

const valueForContextKey = (
  key: string,
  req: string,
  server: string,
  extensions: ReadonlyMap<string, string>,
  convertedParams = false,
) => {
  const extension = extensions.get(key);
  if (extension) return extension;
  if (key === "params") return convertedParams ? "__orvoxParams" : `${req}.params`;
  if (key === "body") return "__orvoxBody";
  if (key === "query") return "__orvoxQuery";
  if (key === "headers") return "__orvoxHeaders";
  if (key === "cookies") return "__orvoxCookies";
  if (key === "server") return server;
  return req;
};

const contextLiteral = (
  plan: RequestPlan,
  reads: ContextReads,
  req: string,
  server: string,
  extensions: ReadonlyMap<string, string> = new Map(),
) => {
  const properties: string[] = [];
  if (reads.params) properties.push(plan.paramsSchema ? "params: __orvoxParams" : `params: ${req}.params`);
  if (reads.body) properties.push(plan.needs.body ? "body: __orvoxBody" : "body: undefined");
  if (reads.query) properties.push("query: __orvoxQuery");
  if (reads.headers) properties.push("headers: __orvoxHeaders");
  if (reads.cookies) properties.push("cookies: __orvoxCookies");
  if (reads.rawRequest) properties.push(`request: ${req}`);
  if (reads.server) properties.push(`server: ${server}`);
  for (const [name, value] of extensions) {
    properties.push(`${JSON.stringify(name)}: ${value}`);
  }
  return `{ ${properties.join(", ")} }`;
};

const bindingInfo = (
  handler: HandlerNode,
  route: CompiledRoute,
  extensions: ReadonlyMap<string, string> = new Map(),
) => {
  const parameter = handler.parameters[0];
  if (!parameter) {
    return { lines: [] as string[], context: "", req: "req", server: "server" };
  }
  if (ts.isIdentifier(parameter.name)) {
    const req = parameter.name.text === "req" ? "__orvoxRequest" : "req";
    const server = parameter.name.text === "server" ? "__orvoxServer" : "server";
    const context = contextLiteral(route, { ...route.needs, params: true }, req, server, extensions);
    return {
      lines: [`const ${parameter.name.text} = ${context};`],
      context,
      req,
      server,
    };
  }
  if (!ts.isObjectBindingPattern(parameter.name)) {
    throw new CompileError(
      "ORVOX_UNSUPPORTED_CONTEXT",
      "Handler context must be an object binding pattern or identifier.",
    );
  }
  const pattern = parameter.name;
  const names = new Set(
    pattern.elements
      .map(element => (ts.isIdentifier(element.name) ? element.name.text : ""))
      .filter(Boolean),
  );
  const req = names.has("req") ? "__orvoxRequest" : "req";
  const server = names.has("server") ? "__orvoxServer" : "server";
  const lines: string[] = [];
  const properties: string[] = [];
  for (const element of pattern.elements) {
    const key = element.propertyName ?? element.name;
    const keyText =
      ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : "";
    const local = (element.name as ts.Identifier).text;
    const value = valueForContextKey(keyText, req, server, extensions, !!route.paramsSchema);
    lines.push(`const ${local} = ${value};`);
    properties.push(`${JSON.stringify(keyText)}: ${value}`);
  }
  return {
    lines,
    context: `{ ${properties.join(", ")} }`,
    req,
    server,
  };
};

const SECTIONS = ["body", "params", "query", "headers", "cookies"] as const;

/** The lines that produce each part of the request a route reads. */
const requestSections = (route: RequestPlan, req: string, headers = "") => {
  const suffix = headers ? `, ${headers}` : "";
  const sections: Record<(typeof SECTIONS)[number], string[]> = {
    body: [], params: [], query: [], headers: [], cookies: [],
  };
  let lines = sections.body;
  if (route.needs.body) {
    if (route.schema) {
      lines.push(`const __orvoxContentType = ${req}.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();`);
      lines.push(`if (__orvoxContentType !== "application/json" && !__orvoxContentType?.endsWith("+json")) return __orvoxValidationError("$", "invalid_content_type", "Expected application/json content type."${suffix});`);
    }
    lines.push(`let __orvoxBody: ${route.schema ? "any" : "unknown"};`);
    lines.push("try {");
    lines.push(`  __orvoxBody = await ${req}.json();`);
    lines.push("} catch {");
    lines.push(route.schema
      ? `  return __orvoxValidationError("$", "invalid_json", "Request body must be valid JSON."${suffix});`
      : `  return __orvoxInvalidJson(${headers});`);
    lines.push("}");
    if (route.schema) lines.push(...emitValidation(route.schema, "__orvoxBody", headers));
  }
  lines = sections.params;
  if (route.paramsSchema) {
    lines.push(...emitStringMapValidation(
      route.paramsSchema,
      "__orvoxParams",
      name => `${req}.params[${JSON.stringify(name)}]`,
      headers,
      "path param",
    ));
  }
  lines = sections.query;
  if (route.needs.query) {
    if (route.querySchema) {
      lines.push(`const __orvoxSearch = new URL(${req}.url).searchParams;`);
      lines.push(...emitStringMapValidation(
        route.querySchema,
        "__orvoxQuery",
        (name, all) => `__orvoxSearch.${all ? "getAll" : "get"}(${JSON.stringify(name)})`,
        headers,
      ));
    } else {
      lines.push(
        `const __orvoxQuery = Object.fromEntries(new URL(${req}.url).searchParams) as Record<string, string>;`,
      );
    }
  }
  lines = sections.headers;
  if (route.needs.headers) {
    if (route.needs.headers.includes("*")) {
      lines.push(
        `const __orvoxHeaders = Object.fromEntries(${req}.headers) as Record<string, string>;`,
      );
    } else {
      const entries = route.needs.headers.map(
        name => `${JSON.stringify(name)}: ${req}.headers.get(${JSON.stringify(name)})`,
      );
      lines.push(`const __orvoxHeaders = { ${entries.join(", ")} };`);
    }
  }
  if (route.needs.cookies) sections.cookies.push(`const __orvoxCookies = ${req}.cookies;`);
  return sections;
};

const responseHeaders = (route: RequestPlan) => {
  const headers = new Map<string, string>();
  for (const middleware of route.middlewareNodes) {
    if (middleware.kind === "header") headers.set(middleware.name, middleware.value);
  }
  return headers;
};

const setResponseHeaders = (
  response: string,
  headers: ReadonlyMap<string, string>,
  spaces = "",
) => [...headers].map(
  ([name, value]) => `${spaces}${response}.headers.set(${JSON.stringify(name)}, ${JSON.stringify(value)});`,
);

/**
 * Middleware in declared order, with each part of the request produced just
 * before the first thing that reads it. A guard on a header therefore answers
 * before the body is parsed: a stranger is told 401, not which field they missed.
 */
const generatePrelude = (
  route: RequestPlan,
  req: string,
  server: string,
  print: (node: ts.Node) => string,
) => {
  const lines: string[] = [];
  const extensions = new Map<string, string>();
  const headers = responseHeaders(route);
  const sections = requestSections(
    route,
    req,
    headers.size ? JSON.stringify(Object.fromEntries(headers)) : "",
  );
  const produce = (reads?: ContextReads) => {
    for (const section of SECTIONS) {
      if (!reads || reads[section]) lines.push(...sections[section].splice(0));
    }
  };
  let index = 0;
  for (const middleware of route.middlewareNodes) {
    if (middleware.kind === "header") continue;
    produce(middleware.reads);
    const call = callWith(
      middleware.handler,
      print(middleware.handler),
      contextLiteral(route, middleware.reads, req, server, extensions),
    );
    if (middleware.kind === "guard") {
      const result = `__orvoxGuard${index++}`;
      lines.push(`const ${result} = await ${call};`);
      lines.push(`if (${result} instanceof Response) {`);
      lines.push(...setResponseHeaders(result, headers, "  "));
      lines.push(`  return ${result};`);
      lines.push("}");
      continue;
    }
    const result = `__orvoxDerived${index++}`;
    lines.push(`const ${result} = await ${call};`);
    for (const key of middleware.keys) {
      const value = `__orvoxExtension${index++}`;
      lines.push(`const ${value} = ${result}[${JSON.stringify(key)}];`);
      extensions.set(key, value);
    }
  }
  produce();
  return { lines, extensions };
};

const methodArguments = (
  route: CompiledRoute,
  req: string,
  server: string,
) => {
  const usesRequest =
    route.raw ||
    route.handler.parameters.length > 0 ||
    route.needs.rawRequest ||
    route.needs.body ||
    route.needs.query ||
    !!route.needs.headers ||
    route.needs.cookies ||
    route.middlewareNodes.some(middleware => middleware.kind !== "header") ||
    route.params.length > 0;
  const usesServer = route.raw
    ? route.handler.parameters.length > 1
    : route.needs.server;
  if (usesServer) return `${req}, ${server}`;
  return usesRequest ? req : "";
};

const generateRouteMethod = (
  route: CompiledRoute,
  print: (node: ts.Node) => string,
  onRequest?: HandlerNode,
) => {
  const headers = responseHeaders(route);
  const headersLiteral = headers.size ? JSON.stringify(Object.fromEntries(headers)) : "";
  const headerOptions = headersLiteral ? `, { headers: ${headersLiteral} }` : "";

  if (route.responseMode === "static" && !onRequest && !ts.isBlock(route.handler.body)) {
    const expression = unwrap(route.handler.body);
    const value = isTextExpression(expression)
      ? `new Response(${print(expression)}${headerOptions})`
      : `Response.json(${print(expression)}${headerOptions})`;
    return {
      code: `${route.method}: ${value},`,
      needsHelper: false,
      needsInvalidJson: false,
      needsValidation: false,
    };
  }
  if (route.raw) {
    if (onRequest) {
      const args = route.handler.parameters.length > 1 ? "req, server" : "req";
      return {
        code: [
          `async ${route.method}(${args}) {`,
          `  await ${callWith(onRequest, print(onRequest), "req")};`,
          `  return (${print(route.handler)})(${args});`,
          "},",
        ].join("\n"),
        needsHelper: false,
        needsInvalidJson: false,
        needsValidation: false,
      };
    }
    return {
      code: `${route.method}: ${print(route.handler)},`,
      needsHelper: false,
      needsInvalidJson: false,
      needsValidation: false,
    };
  }

  const baseBinding = bindingInfo(route.handler, route);
  const prelude = generatePrelude(route, baseBinding.req, baseBinding.server, print);
  const binding = bindingInfo(route.handler, route, prelude.extensions);
  const args = methodArguments(route, binding.req, binding.server) || (onRequest ? binding.req : "");
  const hookPrelude = onRequest
    ? [`await ${callWith(onRequest, print(onRequest), binding.req)};`]
    : [];
  const finish = (response: string) => {
    if (!headers.size) return [`return ${response};`];
    return [
      `const __orvoxOutput = ${response};`,
      ...setResponseHeaders("__orvoxOutput", headers),
      "return __orvoxOutput;",
    ];
  };
  if (ts.isBlock(route.handler.body)) {
    const callArg = route.handler.parameters.length ? binding.context : "";
    return {
      code: [
        `async ${route.method}(${args}) {`,
        ...hookPrelude.map(line => `  ${line}`),
        ...prelude.lines.map(line => `  ${line}`),
        ...finish(`__orvoxResponse(await (${print(route.handler)})(${callArg}))`).map(line => `  ${line}`),
        "},",
      ].join("\n"),
      needsHelper: true,
      needsInvalidJson: route.needs.body && !route.schema,
      needsValidation: !!route.schema || !!route.querySchema || !!route.paramsSchema,
    };
  }

  const expression = unwrap(route.handler.body);
  const responseMode = route.responseMode === "static"
    ? (isTextExpression(expression) ? "text" : "json")
    : route.responseMode;
  const asyncHandler = !!route.handler.modifiers?.some(
    modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword,
  );
  const unknown = responseMode === "dynamic";
  const isAsync =
    asyncHandler ||
    unknown ||
    route.needs.body ||
    !!onRequest ||
    route.middlewareNodes.some(item => item.kind !== "header");
  const value = asyncHandler ? `await (${print(expression)})` : print(expression);
  const response =
    responseMode === "response"
      ? value
      : responseMode === "text"
        ? `new Response(${value})`
        : responseMode === "json"
          ? `Response.json(${value})`
          : `__orvoxResponse(await (${print(expression)}))`;
  return {
    code: [
      `${isAsync ? "async " : ""}${route.method}(${args}) {`,
      ...hookPrelude.map(line => `  ${line}`),
      ...prelude.lines.map(line => `  ${line}`),
      ...binding.lines.map(line => `  ${line}`),
      ...finish(response).map(line => `  ${line}`),
      "},",
    ].join("\n"),
    needsHelper: unknown,
    needsInvalidJson: route.needs.body && !route.schema,
    needsValidation: !!route.schema || !!route.querySchema || !!route.paramsSchema,
  };
};

const indent = (value: string, spaces: number) => {
  const prefix = " ".repeat(spaces);
  return value
    .split("\n")
    .map(line => `${prefix}${line}`)
    .join("\n");
};

/** Bun matches `/files/*` as "anything under it"; a `*` elsewhere is just a character. */
const isWildcard = (segment: string, index: number, segments: readonly string[]) =>
  segment === "*" && index === segments.length - 1;

const fallbackCondition = (path: string) => {
  if (!pathParams(path).length && !path.endsWith("/*")) return `path === ${JSON.stringify(path)}`;
  const pattern = path
    .split("/")
    .map((segment, index, segments) =>
      isWildcard(segment, index, segments)
        ? ".*"
        : segment.startsWith(":")
        ? "[^/]+"
        : segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    )
    .join("\\/");
  return `/^${pattern}$/.test(path)`;
};

const allowedMethods = (routes: Array<{ method: HttpMethod }>) => {
  const methods = new Set<string>(routes.map(route => route.method));
  if (methods.has("GET")) methods.add("HEAD");
  methods.add("OPTIONS");
  return ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]
    .filter(method => methods.has(method))
    .join(", ");
};

const compareFallbackPaths = (left: string, right: string) => {
  const leftSegments = left.split("/");
  const rightSegments = right.split("/");
  const looseness = (segments: string[], index: number) =>
    isWildcard(segments[index]!, index, segments) ? 2 : segments[index]!.startsWith(":") ? 1 : 0;
  for (let index = 0; index < Math.min(leftSegments.length, rightSegments.length); index++) {
    const difference = looseness(leftSegments, index) - looseness(rightSegments, index);
    if (difference) return difference;
  }
  return 0;
};

const generateOpenAPI = (routes: CompiledRoute[], info: OpenAPIDocument["info"]): OpenAPIDocument => {
  const paths: OpenAPIDocument["paths"] = {};
  for (const route of routes) {
    const path = route.path.replace(/:([A-Za-z_$][\w$]*)/g, "{$1}");
    const operation: Record<string, unknown> = {};
    const declaredParam = (name: string) =>
      route.paramsSchema?.kind === "object"
        ? route.paramsSchema.properties.find(property => property.name === name)
        : undefined;
    const parameters = [
      ...route.params.map(name => {
        const declared = declaredParam(name);
        return {
          name,
          in: "path",
          required: true,
          schema: declared ? schemaToOpenAPI(declared.schema) : { type: "string" },
        };
      }),
      ...(route.querySchema?.kind === "object"
        ? route.querySchema.properties.map(property => ({
            name: property.name,
            in: "query",
            required: property.required,
            schema: propertyToOpenAPI(property),
          }))
        : []),
    ];
    if (parameters.length) operation.parameters = parameters;
    if (route.schema) {
      operation.requestBody = {
        required: true,
        content: {
          "application/json": { schema: schemaToOpenAPI(route.schema) },
        },
      };
    }
    operation.responses = {
      "200": {
        description: "Successful response",
        ...(route.responseSchema
          ? {
              content: {
                "application/json": { schema: schemaToOpenAPI(route.responseSchema, false) },
              },
            }
          : {}),
      },
      ...(route.schema || route.querySchema || route.paramsSchema
        ? { "400": { description: "Validation failed" } }
        : {}),
    };
    (paths[path] ??= {})[route.method.toLowerCase()] = operation;
  }
  return {
    openapi: "3.1.0",
    info,
    paths,
  };
};

const generateCode = (
  routes: CompiledRoute[],
  websockets: CompiledWebSocketRoute[],
  hooks: RuntimeHooks,
  sourceFile: ts.SourceFile,
  retained: string,
  globalHeaders: ReadonlyMap<string, string>,
  typesIn: SchemaTypes,
) => {
  const globalHeaderLiteral = globalHeaders.size
    ? JSON.stringify(Object.fromEntries(globalHeaders))
    : "";
  const globalSpread = globalHeaderLiteral ? "...__orvoxGlobalHeaders, " : "";
  const globalOption = globalHeaderLiteral ? ", headers: __orvoxGlobalHeaders" : "";
  const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed });
  const print = (node: ts.Node) => {
    const file = ownerFile(node, sourceFile);
    return expandInferText(printer.printNode(ts.EmitHint.Expression, node, file), typesIn(file));
  };
  const groups = new Map<string, CompiledRoute[]>();
  for (const route of routes) {
    const group = groups.get(route.path) ?? [];
    group.push(route);
    groups.set(route.path, group);
  }
  let needsHelper = false;
  let needsInvalidJson = false;
  let needsValidation = false;
  const routeLines: string[] = [];
  const websocketByPath = new Map(websockets.map((route, index) => [route.path, { route, index }]));
  const routePaths = [...groups.keys()];
  for (const path of websocketByPath.keys()) {
    if (!groups.has(path)) routePaths.push(path);
  }
  for (const path of routePaths) {
    const group = groups.get(path) ?? [];
    routeLines.push(`    ${JSON.stringify(path)}: {`);
    for (const route of group) {
      const generated = generateRouteMethod(route, print, hooks.onRequest);
      needsHelper ||= generated.needsHelper;
      needsInvalidJson ||= generated.needsInvalidJson;
      needsValidation ||= generated.needsValidation;
      routeLines.push(indent(generated.code, 6));
    }
    const websocket = websocketByPath.get(path);
    if (websocket) {
      const { route: socket, index } = websocket;
      const prelude = generatePrelude(socket, "req", "server", print);
      const headers = responseHeaders(socket);
      const data = [
        `__orvoxRoute: ${index}`,
        ...[...prelude.extensions].map(([name, value]) => `${JSON.stringify(name)}: ${value}`),
      ];
      const async = hooks.onRequest || socket.middlewareNodes.some(item => item.kind !== "header");
      routeLines.push(`      ${async ? "async " : ""}GET(req, server) {`);
      if (hooks.onRequest) routeLines.push(`        await ${callWith(hooks.onRequest, print(hooks.onRequest), "req")};`);
      if (prelude.lines.length) routeLines.push(indent(prelude.lines.join("\n"), 8));
      routeLines.push(`        if (server.upgrade(req, { data: { ${data.join(", ")} } })) return;`);
      routeLines.push(`        return new Response("WebSocket Upgrade Required", { status: 426${headers.size ? `, headers: ${JSON.stringify(Object.fromEntries(headers))}` : ""} });`);
      routeLines.push("      },");
    }
    routeLines.push("    },");
  }
  const fallbackLines: string[] = [
    `  ${hooks.onRequest ? "async " : ""}fetch(req) {`,
  ];
  if (hooks.onRequest) fallbackLines.push(`    await ${callWith(hooks.onRequest, print(hooks.onRequest), "req")};`);
  fallbackLines.push("    const path = new URL(req.url).pathname;");
  const fallbackMap = new Map<string, Array<{ method: HttpMethod }>>(
    [...groups].map(([path, group]) => [path, group]),
  );
  for (const websocket of websockets) {
    const group = fallbackMap.get(websocket.path) ?? [];
    group.push({ method: "GET" });
    fallbackMap.set(websocket.path, group);
  }
  const fallbackGroups = [...fallbackMap].sort(([left], [right]) =>
    compareFallbackPaths(left, right),
  );
  for (const [path, group] of fallbackGroups) {
    fallbackLines.push(`    if (${fallbackCondition(path)}) {`);
    fallbackLines.push(`      const allow = ${JSON.stringify(allowedMethods(group))};`);
    fallbackLines.push('      if (req.method === "OPTIONS") {');
    fallbackLines.push(
      `        return new Response(null, { status: 204, headers: { ${globalSpread}allow } });`,
    );
    fallbackLines.push("      }");
    fallbackLines.push('      return new Response("Method Not Allowed", {');
    fallbackLines.push("        status: 405,");
    fallbackLines.push(`        headers: { ${globalSpread}allow },`);
    fallbackLines.push("      });");
    fallbackLines.push("    }");
  }
  fallbackLines.push(`    return new Response("Not Found", { status: 404${globalOption} });`);
  fallbackLines.push("  },");

  const websocketLines: string[] = [];
  if (websockets.length) {
    const event = (
      name: "open" | "message" | "close",
      parameters: string,
      argumentList: string,
    ) => {
      const handlers = websockets
        .map((route, index) => ({ handler: route[name], index }))
        .filter((item): item is { handler: HandlerNode; index: number } => !!item.handler);
      if (!handlers.length) return;
      websocketLines.push(`    ${name}(${parameters}) {`);
      websocketLines.push("      switch (ws.data.__orvoxRoute) {");
      for (const { handler, index } of handlers) {
        // The return is discarded rather than returned: Bun types these as
        // `void`, and socket.send() answers with the byte count.
        websocketLines.push(`        case ${index}: { ${callWith(handler, print(handler), argumentList)}; return; }`);
      }
      websocketLines.push("      }");
      websocketLines.push("    },");
    };
    websocketLines.push("  websocket: {");
    const derives = websockets.some(route =>
      route.middlewareNodes.some(middleware => middleware.kind === "derive"));
    websocketLines.push(`    data: {} as { __orvoxRoute: number${derives ? "; [derived: string]: any" : ""} },`);
    event("open", "ws", "ws");
    event("message", "ws, message", "ws, message");
    event("close", "ws, code, reason", "ws, code, reason");
    websocketLines.push("  },");
  }

  const blocks = ["// Generated by ORVOX. Do not edit."];
  if (retained) blocks.push(retained);
  if (globalHeaderLiteral) {
    blocks.push(`const __orvoxGlobalHeaders: Record<string, string> = ${globalHeaderLiteral};`);
  }
  needsHelper ||= !!hooks.onError;
  if (needsHelper) {
    blocks.push(`function __orvoxResponse(value: unknown): Response {
  if (value instanceof Response) return value;
  if (value === undefined) return new Response(null, { status: 204 });
  if (typeof value === "string") return new Response(value);
  return Response.json(value);
}`);
  }
  if (needsInvalidJson) {
    blocks.push(`function __orvoxInvalidJson(headers?: Record<string, string>): Response {
  return Response.json({
    error: "INVALID_JSON",
    issues: [{ path: "$", code: "invalid_json", message: "Request body must be valid JSON." }],
  }, { status: 400, headers });
}`);
  }
  if (needsValidation) {
    blocks.push(`function __orvoxValidationError(path: string, code: string, message: string, headers?: Record<string, string>): Response {
  return Response.json({ error: "VALIDATION_FAILED", issues: [{ path, code, message }] }, { status: 400, headers });
}`);
  }
  const errorHandler = hooks.onError
    ? `  async error(error) {
    try {
      const __orvoxResult: unknown = await ${callWith(hooks.onError, print(hooks.onError), "error")};
      if (__orvoxResult === undefined) return new Response("Internal Server Error", { status: 500${globalOption} });
      const __orvoxOutput = __orvoxResponse(__orvoxResult);
${[...setResponseHeaders("__orvoxOutput", globalHeaders, "      "), "      return __orvoxOutput;"].join("\n")}
    } catch {
      return new Response("Internal Server Error", { status: 500${globalOption} });
    }
  },`
    : `  error() {
    return new Response("Internal Server Error", { status: 500${globalOption} });
  },`;
  blocks.push(`export const server = Bun.serve({
  hostname: process.env.HOST ?? "127.0.0.1",
  port: Number(process.env.PORT ?? 3000),
  development: false,
  maxRequestBodySize: ${hooks.maxRequestBodySize},
${errorHandler}
${websocketLines.join("\n")}
  routes: {
${routeLines.join("\n")}
  },
${fallbackLines.join("\n")}
});`);
  const shutdown = hooks.onStop
    ? `    try {
      await ${callWith(hooks.onStop, print(hooks.onStop), "server")};
    } finally {
      await server.stop();
    }`
    : "    await server.stop();";
  blocks.push(`if (import.meta.main) {
  console.log(\`ORVOX listening on \${server.url}\`);
  let __orvoxStopping = false;
  const __orvoxShutdown = async () => {
    if (__orvoxStopping) return;
    __orvoxStopping = true;
${shutdown}
  };
  process.once("SIGINT", __orvoxShutdown);
  process.once("SIGTERM", __orvoxShutdown);
}`);
  return `${blocks.join("\n\n")}\n`;
};


/**
 * A name that failed to resolve may simply have come from an import that could
 * not be opened. Saying "must be a top-level const" about a const that plainly
 * is one, in another file, sends people looking in the wrong place.
 */
const withImportContext = <T>(modules: Modules, run: () => T): T => {
  try {
    return run();
  } catch (error) {
    if (!(error instanceof CompileError) || !modules.unresolved.size) throw error;
    const name = /"([^"]+)"/.exec(error.message)?.[1];
    const specifier = name && modules.unresolved.get(name);
    if (!specifier) throw error;
    throw new CompileError(
      error.code,
      `"${name}" is imported from "${specifier}", which could not be read.`,
      error.location,
    );
  }
};

export function compileSource(
  source: string,
  options: CompileSourceOptions,
): CompileResult {
  const entryPath = options.entryPath;
  const outputPath = options.outputPath ?? ".orvox/server.generated.ts";
  const sourceFile = ts.createSourceFile(
    entryPath,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  refuseSyntaxErrors(sourceFile);

  const appName = findAppName(sourceFile);
  const warnings: AnalysisWarning[] = [];
  const modules = createModules(sourceFile, options.readModule);
  const parsed = withImportContext(modules, () =>
    parseRoutes(sourceFile, appName, warnings, modules));
  const { routes, websockets, globalHeaders, usedSchemas } = parsed;

  // `Infer<typeof S>` is a type-only use of a schema that has otherwise been
  // compiled into checks. Spelling the type out is what lets S be erased.
  const typesByFile = new Map<ts.SourceFile, Map<string, string>>();
  const typesIn: SchemaTypes = file => {
    const known = typesByFile.get(file);
    if (known) return known;
    const types = new Map<string, string>();
    typesByFile.set(file, types);
    for (const name of inferredNames([file])) {
      const origin = modules.lookup(file, name);
      if (origin?.kind !== "value" || !origin.initializer) continue;
      try {
        types.set(name, schemaToTypeText(parseSchemaExpression(
          origin.initializer,
          modules,
          new Set(),
          (code, message) => {
            throw new CompileError(code, message);
          },
        )));
      } catch {
        // not a schema the compiler can read, so the type stays as it was written
      }
    }
    return types;
  };
  const hooks = parseRuntime(sourceFile, appName);
  if (!routes.length && !websockets.length) {
    throw new CompileError("ORVOX_ROUTE_REQUIRED", "No routes were found.");
  }
  for (const websocket of websockets) {
    if (routes.some(route => route.path === websocket.path && route.method === "GET")) {
      throw new CompileError(
        "ORVOX_DUPLICATE_ROUTE",
        `Duplicate route: GET "${websocket.path}".`,
        locate(websocket.message),
      );
    }
  }
  const printedNodes: ts.Node[] = [
    ...routes.map(route => route.handler),
    ...[...routes, ...websockets].flatMap(plan => plan.middlewareNodes.flatMap(middleware =>
      middleware.kind === "header" ? [] : [middleware.handler])),
    ...websockets.flatMap(socket =>
      [socket.open, socket.message, socket.close].filter(handler => !!handler),
    ),
    ...[hooks.onRequest, hooks.onError, hooks.onStop].filter(handler => !!handler),
  ];
  const retained = retainedSource(
    sourceFile,
    appName,
    entryPath,
    outputPath,
    usedSchemas,
    printedNodes,
    modules,
    typesIn,
  );
  const manifestRoutes = routes.map(
    ({ handler: _handler, raw: _raw, middlewareNodes: _middlewareNodes, ...route }) => route,
  );
  const normalizedEntry = slash(relative(process.cwd(), entryPath));
  const openapi = generateOpenAPI(routes, hooks.openapi);
  return {
    code: generateCode(routes, websockets, hooks, sourceFile, retained, globalHeaders, typesIn),
    manifest: { version: 1, entry: normalizedEntry, routes: manifestRoutes },
    analysis: { version: 1, entry: normalizedEntry, warnings },
    openapi,
  };
}


/** Resolves `./x`, `./x.ts`, and `./x/index.ts` the way Bun would. */
const filesystemModuleReader: ModuleReader = (specifier, fromPath) => {
  const base = resolve(dirname(fromPath), specifier);
  for (const candidate of [base, `${base}.ts`, resolve(base, "index.ts")]) {
    try {
      return { path: candidate, text: readFileSync(candidate, "utf8") };
    } catch {}
  }
  return undefined;
};

export async function compile(
  entryPath: string,
  options: { outDir?: string } = {},
): Promise<CompileFilesResult> {
  const absoluteEntry = resolve(entryPath);
  const outDir = resolve(options.outDir ?? ".orvox");
  const serverPath = resolve(outDir, "server.generated.ts");
  const manifestPath = resolve(outDir, "routes.manifest.json");
  const analysisPath = resolve(outDir, "analysis.json");
  const openapiPath = resolve(outDir, "openapi.json");
  const source = await readFile(absoluteEntry, "utf8");
  const result = compileSource(source, {
    entryPath: absoluteEntry,
    outputPath: serverPath,
    readModule: filesystemModuleReader,
  });
  await mkdir(outDir, { recursive: true });
  await Promise.all([
    writeFile(serverPath, result.code, "utf8"),
    writeFile(manifestPath, `${JSON.stringify(result.manifest, null, 2)}\n`, "utf8"),
    writeFile(analysisPath, `${JSON.stringify(result.analysis, null, 2)}\n`, "utf8"),
    writeFile(openapiPath, `${JSON.stringify(result.openapi, null, 2)}\n`, "utf8"),
  ]);
  return { ...result, serverPath, manifestPath, analysisPath, openapiPath };
}
