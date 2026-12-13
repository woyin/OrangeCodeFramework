import ts from 'typescript';

/** One exported `defineRoute(...)` call found in a route source file. */
export interface DiscoveredRoute {
  /** Exported variable name that holds the route definition. */
  readonly symbol: string;
  readonly id: string;
  readonly path: string;
  /** Module specifier exactly as written in the lazy import. */
  readonly component: string;
  readonly permission?: string;
  /** One-based line of the `defineRoute(...)` call. */
  readonly line: number;
}

const framework = '@orangecode/orangeview';

interface Bindings {
  readonly routes: Set<string>;
  readonly namespaces: Set<string>;
}

function bindingsOf(source: ts.SourceFile): Bindings {
  const routes = new Set<string>();
  const namespaces = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLike(statement.moduleSpecifier)) continue;
    if (statement.moduleSpecifier.text !== framework) continue;
    const named = statement.importClause?.namedBindings;
    if (named && ts.isNamedImports(named)) {
      for (const element of named.elements) {
        if ((element.propertyName ?? element.name).text === 'defineRoute') routes.add(element.name.text);
      }
    } else if (named && ts.isNamespaceImport(named)) {
      namespaces.add(named.name.text);
    }
  }
  return { routes, namespaces };
}

function declaresRoute(callee: ts.Expression, bindings: Bindings): boolean {
  if (ts.isIdentifier(callee)) return bindings.routes.has(callee.text);
  return ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
    && bindings.namespaces.has(callee.expression.text) && callee.name.text === 'defineRoute';
}

function property(object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  for (const entry of object.properties) {
    if (ts.isPropertyAssignment(entry) && ts.isIdentifier(entry.name) && entry.name.text === name) {
      return entry.initializer;
    }
  }
  return undefined;
}

function returnedExpression(body: ts.Block): ts.Expression | undefined {
  const [statement, ...rest] = body.statements;
  if (rest.length || !statement || !ts.isReturnStatement(statement)) return undefined;
  return statement.expression;
}

/** Returns the module specifier of a lazy `() => import('./View.vue')` component. */
function lazyImport(value: ts.Expression | undefined): string | undefined {
  if (!value) return undefined;
  const body = ts.isArrowFunction(value) || ts.isFunctionExpression(value) ? value.body : undefined;
  const expression = body && ts.isBlock(body) ? returnedExpression(body) : body;
  if (!expression || !ts.isCallExpression(expression)) return undefined;
  if (expression.expression.kind !== ts.SyntaxKind.ImportKeyword || expression.arguments.length !== 1) return undefined;
  const [specifier] = expression.arguments;
  return specifier && ts.isStringLiteralLike(specifier) ? specifier.text : undefined;
}

function location(source: ts.SourceFile, node: ts.Node): string {
  return `${source.fileName}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
}

function staticString(source: ts.SourceFile, object: ts.ObjectLiteralExpression, name: string): string {
  const value = property(object, name);
  if (!value || !ts.isStringLiteralLike(value) || value.text.length === 0) {
    throw new TypeError(`${location(source, object)}: defineRoute needs a static string ${name}`);
  }
  return value.text;
}

function routeOf(source: ts.SourceFile, symbol: string, call: ts.CallExpression): DiscoveredRoute {
  const [argument] = call.arguments;

  if (!argument || !ts.isObjectLiteralExpression(argument)) {
    throw new TypeError(`${location(source, call)}: defineRoute needs an object literal`);
  }
  const id = staticString(source, argument, 'id');
  const path = staticString(source, argument, 'path');
  const component = lazyImport(property(argument, 'component'));
  if (component === undefined) {
    throw new TypeError(`${location(source, argument)}: defineRoute needs a lazy import component`);
  }
  const permission = property(argument, 'permission');
  const line = source.getLineAndCharacterOfPosition(call.getStart(source)).line + 1;
  return permission === undefined
    ? { symbol, id, path, component, line }
    : { symbol, id, path, component, permission: staticString(source, argument, 'permission'), line };
}

/**
 * Reads exported `defineRoute(...)` calls from route source text.
 * The reader is syntactic only: it never evaluates the module and never resolves imports.
 */
export function discoverRoutes(fileName: string, text: string): DiscoveredRoute[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const bindings = bindingsOf(source);
  const routes: DiscoveredRoute[] = [];
  if (bindings.routes.size === 0 && bindings.namespaces.size === 0) return routes;
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    if (!statement.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue;
      const call = declaration.initializer;
      if (!ts.isCallExpression(call) || !declaresRoute(call.expression, bindings)) continue;
      routes.push(routeOf(source, declaration.name.text, call));
    }
  }
  return routes;
}
