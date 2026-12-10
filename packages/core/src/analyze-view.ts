import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parse, type SFCDescriptor } from '@vue/compiler-sfc';
import ts from 'typescript';
import type { Analysis, Diagnostic, GraphEdge, GraphNode, Source } from './protocol.ts';

const ignored = new Set(['node_modules', '.git', '.ocf', 'dist', 'coverage']);
const sourceExtension = /\.(?:vue|[cm]?[jt]s|[jt]sx)$/u;

interface ViewFile {
  path: string;
  compilerPath: string;
  absolutePath: string;
  script: string;
  vue?: SFCDescriptor;
}

function isWithin(root: string, file: string) {
  const local = relative(root, file);
  return local !== '..' && !local.startsWith(`..${sep}`) && !isAbsolute(local);
}

function portablePath(root: string, file: string) {
  return relative(root, file).split(sep).join('/');
}

function report(code: string, message: string, location: Source): Diagnostic {
  return { code: `OCF-GRAPH-TS-${code}`, severity: 'warning', message, category: 'view-index', location,
    evidence: [message] };
}

function cleanScript(text: string, descriptor: SFCDescriptor) {
  // Preserve offsets so TypeScript evidence points into the original SFC.
  let offset = 0;
  let script = '';
  const blocks = [descriptor.script, descriptor.scriptSetup].filter((block) => block !== null);
  blocks.sort((left, right) => left.loc.start.offset - right.loc.start.offset);
  for (const block of blocks) {
    if (block.src) continue;
    script += text.slice(offset, block.loc.start.offset).replace(/[^\r\n]/g, ' ')
      + block.content;
    offset = block.loc.end.offset;
  }
  const padded = script + text.slice(offset).replace(/[^\r\n]/g, ' ');
  // Script setup and template-only SFCs expose the implicit Vue component export.
  return descriptor.script ? padded : `${padded}\nexport default {};`;
}

function collect(root: string, directory: string, diagnostics: Diagnostic[]): ViewFile[] {
  const files: ViewFile[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => compare(a.name, b.name))) {
    if (ignored.has(entry.name)) continue;
    const file = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...collect(root, file, diagnostics));
    if (!entry.isFile() || !sourceExtension.test(entry.name)) continue;

    const path = portablePath(root, file);
    const text = readFileSync(file, 'utf8');
    if (!entry.name.endsWith('.vue')) {
      files.push({ path, compilerPath: file, absolutePath: file, script: text });
      continue;
    }
    const parsed = parse(text, { filename: path, sourceMap: false });
    if (parsed.errors.length) {
      diagnostics.push(report('SFC', 'Vue SFC parser reported an error.', { path, line: 1, column: 1 }));
    }
    if ([parsed.descriptor.template, parsed.descriptor.script, parsed.descriptor.scriptSetup].some((block) => block?.src)) {
      diagnostics.push(report('SFC', 'External SFC blocks need broader verification.', { path, line: 1, column: 1 }));
    }
    files.push({
      path, compilerPath: join(file, '__ocf_vue.ts'), absolutePath: file, script: cleanScript(text, parsed.descriptor), vue: parsed.descriptor,
    });
  }
  return files;
}

function safeConfigPath(directory: string, path: string) {
  if (!isWithin(directory, path) || ignoredIntersection(directory, path)) return undefined;
  try {
    return lstatSync(path).isFile() && realpathSync(path) === path ? path : undefined;
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error
      && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return undefined;
    throw error;
  }
}

function ignoredIntersection(root: string, path: string) {
  return relative(root, path).split(sep).some((segment) => ignored.has(segment));
}

function configOptions(root: string, directory: string, diagnostics: Diagnostic[]): ts.CompilerOptions {
  const config = join(directory, 'tsconfig.json');
  const defaults = { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler };
  const exists = safeConfigPath(directory, config);
  if (!exists) return defaults;

  const readFile = (path: string) => {
    const safe = safeConfigPath(directory, resolve(path));
    return safe ? readFileSync(safe, 'utf8') : undefined;
  };
  const read = ts.readConfigFile(config, readFile);
  const parsed = !read.error && ts.parseJsonConfigFileContent(read.config, {
    useCaseSensitiveFileNames: true,
    readDirectory: () => [], // The workspace walker owns file discovery and ignores symlinks.
    readFile,
    fileExists: (path) => safeConfigPath(directory, resolve(path)) !== undefined,
  }, directory, undefined, config);
  const configuredErrors = parsed ? parsed.errors.filter(({ code }) => code !== 18003) : [];
  if (!parsed || configuredErrors.length) {
    diagnostics.push(report('CONFIG', 'TypeScript configuration could not be fully resolved inside the frontend.',
      { path: portablePath(root, config), line: 1, column: 1 }));
  }
  return { ...defaults, ...(parsed ? parsed.options : {}) };
}

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function position(path: string, source: ts.SourceFile, offset: number): Source {
  const { line, character } = source.getLineAndCharacterOfPosition(offset);
  return { path, line: line + 1, column: character + 1 };
}

function fileId(file: ViewFile) {
  return `file:${file.path}`;
}

function symbolId(file: ViewFile, name: string) {
  return `symbol:${file.path}#${name}`;
}

function packageName(specifier: string) {
  if (isBuiltin(specifier)) return specifier;
  return /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+(?=\/|$)/iu.exec(specifier)?.[0];
}

function compiler(files: ViewFile[], config: ts.CompilerOptions) {
  const inputs = new Map(files.map((file) => [file.compilerPath, file]));
  const options = {
    ...config, allowJs: true, noEmit: true, noLib: true, types: [],
    plugins: undefined,
  };
  // The compiler probes this declaration suffix for an arbitrary extension.
  // Redirect it to the in-memory SFC script, without adding shim files to disk.
  const vueModules = new Map(files.filter(({ vue }) => vue).map((file) => [
    file.absolutePath.replace(/\.vue$/u, '.d.vue.ts'), file,
  ]));
  const directories = new Set(files.map(({ absolutePath }) => dirname(absolutePath)));
  for (const directory of directories) {
    const parent = dirname(directory);
    if (parent !== directory) directories.add(parent);
  }
  const resolutionHost: ts.ModuleResolutionHost = {
    directoryExists: (path) => directories.has(path),
    fileExists: (path) => inputs.has(path) || vueModules.has(path),
    readFile: (path) => inputs.get(path)?.script,
  };
  function resolveImport(specifier: string, importer: string) {
    const from = inputs.get(importer)?.absolutePath ?? importer;
    const result = ts.resolveModuleName(specifier, from, options, resolutionHost).resolvedModule;
    if (!result) return undefined;
    const vue = vueModules.get(result.resolvedFileName);
    return vue ? { ...result, resolvedFileName: vue.compilerPath, extension: ts.Extension.Ts } : result;
  }
  const host: ts.CompilerHost = {
    ...resolutionHost,
    fileExists: resolutionHost.fileExists,
    readFile: resolutionHost.readFile,
    getSourceFile(path, version) {
      const file = inputs.get(path);
      if (!file) return undefined;
      const scriptKind = [file.vue?.scriptSetup?.lang, file.vue?.script?.lang].includes('tsx')
        ? ts.ScriptKind.TSX : undefined;
      return ts.createSourceFile(path, file.script, version, true, scriptKind);
    },
    getDefaultLibFileName: () => '',
    writeFile: () => { throw new Error('The view analyzer does not emit files.'); },
    getCurrentDirectory: () => '',
    getCanonicalFileName: (path) => path,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    resolveModuleNames: (names, importer) => names.map((name) => resolveImport(name, importer)),
  };
  return { inputs, resolveImport, program: ts.createProgram([...inputs.keys()], options, host) };
}

function namedDeclarations(source: ts.SourceFile, checker: ts.TypeChecker) {
  const names = new Map<string, { node: ts.Node; exported: boolean }>();
  for (const statement of source.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) names.set(declaration.name.text, { node: declaration.name, exported: false });
      }
    } else if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)
      || ts.isEnumDeclaration(statement) || ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement)) {
      if (statement.name) names.set(statement.name.text, { node: statement.name, exported: false });
    }
  }
  const module = checker.getSymbolAtLocation(source);
  for (const symbol of module ? checker.getExportsOfModule(module) : []) {
    const declaration = symbol.declarations?.find((entry) => entry.getSourceFile() === source);
    if (declaration) names.set(symbol.getName(), { node: declaration, exported: true });
    if (!declaration) {
      const reexport = source.statements.find((statement) => {
        if (!ts.isExportDeclaration(statement) || statement.exportClause || !statement.moduleSpecifier) return false;
        const module = checker.getSymbolAtLocation(statement.moduleSpecifier);
        return module && checker.getExportsOfModule(module).includes(symbol);
      });
      if (reexport) names.set(symbol.getName(), { node: reexport, exported: true });
    }
  }
  return names;
}

function edge(from: string, to: string, kind: GraphEdge['kind'], certainty: GraphEdge['certainty'],
  source: Source, reason: string): GraphEdge {
  return { from, to, kind, certainty, evidence: [{ source, reason }] };
}

function isConfiguredAlias(specifier: string, aliases: ts.CompilerOptions['paths']) {
  return Object.keys(aliases ?? {}).some((pattern) => {
    const wildcard = pattern.indexOf('*');
    return wildcard < 0 ? pattern === specifier
      : specifier.startsWith(pattern.slice(0, wildcard)) && specifier.endsWith(pattern.slice(wildcard + 1));
  });
}

type ModuleStatement = ts.ImportDeclaration | ts.ExportDeclaration;

function namedImports(node: ModuleStatement, target: ViewFile, nodes: Map<string, GraphNode>) {
  if (ts.isExportDeclaration(node)) {
    const clause = node.exportClause;
    if (clause && ts.isNamedExports(clause)) {
      return clause.elements.map((entry) => (entry.propertyName ?? entry.name).text);
    }
    if (clause) return [];
    return [...nodes.values()].filter((entry) => entry.source?.path === target.path
      && entry.metadata?.exported === true && entry.label !== 'default').map(({ label }) => label);
  }

  const clause = node.importClause;
  const bindings = clause?.namedBindings;
  const names = clause?.name ? ['default'] : [];
  if (bindings && ts.isNamedImports(bindings)) {
    names.push(...bindings.elements.map((entry) => (entry.propertyName ?? entry.name).text));
  }
  return names;
}

function namespaceImport(node: ModuleStatement) {
  if (ts.isExportDeclaration(node)) return node.exportClause && ts.isNamespaceExport(node.exportClause);
  const bindings = node.importClause?.namedBindings;
  return bindings && ts.isNamespaceImport(bindings);
}

function resolvedSymbol(checker: ts.TypeChecker, node: ts.Node) {
  const reference = checker.getSymbolAtLocation(node);
  return reference && (reference.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(reference) : reference);
}

function isStaticCallable(implementation: ts.Declaration | undefined) {
  if (!implementation) return false;
  if (ts.isFunctionDeclaration(implementation)) return true;
  if (!ts.isVariableDeclaration(implementation) || !implementation.initializer) return false;
  return ts.isArrowFunction(implementation.initializer) || ts.isFunctionExpression(implementation.initializer);
}

function templateNames(node: NonNullable<NonNullable<SFCDescriptor['template']>['ast']>) {
  const names: Array<{ tag: string; offset: number }> = [];
  function visit(entry: typeof node.children[number] | typeof node) {
    // Vue AST element type is 1; its component tag type is 1.
    if (entry.type === 1 && (entry.tagType === 1 || entry.tag === 'component')) {
      names.push({ tag: entry.tag, offset: entry.loc.start.offset });
    }
    if (entry.type === 0 || entry.type === 1) {
      for (const child of entry.children) visit(child);
    }
  }
  visit(node);
  return names;
}

function normalizeTag(name: string) {
  return name.replace(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`).replace(/^-/, '');
}

interface IndexContext {
  checker: ts.TypeChecker;
  nodes: Map<string, GraphNode>;
  edges: GraphEdge[];
  inputs: Map<string, ViewFile>;
  resolveImport: ReturnType<typeof compiler>['resolveImport'];
  aliases: ts.CompilerOptions['paths'];
  unknown(from: string, kind: GraphEdge['kind'], source: Source, reason: string): void;
}

function addDeclarations(file: ViewFile, sourceFile: ts.SourceFile, context: IndexContext) {
  const { nodes, edges, checker } = context;
  const id = fileId(file);
  nodes.set(id, { id, kind: file.vue ? 'component' : 'file', stack: 'view', label: basename(file.path),
    source: { path: file.path, line: 1, column: 1 } });
  for (const [name, declaration] of namedDeclarations(sourceFile, checker)) {
    const symbol = symbolId(file, name);
    const source = name === 'default' && file.vue && !file.vue.script
      ? { path: file.path, line: 1, column: 1, symbol: name }
      : { ...position(file.path, sourceFile, declaration.node.getStart(sourceFile)), symbol: name };
    nodes.set(symbol, { id: symbol, kind: 'symbol', stack: 'view', label: name, source,
      metadata: { exported: declaration.exported } });
    edges.push(edge(id, symbol, 'owns', 'resolved', source, 'TypeScript declaration or module export'));
  }
}

function addReferences(file: ViewFile, sourceFile: ts.SourceFile, context: IndexContext) {
  const { nodes, edges, checker, inputs, resolveImport, aliases, unknown } = context;
  const id = fileId(file);
  const importedComponents = new Map<string, string>();

  function linkImport(specifier: ts.StringLiteralLike) {
    const value = specifier.text;
    const source = position(file.path, sourceFile, specifier.getStart(sourceFile));
    const resolved = resolveImport(value, sourceFile.fileName);
    const target = resolved && inputs.get(resolved.resolvedFileName);
    if (target) {
      edges.push(edge(id, fileId(target), 'imports', 'resolved', source, 'TypeScript module resolution'));
      return target;
    }

    const dependency = !isConfiguredAlias(value, aliases) && packageName(value);
    if (!dependency || dependency === '.' || dependency === '..' || value.startsWith('@/')) {
      unknown(id, 'imports', source, 'Module reference could not be resolved inside the frontend.');
      return undefined;
    }
    const external = `package:${dependency}`;
    nodes.set(external, { id: external, kind: 'package', stack: 'view', label: dependency });
    edges.push(edge(id, external, 'imports', 'declared', source, 'Bare package specifier'));
    return undefined;
  }

  function linkModule(node: ModuleStatement, specifier: ts.StringLiteralLike, source: Source) {
    const target = linkImport(specifier);
    if (!target) return;
    if (namespaceImport(node)) unknown(id, 'imports', source, 'Namespace import does not select known public symbols.');
    for (const name of namedImports(node, target, nodes)) {
      if (nodes.has(symbolId(target, name))) {
        edges.push(edge(id, symbolId(target, name), 'imports', 'resolved', source, 'Named module specifier'));
      } else {
        unknown(id, 'imports', source, 'Named module specifier has no indexed export.');
      }
    }
    // Script setup exposes the imported bindings to the Vue template directly.
    if (ts.isImportDeclaration(node) && node.importClause && !node.importClause.isTypeOnly) {
      bindComponents(node.importClause);
    }
  }

  function bindComponents(clause: ts.ImportClause) {
    const bindings = [clause.name];
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      bindings.push(...clause.namedBindings.elements.filter((entry) => !entry.isTypeOnly).map(({ name }) => name));
    }
    for (const binding of bindings) {
      if (!binding) continue;
      const definition = resolvedSymbol(checker, binding)?.valueDeclaration;
      const target = definition && inputs.get(definition.getSourceFile().fileName);
      if (target?.vue) importedComponents.set(normalizeTag(binding.text), fileId(target));
    }
  }

  function linkCall(node: ts.CallExpression, source: Source) {
    if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const argument = node.arguments[0];
      if (argument && ts.isStringLiteralLike(argument)) {
        if (linkImport(argument)) unknown(id, 'imports', source, 'Dynamic import does not select known public symbols.');
      } else {
        unknown(id, 'imports', source, 'Dynamic import is not a string literal.');
      }
      return;
    }
    const name = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
    const target = resolvedSymbol(checker, name);
    const implementation = target?.valueDeclaration;
    const targetFile = implementation && inputs.get(implementation.getSourceFile().fileName);
    const targetId = targetFile && target && symbolId(targetFile, target.getName());
    if (targetId && nodes.has(targetId) && isStaticCallable(implementation)) {
      edges.push(edge(id, targetId, 'calls', 'resolved', source, 'TypeScript callable declaration'));
    } else {
      unknown(id, 'calls', source, 'Call target is outside the indexed callable declarations.');
    }
  }

  function visit(node: ts.Node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      linkModule(node, node.moduleSpecifier, position(file.path, sourceFile, node.getStart(sourceFile)));
    } else if (ts.isCallExpression(node)) {
      linkCall(node, position(file.path, sourceFile, node.getStart(sourceFile)));
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);

  const template = file.vue?.template?.ast;
  if (!template) return;
  for (const { tag, offset } of templateNames(template)) {
    const target = importedComponents.get(normalizeTag(tag));
    const source = position(file.path, sourceFile, offset);
    if (target) edges.push(edge(id, target, 'renders', 'resolved', source, 'SFC template uses a local import'));
    else unknown(id, 'renders', source, 'Template component has no local static Vue import.');
  }
}

/** Indexes Vue and TypeScript sources using a read-only compiler view of the frontend tree. */
export function analyzeView(root: string, frontend: string): Analysis {
  const project = realpathSync(root);
  const directory = realpathSync(resolve(project, frontend));
  if (!isWithin(project, directory) || directory !== resolve(project, frontend)) {
    throw new Error('The frontend must be a real directory inside the workspace.');
  }
  const diagnostics: Diagnostic[] = [];
  const edges: GraphEdge[] = [];
  const nodes = new Map<string, GraphNode>();
  const files = collect(project, directory, diagnostics);
  const config = configOptions(project, directory, diagnostics);
  const { program, inputs, resolveImport } = compiler(files, config);
  const unknownId = 'external:view:unknown';
  const context: IndexContext = {
    checker: program.getTypeChecker(), nodes, edges, inputs, resolveImport, aliases: config.paths,
    unknown(from, kind, source, reason) {
      nodes.set(unknownId, { id: unknownId, kind: 'external', stack: 'view', label: 'Unresolved view reference' });
      edges.push(edge(from, unknownId, kind, 'unknown', source, reason));
      diagnostics.push(report('UNKNOWN', reason, source));
    },
  };

  for (const sourceFile of program.getSourceFiles()) {
    const file = inputs.get(sourceFile.fileName);
    if (file) addDeclarations(file, sourceFile, context);
  }
  for (const sourceFile of program.getSourceFiles()) {
    const file = inputs.get(sourceFile.fileName);
    if (file) addReferences(file, sourceFile, context);
  }

  const compareKey = <T>(key: (value: T) => string) => (a: T, b: T) => compare(key(a), key(b));
  return { nodes: [...nodes.values()].sort(compareKey(({ id }: GraphNode) => id)),
    edges: edges.sort(compareKey(({ from, to, kind }: GraphEdge) => `${from}\0${to}\0${kind}`)), diagnostics };
}
