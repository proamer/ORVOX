import ts from "typescript";

/** Where in the source an error is. Lines and columns count from 1. */
export type SourceLocation = Readonly<{
  file: string;
  line: number;
  column: number;
  /** The whole line, so it can be shown without reading the file again. */
  text: string;
}>;

export class CompileError extends Error {
  /** Absent only when nothing in particular is at fault, like a missing `orvox()`. */
  location?: SourceLocation;

  constructor(
    readonly code: string,
    message: string,
    location?: SourceLocation,
  ) {
    super(message);
    this.name = "CompileError";
    if (location) this.location = location;
  }
}

export const locate = (
  node: ts.Node,
  file = node.getSourceFile(),
  position = node.getStart(file),
): SourceLocation => {
  const { line, character } = file.getLineAndCharacterOfPosition(position);
  const start = file.getPositionOfLineAndCharacter(line, 0);
  return {
    file: file.fileName,
    line: line + 1,
    column: character + 1,
    text: /^.*/.exec(file.text.slice(start))![0],
  };
};

/**
 * Runs `run`, and gives whatever it refuses the place `node` was written. The
 * innermost call wins, so wrapping a whole route still lets a schema inside it
 * -- or in another file -- point at itself.
 */
export const at = <T>(node: ts.Node, run: () => T): T => {
  try {
    return run();
  } catch (error) {
    if (error instanceof CompileError && !error.location) error.location = locate(node);
    throw error;
  }
};

/** A file the parser gave up on says so here, not wherever the damage shows. */
export const refuseSyntaxErrors = (file: ts.SourceFile) => {
  const [first] = (file as ts.SourceFile & { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics ?? [];
  if (!first) return;
  throw new CompileError(
    "ORVOX_PARSE_ERROR",
    ts.flattenDiagnosticMessageText(first.messageText, "\n"),
    locate(file, file, first.start ?? 0),
  );
};
