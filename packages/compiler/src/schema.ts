import ts from "typescript";
import { at } from "./errors.ts";
import type { Modules } from "./modules.ts";

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

type StringIR = {
  kind: "string";
  min?: number;
  max?: number;
  pattern?: { source: string; flags: string };
  format?: string;
};

export type SchemaIR =
  | StringIR
  | { kind: "integer"; min?: number; max?: number }
  | { kind: "number"; min?: number; max?: number }
  | { kind: "boolean" }
  | { kind: "literal"; value: string | number | boolean }
  | { kind: "enum"; values: Array<string | number | boolean> }
  | { kind: "union"; tag: string; branches: SchemaIR[] }
  | { kind: "optional"; inner: SchemaIR }
  | { kind: "nullable"; inner: SchemaIR }
  | { kind: "default"; inner: SchemaIR; value: Json }
  | { kind: "array"; items: SchemaIR; min?: number; max?: number }
  | {
      kind: "object";
      properties: PropertyIR[];
    };

type PropertyIR = {
  name: string;
  /** Whether the sender has to include it. A default makes this false. */
  required: boolean;
  schema: SchemaIR;
  /** Wrapped, because `null` is a default too. */
  default?: { value: Json };
};

type Fail = (code: string, message: string) => never;

const unwrap = (input: ts.Expression): ts.Expression => {
  while (
    ts.isParenthesizedExpression(input) ||
    ts.isAsExpression(input) ||
    ts.isSatisfiesExpression(input)
  ) {
    input = input.expression;
  }
  return input;
};

const numberLiteral = (input: ts.Expression | undefined) => {
  if (!input) return undefined;
  input = unwrap(input);
  if (ts.isNumericLiteral(input)) return Number(input.text);
  if (
    ts.isPrefixUnaryExpression(input) &&
    ts.isNumericLiteral(input.operand) &&
    [ts.SyntaxKind.MinusToken, ts.SyntaxKind.PlusToken].includes(input.operator)
  ) {
    const value = Number(input.operand.text);
    return input.operator === ts.SyntaxKind.MinusToken ? -value : value;
  }
  return undefined;
};

const literalValue = (input: ts.Expression | undefined) => {
  if (!input) return undefined;
  const node = unwrap(input);
  if (ts.isStringLiteralLike(node)) return node.text;
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  const value = numberLiteral(node);
  return value !== undefined && Number.isFinite(value) ? value : undefined;
};

/**
 * What each format accepts. `matches` never backtracks over more than one label
 * or field, so a hostile string costs its own length. `also` covers what a
 * pattern cannot: a date that exists, and what URL itself takes.
 */
const formats: Record<string, { matches: string; label: string; also?: (value: string) => string }> = {
  email: {
    label: "an email address",
    matches: "/^[\\w.!#$%&'*+/=?^`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/",
  },
  uuid: {
    label: "a UUID",
    matches: "/^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/",
  },
  date: {
    label: "a date (YYYY-MM-DD)",
    matches: "/^\\d{4}-\\d{2}-\\d{2}$/",
    // February 30th parses, as March 2nd, so it has to come back unchanged.
    also: value => `new Date(${value}).toJSON()?.slice(0, 10) === ${value}`,
  },
  "date-time": {
    label: "a date and time with an offset (RFC 3339)",
    matches: "/^\\d{4}-\\d{2}-\\d{2}T(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d(?:\\.\\d+)?(?:Z|[+-](?:[01]\\d|2[0-3]):[0-5]\\d)$/",
    also: value => `new Date(${value}.slice(0, 10)).toJSON()?.slice(0, 10) === ${value}.slice(0, 10)`,
  },
  uri: {
    label: "an absolute URI",
    matches: "/^[a-zA-Z][a-zA-Z0-9+.-]*:\\S+$/",
    also: value => `URL.canParse(${value})`,
  },
};

const parsePattern = (input: ts.Expression, fail: Fail): StringIR["pattern"] => {
  input = unwrap(input);
  if (!ts.isRegularExpressionLiteral(input)) {
    return fail("ORVOX_STATIC_SCHEMA_REQUIRED", 'Schema option "pattern" must be a regular expression literal.');
  }
  const end = input.text.lastIndexOf("/");
  const source = input.text.slice(1, end);
  const flags = input.text.slice(end + 1);
  if (flags !== "" && flags !== "u") {
    return fail(
      "ORVOX_SCHEMA_OPTION",
      `Schema option "pattern" cannot use the flag "${flags}"; openapi.json has nowhere to say so. Spell it out in the pattern.`,
    );
  }
  try {
    new RegExp(source, flags);
  } catch (error) {
    return fail("ORVOX_SCHEMA_OPTION", `Schema option "pattern" is not valid: ${(error as Error).message}`);
  }
  return { source, flags };
};

/** `undefined` when it is not a literal, since `null` is one. */
const jsonLiteral = (input: ts.Expression): Json | undefined => {
  input = unwrap(input);
  if (input.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isArrayLiteralExpression(input)) {
    const items = input.elements.map(jsonLiteral);
    return items.includes(undefined) ? undefined : items as Json[];
  }
  if (ts.isObjectLiteralExpression(input)) {
    const result: { [key: string]: Json } = {};
    for (const property of input.properties) {
      if (
        !ts.isPropertyAssignment(property) ||
        (!ts.isIdentifier(property.name) && !ts.isStringLiteralLike(property.name)) ||
        property.name.text === "__proto__"
      ) return undefined;
      const value = jsonLiteral(property.initializer);
      if (value === undefined) return undefined;
      result[property.name.text] = value;
    }
    return result;
  }
  return literalValue(input);
};

export const MISPLACED_DEFAULT =
  "t.default() fills in a missing t.object() property, so that is the only place it can go.";

const parseBounds = (
  input: ts.Expression | undefined,
  fail: Fail,
  fractional = false,
  text = false,
): Omit<StringIR, "kind"> => {
  if (!input) return {};
  input = unwrap(input);
  if (!ts.isObjectLiteralExpression(input)) {
    return fail("ORVOX_STATIC_SCHEMA_REQUIRED", "Schema options must be object literals.");
  }
  const result: Omit<StringIR, "kind"> = {};
  for (const property of input.properties) {
    if (
      !ts.isPropertyAssignment(property) ||
      (!ts.isIdentifier(property.name) && !ts.isStringLiteralLike(property.name))
    ) {
      return fail("ORVOX_STATIC_SCHEMA_REQUIRED", "Schema options must use static properties.");
    }
    const name = property.name.text;
    if (text && name === "pattern") {
      result.pattern = parsePattern(property.initializer, fail)!;
      continue;
    }
    if (text && name === "format") {
      const format = literalValue(property.initializer);
      if (typeof format !== "string" || !Object.hasOwn(formats, format)) {
        return fail(
          "ORVOX_SCHEMA_OPTION",
          `Schema option "format" must be one of ${Object.keys(formats).map(item => JSON.stringify(item)).join(", ")}.`,
        );
      }
      result.format = format;
      continue;
    }
    if (name !== "min" && name !== "max") {
      return fail("ORVOX_SCHEMA_OPTION", `Unsupported schema option "${name}".`);
    }
    const value = numberLiteral(property.initializer);
    if (value === undefined || (fractional ? !Number.isFinite(value) : !Number.isInteger(value))) {
      return fail(
        "ORVOX_STATIC_SCHEMA_REQUIRED",
        `Schema option "${name}" must be ${fractional ? "a numeric" : "an integer"} literal.`,
      );
    }
    result[name] = value;
  }
  if (result.min !== undefined && result.max !== undefined && result.min > result.max) {
    return fail("ORVOX_SCHEMA_BOUNDS", "Schema min cannot exceed max.");
  }
  return result;
};

export const parseSchemaExpression = (
  input: ts.Expression,
  modules: Modules,
  /** Entry-file names consumed here, so their declarations can be erased. */
  usedDeclarations: Set<string>,
  fail: Fail,
  resolving = new Set<ts.Node>(),
): SchemaIR =>
  at(input, () => readSchema(input, modules, usedDeclarations, fail, resolving));

function readSchema(
  input: ts.Expression,
  modules: Modules,
  usedDeclarations: Set<string>,
  fail: Fail,
  resolving: Set<ts.Node>,
): SchemaIR {
  input = unwrap(input);
  const anywhere = (inner: ts.Expression) =>
    parseSchemaExpression(inner, modules, usedDeclarations, fail, resolving);
  const nested = (inner: ts.Expression) => {
    const schema = anywhere(inner);
    return schema.kind === "default" ? fail("ORVOX_SCHEMA_OPTION", MISPLACED_DEFAULT) : schema;
  };
  if (modules.isReference(input)) {
    const name = input.getText();
    const initializer = modules.initializer(input);
    if (!initializer) {
      return fail("ORVOX_STATIC_SCHEMA_REQUIRED", `Schema "${name}" must be a top-level const.`);
    }
    if (resolving.has(initializer)) {
      return fail("ORVOX_SCHEMA_CYCLE", `Schema "${name}" references itself.`);
    }
    if (input.getSourceFile() === modules.entry) usedDeclarations.add(name);
    resolving.add(initializer);
    const schema = anywhere(initializer);
    resolving.delete(initializer);
    return schema;
  }
  if (
    !ts.isCallExpression(input) ||
    !ts.isPropertyAccessExpression(input.expression) ||
    modules.orvoxExport(input.expression.expression) !== "t"
  ) {
    return fail("ORVOX_STATIC_SCHEMA_REQUIRED", "Schemas must use the imported t builders.");
  }
  const method = input.expression.name.text;
  if (method === "string" || method === "int") {
    return method === "int"
      ? { kind: "integer", ...parseBounds(input.arguments[0], fail) }
      : { kind: "string", ...parseBounds(input.arguments[0], fail, false, true) };
  }
  if (method === "boolean") {
    if (input.arguments.length) return fail("ORVOX_SCHEMA_ARGUMENT", "t.boolean() takes no arguments.");
    return { kind: "boolean" };
  }
  if (method === "optional") {
    const inner = input.arguments[0];
    if (!inner) return fail("ORVOX_SCHEMA_ARGUMENT", "t.optional() requires a schema.");
    return {
      kind: "optional",
      inner: nested(inner),
    };
  }
  if (method === "nullable") {
    if (!input.arguments[0]) return fail("ORVOX_SCHEMA_ARGUMENT", "t.nullable() requires a schema.");
    const inner = nested(input.arguments[0]);
    if (inner.kind === "optional") {
      return fail("ORVOX_SCHEMA_OPTION", "t.nullable() cannot wrap t.optional(); write t.optional(t.nullable(...)).");
    }
    return { kind: "nullable", inner };
  }
  if (method === "default") {
    if (input.arguments.length !== 2) {
      return fail("ORVOX_SCHEMA_ARGUMENT", "t.default() requires a schema and a value.");
    }
    const inner = nested(input.arguments[0]!);
    if (inner.kind === "optional") {
      return fail("ORVOX_SCHEMA_OPTION", "t.default() already covers a missing value, so it cannot wrap t.optional().");
    }
    const value = jsonLiteral(input.arguments[1]!);
    if (value === undefined) {
      return fail("ORVOX_STATIC_SCHEMA_REQUIRED", "t.default() requires a literal value: JSON the compiler can read without running it.");
    }
    const issue = validateNow(inner, value);
    if (issue) return fail("ORVOX_SCHEMA_OPTION", `t.default() value does not satisfy its own schema. ${issue}`);
    return { kind: "default", inner, value };
  }
  if (method === "number") {
    return { kind: "number", ...parseBounds(input.arguments[0], fail, true) };
  }
  if (method === "literal") {
    const value = literalValue(input.arguments[0]);
    if (value === undefined) {
      return fail("ORVOX_STATIC_SCHEMA_REQUIRED", "t.literal() requires a string, number, or boolean literal.");
    }
    return { kind: "literal", value };
  }
  if (method === "enum") {
    const list = input.arguments[0] && unwrap(input.arguments[0]);
    if (!list || !ts.isArrayLiteralExpression(list)) {
      return fail("ORVOX_STATIC_SCHEMA_REQUIRED", "t.enum() requires an array literal.");
    }
    const values: Array<string | number | boolean> = [];
    for (const element of list.elements) {
      const value = literalValue(element);
      if (value === undefined) {
        return fail("ORVOX_STATIC_SCHEMA_REQUIRED", "t.enum() values must be string, number, or boolean literals.");
      }
      if (values.includes(value)) return fail("ORVOX_SCHEMA_OPTION", "t.enum() values must be distinct.");
      values.push(value);
    }
    if (!values.length) return fail("ORVOX_SCHEMA_OPTION", "t.enum() requires at least one value.");
    return { kind: "enum", values };
  }
  if (method === "union") {
    const tag = input.arguments[0] && unwrap(input.arguments[0]);
    if (!tag || !ts.isStringLiteralLike(tag)) {
      return fail("ORVOX_STATIC_SCHEMA_REQUIRED", "t.union() requires a string literal tag.");
    }
    const list = input.arguments[1] && unwrap(input.arguments[1]);
    if (!list || !ts.isArrayLiteralExpression(list)) {
      return fail("ORVOX_STATIC_SCHEMA_REQUIRED", "t.union() requires an array literal of branches.");
    }
    const branches = list.elements.map(nested);
    if (branches.length < 2) {
      return fail("ORVOX_SCHEMA_OPTION", "t.union() requires at least two branches.");
    }
    // The tag has to select exactly one branch, or the switch cannot be written.
    const seen = new Set<string>();
    branches.forEach((branch, index) => {
      if (branch.kind !== "object") {
        fail("ORVOX_SCHEMA_OPTION", `Union branch ${index + 1} must be a t.object().`);
        return;
      }
      const property = branch.properties.find(item => item.name === tag.text);
      if (!property || !property.required || property.schema.kind !== "literal") {
        fail(
          "ORVOX_SCHEMA_OPTION",
          `Union branch ${index + 1} must set ${JSON.stringify(tag.text)} to a literal so the tag can select it.`,
        );
        return;
      }
      const key = JSON.stringify(property.schema.value);
      if (seen.has(key)) {
        fail("ORVOX_SCHEMA_OPTION", `Union branches ${JSON.stringify(tag.text)} values must be distinct.`);
      }
      seen.add(key);
    });
    return { kind: "union", tag: tag.text, branches };
  }
  if (method === "array") {
    const items = input.arguments[0];
    if (!items) return fail("ORVOX_SCHEMA_ARGUMENT", "t.array() requires an item schema.");
    return {
      kind: "array",
      items: nested(items),
      ...parseBounds(input.arguments[1], fail),
    };
  }
  if (method === "object") {
    const shape = input.arguments[0] && unwrap(input.arguments[0]);
    if (!shape || !ts.isObjectLiteralExpression(shape)) {
      return fail("ORVOX_STATIC_SCHEMA_REQUIRED", "t.object() requires an object literal.");
    }
    const properties: PropertyIR[] = [];
    for (const property of shape.properties) {
      if (
        !ts.isPropertyAssignment(property) ||
        (!ts.isIdentifier(property.name) && !ts.isStringLiteralLike(property.name))
      ) {
        return fail("ORVOX_STATIC_SCHEMA_REQUIRED", "Object schemas must use static property assignments.");
      }
      const name = property.name.text;
      if (properties.some(item => item.name === name)) {
        return fail("ORVOX_SCHEMA_PROPERTY", `Duplicate schema property "${name}".`);
      }
      const schema = anywhere(property.initializer);
      if (schema.kind === "optional") properties.push({ name, required: false, schema: schema.inner });
      else if (schema.kind === "default") {
        properties.push({ name, required: false, schema: schema.inner, default: { value: schema.value } });
      } else properties.push({ name, required: true, schema });
    }
    return { kind: "object", properties };
  }
  return fail("ORVOX_SCHEMA_BUILDER", `Unsupported schema builder "t.${method}".`);
}

/** Whether one string on the wire can stand for it, which is all a URL has. */
export const isWireValue = (schema: SchemaIR) =>
  ["string", "integer", "number", "boolean", "literal", "enum"].includes(schema.kind);

const propertyPath = (name: string) =>
  /^[A-Za-z_$][\w$]*$/.test(name) ? `.${name}` : `[${JSON.stringify(name)}]`;

/** Length, pattern, and format: what a string is held to wherever it came from. */
const stringChecks = (
  schema: StringIR,
  value: string,
  invalid: (code: string, message: string) => string,
) => {
  const lines: string[] = [];
  if (schema.min !== undefined) {
    lines.push(`if (${value}.length < ${schema.min}) ${invalid("min_length", `Expected at least ${schema.min} character${schema.min === 1 ? "" : "s"}.`)}`);
  }
  if (schema.max !== undefined) {
    lines.push(`if (${value}.length > ${schema.max}) ${invalid("max_length", `Expected at most ${schema.max} character${schema.max === 1 ? "" : "s"}.`)}`);
  }
  if (schema.pattern) {
    const pattern = `/${schema.pattern.source}/${schema.pattern.flags}`;
    lines.push(`if (!${pattern}.test(${value})) ${invalid("invalid_format", `Expected a string matching ${pattern}.`)}`);
  }
  if (schema.format) {
    const { matches, also, label } = formats[schema.format]!;
    const test = `${matches}.test(${value})`;
    lines.push(`if (!${also ? `(${test} && ${also(value)})` : test}) ${invalid("invalid_format", `Expected ${label}.`)}`);
  }
  return lines;
};

/**
 * The first complaint the emitted validator has about a value, at build time.
 * Running that code rather than a second implementation of it means a default
 * can never be something a client would be refused for sending.
 */
const validateNow = (schema: SchemaIR, value: Json): string | undefined =>
  new Function(
    "value",
    "__orvoxValidationError",
    ts.transpile(emitValidation(schema, "value").join("\n"), { target: ts.ScriptTarget.ESNext }),
  )(value, (path: string, _code: string, message: string) => `${path}: ${message}`);

export function emitValidation(schema: SchemaIR, value: string, headers = "") {
  let nextId = 0;
  const suffix = headers ? `, ${headers}` : "";
  const invalid = (path: string, code: string, message: string) =>
    `return __orvoxValidationError(${path}, ${JSON.stringify(code)}, ${JSON.stringify(message)}${suffix});`;
  const emit = (current: SchemaIR, currentValue: string, path: string): string[] => {
    if (current.kind === "string") {
      return [
        `if (typeof ${currentValue} !== "string") ${invalid(path, "invalid_type", "Expected a string.")}`,
        ...stringChecks(current, currentValue, (code, message) => invalid(path, code, message)),
      ];
    }
    if (current.kind === "integer") {
      const lines = [
        `if (!Number.isInteger(${currentValue})) ${invalid(path, "invalid_type", "Expected an integer.")}`,
      ];
      if (current.min !== undefined) lines.push(`if ((${currentValue} as number) < ${current.min}) ${invalid(path, "min_value", `Expected a value greater than or equal to ${current.min}.`)}`);
      if (current.max !== undefined) lines.push(`if ((${currentValue} as number) > ${current.max}) ${invalid(path, "max_value", `Expected a value less than or equal to ${current.max}.`)}`);
      return lines;
    }
    if (current.kind === "number") {
      const lines = [
        `if (typeof ${currentValue} !== "number" || !Number.isFinite(${currentValue})) ${invalid(path, "invalid_type", "Expected a number.")}`,
      ];
      if (current.min !== undefined) lines.push(`if ((${currentValue} as number) < ${current.min}) ${invalid(path, "min_value", `Expected a value greater than or equal to ${current.min}.`)}`);
      if (current.max !== undefined) lines.push(`if ((${currentValue} as number) > ${current.max}) ${invalid(path, "max_value", `Expected a value less than or equal to ${current.max}.`)}`);
      return lines;
    }
    if (current.kind === "boolean") {
      return [`if (typeof ${currentValue} !== "boolean") ${invalid(path, "invalid_type", "Expected a boolean.")}`];
    }
    if (current.kind === "literal") {
      return [
        `if (${currentValue} !== ${JSON.stringify(current.value)}) ${invalid(path, "invalid_value", `Expected ${JSON.stringify(current.value)}.`)}`,
      ];
    }
    if (current.kind === "enum") {
      const allowed = current.values.map(value => JSON.stringify(value));
      return [
        `if (!${JSON.stringify(current.values)}.includes(${currentValue} as never)) ${invalid(path, "invalid_value", `Expected one of ${allowed.join(", ")}.`)}`,
      ];
    }
    if (current.kind === "union") {
      // Switching on the tag is what lets a failure be reported against the one
      // branch the tag chose, instead of a pile of "none of these matched".
      const tagPath = `${path} + ${JSON.stringify(propertyPath(current.tag))}`;
      const tagValue = `(${currentValue} as Record<string, unknown>)[${JSON.stringify(current.tag)}]`;
      const tags = current.branches.map(branch => {
        const property = branch.kind === "object"
          ? branch.properties.find(item => item.name === current.tag)
          : undefined;
        return property && property.schema.kind === "literal" ? property.schema.value : undefined;
      });
      const lines = [
        `if (${currentValue} === null || typeof ${currentValue} !== "object" || Array.isArray(${currentValue})) ${invalid(path, "invalid_type", "Expected an object.")}`,
        `switch (${tagValue}) {`,
      ];
      current.branches.forEach((branch, index) => {
        lines.push(`  case ${JSON.stringify(tags[index])}: {`);
        lines.push(...emit(branch, currentValue, path).map(line => `    ${line}`));
        lines.push("    break;");
        lines.push("  }");
      });
      const allowed = tags.map(value => JSON.stringify(value));
      lines.push(`  default: ${invalid(tagPath, "invalid_value", `Expected one of ${allowed.join(", ")}.`)}`);
      lines.push("}");
      return lines;
    }
    if (current.kind === "optional") {
      const lines = emit(current.inner, currentValue, path);
      return [`if (${currentValue} !== undefined) {`, ...lines.map(line => `  ${line}`), "}"];
    }
    if (current.kind === "nullable") {
      const lines = emit(current.inner, currentValue, path);
      return [`if (${currentValue} !== null) {`, ...lines.map(line => `  ${line}`), "}"];
    }
    if (current.kind === "default") throw new Error(MISPLACED_DEFAULT);
    if (current.kind === "array") {
      const lines = [
        `if (!Array.isArray(${currentValue})) ${invalid(path, "invalid_type", "Expected an array.")}`,
      ];
      if (current.min !== undefined) lines.push(`if (${currentValue}.length < ${current.min}) ${invalid(path, "min_items", `Expected at least ${current.min} item${current.min === 1 ? "" : "s"}.`)}`);
      if (current.max !== undefined) lines.push(`if (${currentValue}.length > ${current.max}) ${invalid(path, "max_items", `Expected at most ${current.max} item${current.max === 1 ? "" : "s"}.`)}`);
      const index = `__orvoxIndex${nextId++}`;
      const item = `__orvoxValue${nextId++}`;
      lines.push(`for (let ${index} = 0; ${index} < ${currentValue}.length; ${index}++) {`);
      lines.push(`  const ${item}: unknown = ${currentValue}[${index}];`);
      lines.push(...emit(current.items, item, `${path} + "[" + ${index} + "]"`).map(line => `  ${line}`));
      lines.push("}");
      return lines;
    }
    const object = `__orvoxValue${nextId++}`;
    const lines = [
      `if (${currentValue} === null || typeof ${currentValue} !== "object" || Array.isArray(${currentValue})) ${invalid(path, "invalid_type", "Expected an object.")}`,
      `const ${object} = ${currentValue} as Record<string, unknown>;`,
    ];
    for (const property of current.properties) {
      const propertyValue = `__orvoxValue${nextId++}`;
      const key = JSON.stringify(property.name);
      const propertyIssuePath = `${path} + ${JSON.stringify(propertyPath(property.name))}`;
      if (property.required) {
        lines.push(`if (!Object.hasOwn(${object}, ${key})) ${invalid(propertyIssuePath, "required", "Required property is missing.")}`);
        lines.push(`const ${propertyValue}: unknown = ${object}[${key}];`);
        lines.push(...emit(property.schema, propertyValue, propertyIssuePath));
      } else if (property.default) {
        // Written out per request, so no two of them share an array.
        lines.push(`if (!Object.hasOwn(${object}, ${key})) {`);
        lines.push(`  ${object}[${key}] = ${JSON.stringify(property.default.value)};`);
        lines.push("} else {");
        lines.push(`  const ${propertyValue}: unknown = ${object}[${key}];`);
        lines.push(...emit(property.schema, propertyValue, propertyIssuePath).map(line => `  ${line}`));
        lines.push("}");
      } else {
        lines.push(`if (Object.hasOwn(${object}, ${key}) && ${object}[${key}] !== undefined) {`);
        lines.push(`  const ${propertyValue}: unknown = ${object}[${key}];`);
        lines.push(...emit(property.schema, propertyValue, propertyIssuePath).map(line => `  ${line}`));
        lines.push("}");
      }
    }
    const known = JSON.stringify(current.properties.map(property => property.name));
    const unknownKey = `__orvoxKey${nextId++}`;
    lines.push(`for (const ${unknownKey} of Object.keys(${object})) {`);
    lines.push(`  if (!${known}.includes(${unknownKey})) ${invalid(`${path} + "." + ${unknownKey}`, "unknown_property", "Unknown property is not allowed.")}`);
    lines.push("}");
    return lines;
  };
  return emit(schema, value, JSON.stringify("$"));
}

/** A property as the sender sees it: what may be left out, and what stands in for it. */
export const propertyToOpenAPI = (property: PropertyIR) => ({
  ...schemaToOpenAPI(property.schema),
  ...(property.default ? { default: property.default.value } : {}),
});

/**
 * `sent` is what a client may send; otherwise it is what a handler returns, where
 * a property with a default is simply always there.
 */
export function schemaToOpenAPI(schema: SchemaIR, sent = true): Record<string, unknown> {
  if (schema.kind === "number") {
    return {
      type: "number",
      ...(schema.min === undefined ? {} : { minimum: schema.min }),
      ...(schema.max === undefined ? {} : { maximum: schema.max }),
    };
  }
  if (schema.kind === "literal") return { const: schema.value };
  if (schema.kind === "enum") return { enum: [...schema.values] };
  if (schema.kind === "union") {
    return {
      oneOf: schema.branches.map(branch => schemaToOpenAPI(branch, sent)),
      discriminator: { propertyName: schema.tag },
    };
  }
  if (schema.kind === "string") {
    return {
      type: "string",
      ...(schema.min === undefined ? {} : { minLength: schema.min }),
      ...(schema.max === undefined ? {} : { maxLength: schema.max }),
      ...(schema.pattern ? { pattern: schema.pattern.source } : {}),
      ...(schema.format ? { format: schema.format } : {}),
    };
  }
  if (schema.kind === "integer") {
    return {
      type: "integer",
      ...(schema.min === undefined ? {} : { minimum: schema.min }),
      ...(schema.max === undefined ? {} : { maximum: schema.max }),
    };
  }
  if (schema.kind === "boolean") return { type: "boolean" };
  if (schema.kind === "optional" || schema.kind === "default") return schemaToOpenAPI(schema.inner, sent);
  if (schema.kind === "nullable") {
    return { anyOf: [schemaToOpenAPI(schema.inner, sent), { type: "null" }] };
  }
  if (schema.kind === "array") {
    return {
      type: "array",
      items: schemaToOpenAPI(schema.items, sent),
      ...(schema.min === undefined ? {} : { minItems: schema.min }),
      ...(schema.max === undefined ? {} : { maxItems: schema.max }),
    };
  }
  const required = schema.properties
    .filter(property => property.required || (!sent && property.default))
    .map(property => property.name);
  return {
    type: "object",
    properties: Object.fromEntries(schema.properties.map(property => [
      property.name,
      sent ? propertyToOpenAPI(property) : schemaToOpenAPI(property.schema, sent),
    ])),
    additionalProperties: false,
    ...(required.length ? { required } : {}),
  };
}

/**
 * Query and path values arrive as strings, so a declared `t.int()` there can
 * only mean "parse this". Bodies are JSON and keep their own types, so
 * `emitValidation` above never coerces. Position decides, not a separate
 * builder.
 *
 * Unlike bodies, a string map is left open: undeclared parameters are ignored
 * rather than rejected. Nothing undeclared reaches the handler either way, and
 * rejecting them would break on every `utm_source` in the wild.
 */
export function emitStringMapValidation(
  schema: SchemaIR,
  target: string,
  read: (name: string, all: boolean) => string,
  headers = "",
  label = "query parameter",
) {
  if (schema.kind !== "object") {
    throw new Error("String map schemas must be objects.");
  }
  const suffix = headers ? `, ${headers}` : "";
  const invalid = (path: string, code: string, message: string) =>
    `return __orvoxValidationError(${path}, ${JSON.stringify(code)}, ${JSON.stringify(message)}${suffix});`;

  /** Checks one string and hands the value it stands for to `keep`. */
  const convert = (
    inner: SchemaIR,
    raw: string,
    path: string,
    keep: (value: string) => string,
  ): string[] => {
    if (inner.kind === "string") {
      return [
        ...stringChecks(inner, raw, (code, message) => invalid(path, code, message)),
        keep(raw),
      ];
    }
    if (inner.kind === "integer" || inner.kind === "number") {
      const number = `${raw}_n`;
      const [test, expected] = inner.kind === "integer"
        ? ["Number.isInteger", "Expected an integer."]
        : ["Number.isFinite", "Expected a number."];
      return [
        `const ${number} = Number(${raw});`,
        `if (${raw}.trim() === "" || !${test}(${number})) ${invalid(path, "invalid_type", expected!)}`,
        ...(inner.min === undefined ? [] : [`if (${number} < ${inner.min}) ${invalid(path, "min_value", `Expected a value greater than or equal to ${inner.min}.`)}`]),
        ...(inner.max === undefined ? [] : [`if (${number} > ${inner.max}) ${invalid(path, "max_value", `Expected a value less than or equal to ${inner.max}.`)}`]),
        keep(number),
      ];
    }
    if (inner.kind === "boolean") {
      return [
        `if (${raw} !== "true" && ${raw} !== "false") ${invalid(path, "invalid_type", "Expected true or false.")}`,
        keep(`${raw} === "true"`),
      ];
    }
    if (inner.kind !== "literal" && inner.kind !== "enum") {
      throw new Error(`A ${label} must be a primitive, literal, or enum.`);
    }
    // The wire only carries strings, so each allowed value is matched by the
    // text that would produce it and handed back as the declared type.
    const values = inner.kind === "literal" ? [inner.value] : inner.values;
    const arms = values.map(value => `${raw} === ${JSON.stringify(String(value))}`);
    const named = values.map(value => JSON.stringify(value));
    const mapped = values
      .map((value, index) => `${arms[index]} ? ${JSON.stringify(value)}`)
      .join(" : ");
    return [
      `if (!(${arms.join(" || ")})) ${invalid(
        path,
        "invalid_value",
        values.length === 1 ? `Expected ${named[0]}.` : `Expected one of ${named.join(", ")}.`,
      )}`,
      keep(`${mapped} : ${raw}`),
    ];
  };

  // Built loose, then handed over under the type the schema describes -- the
  // handler destructures this, so `Record<string, unknown>` would make every
  // converted value `unknown` in the file that gets type-checked.
  const accumulator = `${target}__raw`;
  const lines = [`const ${accumulator}: Record<string, unknown> = {};`];
  for (const property of schema.properties) {
    // parseSchemaExpression already unwraps t.optional() into required:false,
    // so property.schema is the primitive itself.
    const inner = property.schema;
    const raw = `__orvoxRaw_${property.name.replace(/[^\w$]/g, "_")}`;
    const path = JSON.stringify(`$.${property.name}`);
    const keep = (value: string) => `${accumulator}[${JSON.stringify(property.name)}] = ${value};`;
    const body = inner.kind !== "array" ? convert(inner, raw, path, keep) : [
      ...(inner.min === undefined ? [] : [`if (${raw}.length < ${inner.min}) ${invalid(path, "min_items", `Expected at least ${inner.min} item${inner.min === 1 ? "" : "s"}.`)}`]),
      ...(inner.max === undefined ? [] : [`if (${raw}.length > ${inner.max}) ${invalid(path, "max_items", `Expected at most ${inner.max} item${inner.max === 1 ? "" : "s"}.`)}`]),
      `const ${raw}_items: unknown[] = [];`,
      `for (const [${raw}_index, ${raw}_item] of ${raw}.entries()) {`,
      ...convert(
        inner.items,
        `${raw}_item`,
        `${JSON.stringify(`$.${property.name}[`)} + ${raw}_index + "]"`,
        value => `${raw}_items.push(${value});`,
      ).map(line => `  ${line}`),
      "}",
      keep(`${raw}_items`),
    ];
    const absent = inner.kind === "array"
      ? `${raw}.length === 0`
      : `${raw} === null || ${raw} === undefined`;

    lines.push(`{`);
    lines.push(`  const ${raw} = ${read(property.name, inner.kind === "array")};`);
    lines.push(`  if (${absent}) {`);
    lines.push(property.required
      ? `    ${invalid(path, "required", `Required ${label} is missing.`)}`
      : property.default
        ? `    ${keep(JSON.stringify(property.default.value))}`
        : `    /* optional */`);
    lines.push(`  } else {`);
    lines.push(...body.map(line => `    ${line}`));
    lines.push(`  }`);
    lines.push(`}`);
  }
  lines.push(`const ${target} = ${accumulator} as ${schemaToTypeText(schema)};`);
  return lines;
}

/**
 * The IR spelled out as a TypeScript type.
 *
 * `type X = Infer<typeof S>` is the documented way to name a body's shape, but
 * it keeps S alive as a value and drags @orvox/core into the deployed file for
 * a type that is erased anyway. The compiler already knows the shape, so it
 * writes it out and lets S go.
 */
export function schemaToTypeText(schema: SchemaIR): string {
  if (schema.kind === "string") return "string";
  if (schema.kind === "integer" || schema.kind === "number") return "number";
  if (schema.kind === "boolean") return "boolean";
  if (schema.kind === "literal") return JSON.stringify(schema.value);
  if (schema.kind === "enum") return schema.values.map(value => JSON.stringify(value)).join(" | ");
  if (schema.kind === "optional") return `${schemaToTypeText(schema.inner)} | undefined`;
  if (schema.kind === "nullable") return `${schemaToTypeText(schema.inner)} | null`;
  if (schema.kind === "default") return schemaToTypeText(schema.inner);
  if (schema.kind === "union") {
    return schema.branches.map(branch => `(${schemaToTypeText(branch)})`).join(" | ");
  }
  if (schema.kind === "array") {
    const item = schemaToTypeText(schema.items);
    return /^[A-Za-z0-9_$.]+$/.test(item) ? `${item}[]` : `Array<${item}>`;
  }
  const properties = schema.properties.map(property => {
    const key = /^[A-Za-z_$][\w$]*$/.test(property.name) ? property.name : JSON.stringify(property.name);
    return `${key}${property.required || property.default ? "" : "?"}: ${schemaToTypeText(property.schema)}`;
  });
  return properties.length ? `{ ${properties.join("; ")} }` : "{}";
}
