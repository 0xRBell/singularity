import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parser as tsParser } from 'typescript-eslint';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const IGNORED_DIRS = new Set(['node_modules', 'dist', 'out', 'build', '.cache', 'coverage']);
const CODE_EXTENSIONS = new Set(['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '.svelte']);
const MODULE_EXTENSIONS = new Set(['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs']);

interface AstNode {
  type: string;
  loc?: { start: { line: number; column: number } };
  [key: string]: unknown;
}

export interface SourceFile {
  relPath: string;
  absPath: string;
  content: string;
}

export interface ModuleSpecifierHit {
  specifier: string;
  kind: 'runtime' | 'type';
  line: number;
}

export interface BoundaryViolation {
  file: string;
  line: number;
  detail: string;
}

export interface WorkspacePackageManifest {
  name: string;
  relPath: string;
  deps: string[];
}

function toPosix(filePath: string): string {
  return filePath.split(path.sep).join('/');
}

function collectFiles(rootDir: string, predicate: (relPosix: string) => boolean): SourceFile[] {
  const results: SourceFile[] = [];

  function walk(dir: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const absPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(absPath);
      } else if (entry.isFile()) {
        const relPosix = toPosix(path.relative(rootDir, absPath));
        if (predicate(relPosix)) {
          results.push({
            relPath: relPosix,
            absPath,
            content: fs.readFileSync(absPath, 'utf8'),
          });
        }
      }
    }
  }

  walk(rootDir);
  return results;
}

function walkAst(node: unknown, visit: (node: AstNode) => void): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, visit);
    return;
  }
  const astNode = node as AstNode;
  if (typeof astNode.type === 'string') {
    visit(astNode);
  }
  for (const [key, value] of Object.entries(astNode)) {
    if (key === 'parent' || key === 'loc' || key === 'range' || key === 'tokens') continue;
    if (value && typeof value === 'object') {
      walkAst(value, visit);
    }
  }
}

function extractSvelteScriptBlocks(content: string): Array<{ code: string; lineOffset: number }> {
  const blocks: Array<{ code: string; lineOffset: number }> = [];
  const scriptRe = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = scriptRe.exec(content)) !== null) {
    const before = content.slice(0, match.index);
    const openTagEnd = match[0].indexOf('>') + 1;
    const tagPrefix = match[0].slice(0, openTagEnd);
    const lineOffset = (before + tagPrefix).split('\n').length - 1;
    blocks.push({ code: match[1] ?? '', lineOffset });
  }
  return blocks;
}

const parsedAstCache = new Map<string, AstNode>();

function parseTsAst(code: string): AstNode {
  const cached = parsedAstCache.get(code);
  if (cached) return cached;
  const parsed = tsParser.parseForESLint(code, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    loc: true,
    comment: false,
    tokens: false,
  });
  const ast = parsed.ast as unknown as AstNode;
  parsedAstCache.set(code, ast);
  return ast;
}

export function extractModuleSpecifiers(
  content: string,
  options?: { filePath?: string; includeTypeOnly?: boolean },
): ModuleSpecifierHit[] {
  const includeTypeOnly = options?.includeTypeOnly ?? false;
  const isSvelte = options?.filePath?.endsWith('.svelte') ?? false;
  const chunks = isSvelte ? extractSvelteScriptBlocks(content) : [{ code: content, lineOffset: 0 }];

  const hits: ModuleSpecifierHit[] = [];

  for (const chunk of chunks) {
    if (!chunk.code.trim()) continue;
    const ast = parseTsAst(chunk.code);
    const hasDynamicImportOrRequire = /\b(?:require|import)\s*\(/.test(chunk.code);

    const inspectNode = (node: AstNode): void => {
      const line = (node.loc?.start.line ?? 1) + chunk.lineOffset;

      if (node.type === 'ImportDeclaration') {
        const source = node.source as AstNode | undefined;
        if (source?.type !== 'Literal' || typeof source.value !== 'string') return;
        const specifiers = Array.isArray(node.specifiers) ? (node.specifiers as AstNode[]) : [];
        const isTypeOnly =
          node.importKind === 'type' ||
          (specifiers.length > 0 &&
            specifiers.every(
              (spec) => spec.type === 'ImportSpecifier' && spec.importKind === 'type',
            ));
        if (isTypeOnly && !includeTypeOnly) return;
        hits.push({
          specifier: source.value,
          kind: isTypeOnly ? 'type' : 'runtime',
          line,
        });
        return;
      }

      if (node.type === 'ExportNamedDeclaration') {
        const source = node.source as AstNode | undefined;
        if (!source || source.type !== 'Literal' || typeof source.value !== 'string') return;
        const specifiers = Array.isArray(node.specifiers) ? (node.specifiers as AstNode[]) : [];
        const isTypeOnly =
          node.exportKind === 'type' ||
          (specifiers.length > 0 && specifiers.every((spec) => spec.exportKind === 'type'));
        if (isTypeOnly && !includeTypeOnly) return;
        hits.push({
          specifier: source.value,
          kind: isTypeOnly ? 'type' : 'runtime',
          line,
        });
        return;
      }

      if (node.type === 'ExportAllDeclaration') {
        const source = node.source as AstNode | undefined;
        if (!source || source.type !== 'Literal' || typeof source.value !== 'string') return;
        const isTypeOnly = node.exportKind === 'type';
        if (isTypeOnly && !includeTypeOnly) return;
        hits.push({
          specifier: source.value,
          kind: isTypeOnly ? 'type' : 'runtime',
          line,
        });
        return;
      }

      if (node.type === 'ImportExpression') {
        const source = node.source as AstNode | undefined;
        if (source?.type === 'Literal' && typeof source.value === 'string') {
          hits.push({ specifier: source.value, kind: 'runtime', line });
        }
        return;
      }

      if (node.type === 'TSImportType') {
        if (!includeTypeOnly) return;
        const source = node.source as AstNode | undefined;
        if (source?.type === 'Literal' && typeof source.value === 'string') {
          hits.push({ specifier: source.value, kind: 'type', line });
          return;
        }
        const argument = node.argument as AstNode | undefined;
        if (argument?.type === 'Literal' && typeof argument.value === 'string') {
          hits.push({ specifier: argument.value, kind: 'type', line });
        } else if (argument?.type === 'TSLiteralType') {
          const literal = argument.literal as AstNode | undefined;
          if (literal?.type === 'Literal' && typeof literal.value === 'string') {
            hits.push({ specifier: literal.value, kind: 'type', line });
          }
        }
        return;
      }

      if (node.type === 'TSImportEqualsDeclaration') {
        const isTypeOnly = node.importKind === 'type';
        if (isTypeOnly && !includeTypeOnly) return;
        const modRef = node.moduleReference as AstNode | undefined;
        const expr = modRef?.expression as AstNode | undefined;
        if (
          modRef?.type === 'TSExternalModuleReference' &&
          expr?.type === 'Literal' &&
          typeof expr.value === 'string'
        ) {
          hits.push({
            specifier: expr.value,
            kind: isTypeOnly ? 'type' : 'runtime',
            line,
          });
        }
        return;
      }

      if (node.type === 'CallExpression') {
        const callee = node.callee as AstNode | undefined;
        const args = Array.isArray(node.arguments) ? (node.arguments as AstNode[]) : [];
        const firstArg = args[0];
        if (!firstArg || firstArg.type !== 'Literal' || typeof firstArg.value !== 'string') return;

        const isRequireCall =
          (callee?.type === 'Identifier' && callee.name === 'require') ||
          (callee?.type === 'MemberExpression' &&
            !callee.computed &&
            (callee.property as AstNode | undefined)?.name === 'require');

        if (isRequireCall) {
          hits.push({ specifier: firstArg.value, kind: 'runtime', line });
        }
      }
    };

    if (hasDynamicImportOrRequire) {
      walkAst(ast, inspectNode);
    } else if (Array.isArray(ast.body)) {
      for (const stmt of ast.body as AstNode[]) {
        inspectNode(stmt);
      }
    }
  }

  return hits;
}

function matchesPackage(specifier: string, forbiddenPackage: string): boolean {
  if (forbiddenPackage.endsWith('/')) {
    return specifier.startsWith(forbiddenPackage);
  }
  return specifier === forbiddenPackage || specifier.startsWith(`${forbiddenPackage}/`);
}

export function findForbiddenImportViolations(
  files: Array<{ relPath: string; content: string }>,
  options: {
    forbiddenPackage: string;
    includePath: (relPath: string) => boolean;
    excludePath?: (relPath: string) => boolean;
  },
): BoundaryViolation[] {
  const violations: BoundaryViolation[] = [];

  for (const file of files) {
    if (!options.includePath(file.relPath)) continue;
    if (options.excludePath?.(file.relPath)) continue;
    if (!file.content.includes(options.forbiddenPackage)) continue;

    const hits = extractModuleSpecifiers(file.content, {
      filePath: file.relPath,
      includeTypeOnly: true,
    });
    for (const hit of hits) {
      if (matchesPackage(hit.specifier, options.forbiddenPackage)) {
        violations.push({
          file: file.relPath,
          line: hit.line,
          detail: `Forbidden import "${hit.specifier}"`,
        });
      }
    }
  }

  return violations;
}

const DESKTOP_BRIDGE_ACCESS_RE =
  /\b(?:window|globalThis)\s*(?:(?:\?\.|\.)\s*singularity\b|(?:\?\.)?\s*\[\s*['"]singularity['"]\s*\])/;
const DESKTOP_BRIDGE_IN_RE = /['"]singularity['"]\s+in\s+(?:window|globalThis)\b/;
const DESKTOP_BRIDGE_TEMPLATE_DESTRUCTURE_RE =
  /\{[^}]*\bsingularity\b[^}]*\}\s*=\s*(?:window|globalThis)\b/;

function unwrapTsExpr(node: AstNode | undefined): AstNode | undefined {
  let cur = node;
  while (
    cur &&
    (cur.type === 'TSAsExpression' ||
      cur.type === 'TSNonNullExpression' ||
      cur.type === 'TSTypeAssertion' ||
      cur.type === 'ChainExpression')
  ) {
    cur = (cur.expression ?? cur.argument) as AstNode | undefined;
  }
  return cur;
}

function isGlobalWindowRef(node: AstNode | undefined): boolean {
  const expr = unwrapTsExpr(node);
  return expr?.type === 'Identifier' && (expr.name === 'window' || expr.name === 'globalThis');
}

function isSingularityStringLiteral(node: AstNode | undefined): boolean {
  if (!node) return false;
  if (node.type === 'Literal' && node.value === 'singularity') return true;
  if (node.type === 'TemplateLiteral') {
    const expressions = Array.isArray(node.expressions) ? node.expressions : [];
    const quasis = Array.isArray(node.quasis) ? (node.quasis as AstNode[]) : [];
    if (expressions.length === 0 && quasis.length === 1) {
      const val = quasis[0]?.value as { cooked?: string; raw?: string } | undefined;
      return val?.cooked === 'singularity' || val?.raw === 'singularity';
    }
  }
  return false;
}

function objectPatternExtractsSingularity(pattern: AstNode | undefined): boolean {
  if (!pattern || pattern.type !== 'ObjectPattern') return false;
  const properties = Array.isArray(pattern.properties) ? (pattern.properties as AstNode[]) : [];
  for (const prop of properties) {
    if (prop.type !== 'Property') continue;
    const key = prop.key as AstNode | undefined;
    if (!prop.computed && key?.type === 'Identifier' && key.name === 'singularity') {
      return true;
    }
    if (isSingularityStringLiteral(key)) {
      return true;
    }
  }
  return false;
}

function isWindowSingularityAccess(node: AstNode): boolean {
  if (node.type === 'MemberExpression') {
    const obj = node.object as AstNode | undefined;
    const prop = node.property as AstNode | undefined;
    if (!prop || !isGlobalWindowRef(obj)) return false;

    if (!node.computed && prop.type === 'Identifier' && prop.name === 'singularity') {
      return true;
    }
    if (node.computed && isSingularityStringLiteral(prop)) {
      return true;
    }
    return false;
  }

  if (node.type === 'VariableDeclarator') {
    const id = node.id as AstNode | undefined;
    const init = node.init as AstNode | undefined;
    return objectPatternExtractsSingularity(id) && isGlobalWindowRef(init);
  }

  if (node.type === 'AssignmentExpression') {
    const left = node.left as AstNode | undefined;
    const right = node.right as AstNode | undefined;
    return objectPatternExtractsSingularity(left) && isGlobalWindowRef(right);
  }

  if (node.type === 'BinaryExpression' && node.operator === 'in') {
    const left = node.left as AstNode | undefined;
    const right = node.right as AstNode | undefined;
    return isSingularityStringLiteral(left) && isGlobalWindowRef(right);
  }

  return false;
}

export function findDesktopBridgeViolations(
  files: Array<{ relPath: string; content: string }>,
): BoundaryViolation[] {
  const allowed = new Set([
    'apps/web/src/lib/desktop-bridge.ts',
    'apps/web/src/lib/desktop-bridge.test.ts',
    'apps/web/src/vite-env.d.ts',
  ]);
  const violations: BoundaryViolation[] = [];

  for (const file of files) {
    if (!file.relPath.startsWith('apps/web/src/')) continue;
    if (allowed.has(file.relPath)) continue;
    const hasCandidate =
      DESKTOP_BRIDGE_ACCESS_RE.test(file.content) ||
      DESKTOP_BRIDGE_IN_RE.test(file.content) ||
      (/\bsingularity\b/.test(file.content) && /\b(?:window|globalThis)\b/.test(file.content));
    if (!hasCandidate) {
      continue;
    }

    if (file.relPath.endsWith('.svelte')) {
      const scriptBlocks = extractSvelteScriptBlocks(file.content);
      for (const block of scriptBlocks) {
        if (!block.code.trim()) continue;
        const ast = parseTsAst(block.code);
        walkAst(ast, (node) => {
          if (isWindowSingularityAccess(node)) {
            violations.push({
              file: file.relPath,
              line: (node.loc?.start.line ?? 1) + block.lineOffset,
              detail: 'Direct window.singularity access outside desktop-bridge.ts',
            });
          }
        });
      }

      // Also catch direct template references outside script/style/comments
      const templateOnly = file.content
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, (m) => m.replace(/[^\n]/g, ' '))
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, (m) => m.replace(/[^\n]/g, ' '))
        .replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
      const lines = templateOnly.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const lineText = lines[i] ?? '';
        if (
          DESKTOP_BRIDGE_ACCESS_RE.test(lineText) ||
          DESKTOP_BRIDGE_IN_RE.test(lineText) ||
          DESKTOP_BRIDGE_TEMPLATE_DESTRUCTURE_RE.test(lineText)
        ) {
          violations.push({
            file: file.relPath,
            line: i + 1,
            detail: 'Direct window.singularity access in Svelte template outside desktop-bridge.ts',
          });
        }
      }
      continue;
    }

    const ast = parseTsAst(file.content);
    walkAst(ast, (node) => {
      if (isWindowSingularityAccess(node)) {
        violations.push({
          file: file.relPath,
          line: node.loc?.start.line ?? 1,
          detail: 'Direct window.singularity access outside desktop-bridge.ts',
        });
      }
    });
  }

  return violations;
}

export function findContractsPackageJsonViolations(pkgJsonContent: string): string[] {
  const pkg = JSON.parse(pkgJsonContent) as Record<string, Record<string, string> | undefined>;
  const depSections = [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ] as const;
  const bad: string[] = [];

  for (const section of depSections) {
    const deps = pkg[section];
    if (!deps) continue;
    for (const depName of Object.keys(deps)) {
      if (depName.startsWith('@singularity/')) {
        bad.push(`${section}.${depName}`);
      }
    }
  }

  return bad;
}

export function findGraphCycles(adjacency: Map<string, string[]>): string[][] {
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const seenCycles = new Set<string>();

  const nodes = Array.from(adjacency.keys()).sort();

  function dfs(node: string): void {
    state.set(node, 1);
    stack.push(node);

    const neighbors = adjacency.get(node) ?? [];
    for (const next of neighbors) {
      if (!adjacency.has(next)) continue;
      const nextState = state.get(next) ?? 0;
      if (nextState === 1) {
        const startIdx = stack.indexOf(next);
        const cycle = [...stack.slice(startIdx), next];
        const canonical = cycle.join(' -> ');
        if (!seenCycles.has(canonical)) {
          seenCycles.add(canonical);
          cycles.push(cycle);
        }
      } else if (nextState === 0) {
        dfs(next);
      }
    }

    stack.pop();
    state.set(node, 2);
  }

  for (const node of nodes) {
    if ((state.get(node) ?? 0) === 0) {
      dfs(node);
    }
  }

  return cycles;
}

export function findPackageDependencyCycles(manifests: WorkspacePackageManifest[]): string[][] {
  const workspaceNames = new Set(manifests.map((m) => m.name));
  const adjacency = new Map<string, string[]>();
  for (const manifest of manifests) {
    adjacency.set(manifest.name, manifest.deps.filter((dep) => workspaceNames.has(dep)).sort());
  }
  return findGraphCycles(adjacency);
}

function resolveModuleImport(
  fromRelPath: string,
  specifier: string,
  knownFiles: Set<string>,
): string | null {
  let rawTarget: string;
  if (
    specifier === '.' ||
    specifier === '..' ||
    specifier.startsWith('./') ||
    specifier.startsWith('../')
  ) {
    const fromDir = path.posix.dirname(fromRelPath);
    rawTarget = path.posix.normalize(path.posix.join(fromDir, specifier)).replace(/\/+$/, '');
  } else if (
    fromRelPath.startsWith('apps/web/src/') &&
    (specifier === '$lib' || specifier.startsWith('$lib/'))
  ) {
    const subPath = specifier === '$lib' ? '' : specifier.slice('$lib/'.length);
    rawTarget = path.posix
      .normalize(path.posix.join('apps/web/src/lib', subPath))
      .replace(/\/+$/, '');
  } else {
    return null;
  }

  const candidates: string[] = [rawTarget];
  const ext = path.posix.extname(rawTarget);

  if (ext === '.js') {
    const stem = rawTarget.slice(0, -3);
    candidates.push(`${stem}.ts`, `${stem}.svelte.ts`, `${stem}.tsx`, `${stem}.mts`);
  } else if (ext === '.mjs') {
    const stem = rawTarget.slice(0, -4);
    candidates.push(`${stem}.mts`, `${stem}.ts`);
  } else if (ext === '.cjs') {
    const stem = rawTarget.slice(0, -4);
    candidates.push(`${stem}.cts`, `${stem}.ts`);
  } else if (ext === '.svelte') {
    candidates.push(`${rawTarget}.ts`, `${rawTarget}.js`);
  } else if (!ext) {
    candidates.push(
      `${rawTarget}.ts`,
      `${rawTarget}.svelte.ts`,
      `${rawTarget}.svelte`,
      `${rawTarget}.js`,
      `${rawTarget}.mjs`,
      `${rawTarget}/index.ts`,
      `${rawTarget}/index.svelte.ts`,
      `${rawTarget}/index.js`,
      `${rawTarget}/index.mts`,
      `${rawTarget}/index.mjs`,
    );
  }

  for (const candidate of candidates) {
    if (knownFiles.has(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function findRuntimeModuleImportCycles(
  files: Array<{ relPath: string; content: string }>,
): string[][] {
  const knownFiles = new Set(files.map((f) => f.relPath));
  const adjacency = new Map<string, string[]>();

  for (const file of files) {
    if (!/['"](?:\.\.?(?:\/|['"])|\$lib(?:\/|['"]))/.test(file.content)) {
      adjacency.set(file.relPath, []);
      continue;
    }
    const runtimeHits = extractModuleSpecifiers(file.content, {
      filePath: file.relPath,
      includeTypeOnly: false,
    });
    const targets = new Set<string>();
    for (const hit of runtimeHits) {
      const resolved = resolveModuleImport(file.relPath, hit.specifier, knownFiles);
      if (resolved && resolved !== file.relPath) {
        targets.add(resolved);
      }
    }
    adjacency.set(file.relPath, Array.from(targets).sort());
  }

  return findGraphCycles(adjacency);
}

function loadRepoSourceFiles(): SourceFile[] {
  const roots = ['apps', 'packages'];
  const all: SourceFile[] = [];
  for (const dir of roots) {
    const absDir = path.join(REPO_ROOT, dir);
    if (!fs.existsSync(absDir)) continue;
    const files = collectFiles(REPO_ROOT, (relPosix) => {
      if (!relPosix.startsWith(`${dir}/`)) return false;
      return CODE_EXTENSIONS.has(path.posix.extname(relPosix));
    });
    all.push(...files);
  }
  return all;
}

function loadWorkspaceManifests(): WorkspacePackageManifest[] {
  const manifests: WorkspacePackageManifest[] = [];
  for (const group of ['apps', 'packages']) {
    const groupDir = path.join(REPO_ROOT, group);
    if (!fs.existsSync(groupDir)) continue;
    for (const entry of fs.readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgPath = path.join(groupDir, entry.name, 'package.json');
      if (!fs.existsSync(pkgPath)) continue;
      const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        name?: string;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
      };
      if (!parsed.name) continue;
      const deps = new Set<string>([
        ...Object.keys(parsed.dependencies ?? {}),
        ...Object.keys(parsed.devDependencies ?? {}),
        ...Object.keys(parsed.peerDependencies ?? {}),
        ...Object.keys(parsed.optionalDependencies ?? {}),
      ]);
      manifests.push({
        name: parsed.name,
        relPath: `${group}/${entry.name}/package.json`,
        deps: Array.from(deps),
      });
    }
  }
  return manifests;
}

export const PACKAGE_LAYERING_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  '@singularity/contracts': [],
  '@singularity/storage': ['@singularity/contracts'],
  '@singularity/acp': ['@singularity/contracts'],
  '@singularity/plugins': ['@singularity/contracts'],
  '@singularity/browser': ['@singularity/contracts'],
  '@singularity/web': ['@singularity/contracts'],
  '@singularity/cli': ['@singularity/contracts'],
  '@singularity/daemon': [
    '@singularity/acp',
    '@singularity/browser',
    '@singularity/contracts',
    '@singularity/plugins',
    '@singularity/storage',
  ],
  '@singularity/desktop': [],
};

const SQLITE_PACKAGE_NAMES = new Set([
  'better-sqlite3',
  'drizzle-orm',
  'sqlite3',
  '@libsql/client',
]);

export function workspacePackageNameFromRelPath(relPath: string): string | null {
  const match = relPath.match(/^(apps|packages)\/([^/]+)\//);
  if (!match) return null;
  return `@singularity/${match[2]}`;
}

export function findPackageLayeringViolations(
  manifests: WorkspacePackageManifest[],
  files: Array<{ relPath: string; content: string }>,
): BoundaryViolation[] {
  const violations: BoundaryViolation[] = [];

  for (const manifest of manifests) {
    const allowed = new Set(PACKAGE_LAYERING_ALLOWLIST[manifest.name] ?? []);
    if (!(manifest.name in PACKAGE_LAYERING_ALLOWLIST)) {
      for (const dep of manifest.deps) {
        if (dep.startsWith('@singularity/')) {
          violations.push({
            file: manifest.relPath,
            line: 1,
            detail: `Unknown workspace package "${manifest.name}" cannot depend on "${dep}" until it is added to the layering allowlist`,
          });
        }
      }
      continue;
    }
    for (const dep of manifest.deps) {
      if (dep.startsWith('@singularity/') && !allowed.has(dep)) {
        violations.push({
          file: manifest.relPath,
          line: 1,
          detail: `"${manifest.name}" cannot depend on "${dep}"`,
        });
      }
    }
  }

  for (const file of files) {
    const owner = workspacePackageNameFromRelPath(file.relPath);
    if (!owner) continue;
    if (!file.content.includes('@singularity/')) continue;
    const allowed = new Set(PACKAGE_LAYERING_ALLOWLIST[owner] ?? []);
    const hits = extractModuleSpecifiers(file.content, {
      filePath: file.relPath,
      includeTypeOnly: true,
    });
    for (const hit of hits) {
      if (!hit.specifier.startsWith('@singularity/')) continue;
      const depName = hit.specifier.split('/').slice(0, 2).join('/');
      if (depName === owner) continue;
      if (!(owner in PACKAGE_LAYERING_ALLOWLIST) || !allowed.has(depName)) {
        violations.push({
          file: file.relPath,
          line: hit.line,
          detail: `"${owner}" cannot import "${hit.specifier}"`,
        });
      }
    }
  }

  return violations;
}

export function findSqliteManifestViolations(manifests: WorkspacePackageManifest[]): string[] {
  const bad: string[] = [];
  for (const manifest of manifests) {
    if (manifest.relPath.startsWith('packages/storage/')) continue;
    for (const dep of manifest.deps) {
      if (SQLITE_PACKAGE_NAMES.has(dep) || dep.startsWith('drizzle-orm')) {
        bad.push(`${manifest.relPath}: ${dep}`);
      }
    }
  }
  return bad.sort();
}

export function listAdrFileNames(adrDir = path.join(REPO_ROOT, 'docs/adr')): string[] {
  if (!fs.existsSync(adrDir)) return [];
  return fs
    .readdirSync(adrDir)
    .filter((name) => name.endsWith('.md'))
    .sort();
}

export function findDuplicateAdrNumbers(
  fileNames: string[],
): Array<{ number: string; files: string[] }> {
  const byNumber = new Map<string, string[]>();
  for (const fileName of fileNames) {
    const match = fileName.match(/^(\d{4})-/);
    if (!match?.[1]) continue;
    const list = byNumber.get(match[1]) ?? [];
    list.push(fileName);
    byNumber.set(match[1], list);
  }
  return Array.from(byNumber.entries())
    .filter(([, files]) => files.length > 1)
    .map(([number, files]) => ({ number, files: files.sort() }))
    .sort((a, b) => a.number.localeCompare(b.number));
}

function isNonTestRuntimeModule(relPath: string): boolean {
  if (!/^(?:apps|packages)\/[^/]+\/src\//.test(relPath)) return false;
  if (relPath.includes('/__tests__/')) return false;
  if (/\.(?:test|spec)\.[^.]+$/.test(relPath)) return false;
  if (relPath.endsWith('.d.ts')) return false;
  return MODULE_EXTENSIONS.has(path.posix.extname(relPath));
}

describe('Package & architectural boundaries', () => {
  const repoFiles = loadRepoSourceFiles();

  describe('ADR-0003: SQLite isolation (better-sqlite3 restricted to packages/storage)', () => {
    it('passes on the real repository', () => {
      const violations = findForbiddenImportViolations(repoFiles, {
        forbiddenPackage: 'better-sqlite3',
        includePath: () => true,
        excludePath: (relPath) => relPath.startsWith('packages/storage/'),
      });
      expect(violations).toEqual([]);
    });

    it('rejects synthetic better-sqlite3 imports and requires outside packages/storage', () => {
      const synthetic = [
        {
          relPath: 'apps/daemon/src/bad-db.ts',
          content: `import Database from 'better-sqlite3';\nexport const db = new Database(':memory:');\n`,
        },
        {
          relPath: 'packages/acp/src/bad-require.ts',
          content: `const sqlite = require('better-sqlite3');\nexport default sqlite;\n`,
        },
        {
          relPath: 'packages/storage/src/allowed.ts',
          content: `import Database from 'better-sqlite3';\nexport const db = new Database(':memory:');\n`,
        },
      ];

      const violations = findForbiddenImportViolations(synthetic, {
        forbiddenPackage: 'better-sqlite3',
        includePath: () => true,
        excludePath: (relPath) => relPath.startsWith('packages/storage/'),
      });
      expect(violations).toHaveLength(2);
      expect(violations.map((v) => v.file)).toEqual([
        'apps/daemon/src/bad-db.ts',
        'packages/acp/src/bad-require.ts',
      ]);
    });
  });

  describe('ADR-0001 / ADR-0021: Headless daemon, standalone web, CLI & packages must never import electron', () => {
    const isElectronForbiddenPath = (relPath: string): boolean =>
      relPath.startsWith('apps/daemon/') ||
      relPath.startsWith('apps/web/') ||
      relPath.startsWith('apps/cli/') ||
      relPath.startsWith('packages/');

    it('passes on the real repository', () => {
      const violations = findForbiddenImportViolations(repoFiles, {
        forbiddenPackage: 'electron',
        includePath: isElectronForbiddenPath,
      });
      expect(violations).toEqual([]);
    });

    it('rejects synthetic electron imports in daemon, web, cli, or packages while allowing apps/desktop', () => {
      const synthetic = [
        {
          relPath: 'apps/daemon/src/bad-electron.ts',
          content: `import { app } from 'electron';\nexport const p = app.getPath('userData');\n`,
        },
        {
          relPath: 'apps/web/src/lib/bad.svelte',
          content: `<script lang="ts">\nimport { ipcRenderer } from 'electron';\nvoid ipcRenderer;\n</script>\n<p>hi</p>\n`,
        },
        {
          relPath: 'packages/plugins/src/bad.ts',
          content: `const e = await import('electron');\nexport default e;\n`,
        },
        {
          relPath: 'apps/daemon/src/bad-import-type.ts',
          content: `export type ElectronApp = import('electron').App;\n`,
        },
        {
          relPath: 'apps/desktop/src/main/ok.ts',
          content: `import { app } from 'electron';\nexport const ok = app;\n`,
        },
      ];

      const violations = findForbiddenImportViolations(synthetic, {
        forbiddenPackage: 'electron',
        includePath: isElectronForbiddenPath,
      });
      expect(violations).toHaveLength(4);
      expect(violations.map((v) => v.file)).toEqual([
        'apps/daemon/src/bad-electron.ts',
        'apps/web/src/lib/bad.svelte',
        'packages/plugins/src/bad.ts',
        'apps/daemon/src/bad-import-type.ts',
      ]);
    });
  });

  describe('ADR-0021: Desktop bridge isolation (window.singularity restricted to desktop-bridge.ts)', () => {
    it('passes on the real repository', () => {
      const violations = findDesktopBridgeViolations(repoFiles);
      expect(violations).toEqual([]);
    });

    it('rejects synthetic direct window.singularity access outside desktop-bridge.ts', () => {
      const synthetic = [
        {
          relPath: 'apps/web/src/lib/stores/bad.ts',
          content: `export const platform = window.singularity?.platform ?? 'web';\n`,
        },
        {
          relPath: 'apps/web/src/lib/stores/bad-optional-chain.ts',
          content: `export const platform = window?.singularity?.platform ?? 'web';\n`,
        },
        {
          relPath: 'apps/web/src/lib/stores/bad-globalthis-optional.ts',
          content: `export const platform = globalThis?.singularity?.platform ?? 'web';\n`,
        },
        {
          relPath: 'apps/web/src/lib/stores/bad-destructure.ts',
          content: `const { singularity } = window;\nexport const api = singularity;\n`,
        },
        {
          relPath: 'apps/web/src/lib/stores/bad-in-check.ts',
          content: `export const isDesktop = 'singularity' in window;\n`,
        },
        {
          relPath: 'apps/web/src/lib/components/Bad.svelte',
          content: `<script lang="ts">\nconst ok = Boolean(window['singularity']);\n</script>\n<div>{ok}</div>\n`,
        },
        {
          relPath: 'apps/web/src/lib/components/BadOptionalScript.svelte',
          content: `<script lang="ts">\nconst p1 = window?.singularity?.platform;\nconst p2 = globalThis?.singularity?.platform;\nconst p3 = window?.['singularity'];\nconst { singularity } = window;\nconst has = 'singularity' in window;\nvoid p1; void p2; void p3; void singularity; void has;\n</script>\n<div>bad</div>\n`,
        },
        {
          relPath: 'apps/web/src/lib/components/BadTemplate.svelte',
          content: `<div>{window.singularity?.platform}</div>\n`,
        },
        {
          relPath: 'apps/web/src/lib/components/BadTemplateOptional.svelte',
          content: `<div>{window?.singularity?.platform ?? globalThis?.singularity?.platform}</div>\n`,
        },
        {
          relPath: 'apps/web/src/lib/components/BadTemplateIn.svelte',
          content: `<div>{'singularity' in window}</div>\n`,
        },
        {
          relPath: 'apps/web/src/lib/stores/safe-window-access.ts',
          content: `const { location } = window;\nexport const ok = 'location' in window && Boolean(location);\n`,
        },
        {
          relPath: 'apps/web/src/lib/desktop-bridge.ts',
          content: `export const api = window.singularity;\n`,
        },
      ];

      const violations = findDesktopBridgeViolations(synthetic);
      expect(violations.map((v) => v.file)).toEqual([
        'apps/web/src/lib/stores/bad.ts',
        'apps/web/src/lib/stores/bad-optional-chain.ts',
        'apps/web/src/lib/stores/bad-globalthis-optional.ts',
        'apps/web/src/lib/stores/bad-destructure.ts',
        'apps/web/src/lib/stores/bad-in-check.ts',
        'apps/web/src/lib/components/Bad.svelte',
        'apps/web/src/lib/components/BadOptionalScript.svelte',
        'apps/web/src/lib/components/BadOptionalScript.svelte',
        'apps/web/src/lib/components/BadOptionalScript.svelte',
        'apps/web/src/lib/components/BadOptionalScript.svelte',
        'apps/web/src/lib/components/BadOptionalScript.svelte',
        'apps/web/src/lib/components/BadTemplate.svelte',
        'apps/web/src/lib/components/BadTemplateOptional.svelte',
        'apps/web/src/lib/components/BadTemplateIn.svelte',
      ]);
    });
  });

  describe('packages/contracts zero internal @singularity/* dependencies', () => {
    it('passes on the real packages/contracts manifest and source files', () => {
      const pkgJson = fs.readFileSync(
        path.join(REPO_ROOT, 'packages/contracts/package.json'),
        'utf8',
      );
      expect(findContractsPackageJsonViolations(pkgJson)).toEqual([]);

      const importViolations = findForbiddenImportViolations(repoFiles, {
        forbiddenPackage: '@singularity/',
        includePath: (relPath) => relPath.startsWith('packages/contracts/'),
      });
      expect(importViolations).toEqual([]);
    });

    it('rejects synthetic @singularity/* imports or package.json dependencies in packages/contracts', () => {
      const badPkgJson = JSON.stringify({
        name: '@singularity/contracts',
        dependencies: { zod: '^4.0.0', '@singularity/storage': 'workspace:*' },
      });
      expect(findContractsPackageJsonViolations(badPkgJson)).toEqual([
        'dependencies.@singularity/storage',
      ]);

      const synthetic = [
        {
          relPath: 'packages/contracts/src/bad.ts',
          content: `import type { StorageProvider } from '@singularity/storage';\nexport type Bad = StorageProvider;\n`,
        },
        {
          relPath: 'packages/contracts/scripts/bad-helper.ts',
          content: `export type BadInline = import('@singularity/storage').StorageProvider;\n`,
        },
      ];
      const violations = findForbiddenImportViolations(synthetic, {
        forbiddenPackage: '@singularity/',
        includePath: (relPath) => relPath.startsWith('packages/contracts/'),
      });
      expect(violations).toHaveLength(2);
      expect(violations.map((v) => v.file)).toEqual([
        'packages/contracts/src/bad.ts',
        'packages/contracts/scripts/bad-helper.ts',
      ]);
    });
  });

  describe('Acyclic dependency graph (workspace packages and static runtime modules)', () => {
    it('has zero workspace package.json dependency cycles in the real repo', () => {
      const manifests = loadWorkspaceManifests();
      expect(manifests.length).toBeGreaterThan(0);
      expect(findPackageDependencyCycles(manifests)).toEqual([]);
    });

    it('rejects a synthetic workspace package dependency cycle', () => {
      const cyclic: WorkspacePackageManifest[] = [
        { name: '@singularity/a', relPath: 'packages/a/package.json', deps: ['@singularity/b'] },
        { name: '@singularity/b', relPath: 'packages/b/package.json', deps: ['@singularity/a'] },
      ];
      const cycles = findPackageDependencyCycles(cyclic);
      expect(cycles).toHaveLength(1);
      expect(cycles[0]).toEqual(['@singularity/a', '@singularity/b', '@singularity/a']);
    });

    it('has zero static runtime TypeScript/JS circular imports in the real repo', () => {
      const runtimeFiles = repoFiles.filter((f) => isNonTestRuntimeModule(f.relPath));
      expect(runtimeFiles.length).toBeGreaterThan(0);
      expect(findRuntimeModuleImportCycles(runtimeFiles)).toEqual([]);
    });

    it('rejects a synthetic 2-file runtime import cycle while permitting an import-type-only cycle', () => {
      const runtimeCycle = [
        {
          relPath: 'packages/demo/src/a.ts',
          content: `import { b } from './b.js';\nexport const a = () => b();\n`,
        },
        {
          relPath: 'packages/demo/src/b.ts',
          content: `import { a } from './a.js';\nexport const b = () => a();\n`,
        },
      ];
      const foundRuntimeCycles = findRuntimeModuleImportCycles(runtimeCycle);
      expect(foundRuntimeCycles).toHaveLength(1);
      expect(foundRuntimeCycles[0]).toEqual([
        'packages/demo/src/a.ts',
        'packages/demo/src/b.ts',
        'packages/demo/src/a.ts',
      ]);

      const typeOnlyCycle = [
        {
          relPath: 'packages/demo/src/a.ts',
          content: `import type { BType } from './b.js';\nexport type InlineB = import('./b.js').BType;\nexport interface AType { b?: BType; }\n`,
        },
        {
          relPath: 'packages/demo/src/b.ts',
          content: `import { type AType } from './a.js';\nexport type { AType as ReExportedA } from './a.js';\nexport interface BType { a?: AType; }\n`,
        },
      ];
      expect(findRuntimeModuleImportCycles(typeOnlyCycle)).toEqual([]);
    });

    it('rejects synthetic $lib/* alias cycles in apps/web and bare "." / ".." index cycles', () => {
      const webAliasCycle = [
        {
          relPath: 'apps/web/src/lib/stores/alpha.svelte.ts',
          content: `import { beta } from '$lib/stores/beta.svelte';\nexport const alpha = () => beta();\n`,
        },
        {
          relPath: 'apps/web/src/lib/stores/beta.svelte.ts',
          content: `import { alpha } from '$lib/stores/alpha.svelte';\nexport const beta = () => alpha();\n`,
        },
      ];
      expect(findRuntimeModuleImportCycles(webAliasCycle)).toEqual([
        [
          'apps/web/src/lib/stores/alpha.svelte.ts',
          'apps/web/src/lib/stores/beta.svelte.ts',
          'apps/web/src/lib/stores/alpha.svelte.ts',
        ],
      ]);

      const bareDotCycle = [
        {
          relPath: 'packages/demo/src/sub/index.ts',
          content: `export { helper } from './helper.js';\n`,
        },
        {
          relPath: 'packages/demo/src/sub/helper.ts',
          content: `import { helper } from '.';\nexport const run = () => helper;\n`,
        },
      ];
      expect(findRuntimeModuleImportCycles(bareDotCycle)).toEqual([
        [
          'packages/demo/src/sub/helper.ts',
          'packages/demo/src/sub/index.ts',
          'packages/demo/src/sub/helper.ts',
        ],
      ]);

      const bareDotDotCycle = [
        {
          relPath: 'packages/demo/src/index.ts',
          content: `export { child } from './sub/child.js';\n`,
        },
        {
          relPath: 'packages/demo/src/sub/child.ts',
          content: `import { child } from '..';\nexport const run = () => child;\n`,
        },
      ];
      expect(findRuntimeModuleImportCycles(bareDotDotCycle)).toEqual([
        [
          'packages/demo/src/index.ts',
          'packages/demo/src/sub/child.ts',
          'packages/demo/src/index.ts',
        ],
      ]);
    });
  });

  describe('Workspace package layering allowlist', () => {
    it('passes on the real repository manifests and @singularity/* imports', () => {
      const manifests = loadWorkspaceManifests();
      expect(findPackageLayeringViolations(manifests, repoFiles)).toEqual([]);
    });

    it('rejects synthetic upward or sideways @singularity/* imports and manifest deps', () => {
      const manifests: WorkspacePackageManifest[] = [
        {
          name: '@singularity/contracts',
          relPath: 'packages/contracts/package.json',
          deps: ['@singularity/storage'],
        },
        {
          name: '@singularity/web',
          relPath: 'apps/web/package.json',
          deps: ['@singularity/daemon'],
        },
        {
          name: '@singularity/plugins',
          relPath: 'packages/plugins/package.json',
          deps: ['@singularity/acp'],
        },
      ];
      const files = [
        {
          relPath: 'packages/storage/src/bad.ts',
          content: `import { start } from '@singularity/daemon';\nexport const x = start;\n`,
        },
        {
          relPath: 'apps/cli/src/bad.ts',
          content: `import type { StorageProvider } from '@singularity/storage';\nexport type Bad = StorageProvider;\n`,
        },
        {
          relPath: 'apps/web/src/lib/ok.ts',
          content: `import type { Bot } from '@singularity/contracts';\nexport type Ok = Bot;\n`,
        },
      ];
      const violations = findPackageLayeringViolations(manifests, files);
      expect(violations.map((v) => v.file).sort()).toEqual([
        'apps/cli/src/bad.ts',
        'apps/web/package.json',
        'packages/contracts/package.json',
        'packages/plugins/package.json',
        'packages/storage/src/bad.ts',
      ]);
    });
  });

  describe('drizzle-orm and SQLite deps stay inside packages/storage', () => {
    it('passes on the real repository', () => {
      const importViolations = [
        ...findForbiddenImportViolations(repoFiles, {
          forbiddenPackage: 'drizzle-orm',
          includePath: () => true,
          excludePath: (relPath) => relPath.startsWith('packages/storage/'),
        }),
        ...findForbiddenImportViolations(repoFiles, {
          forbiddenPackage: 'sqlite3',
          includePath: () => true,
          excludePath: (relPath) => relPath.startsWith('packages/storage/'),
        }),
      ];
      expect(importViolations).toEqual([]);
      expect(findSqliteManifestViolations(loadWorkspaceManifests())).toEqual([]);
    });

    it('rejects synthetic drizzle-orm imports and SQLite manifest deps outside packages/storage', () => {
      const synthetic = [
        {
          relPath: 'apps/daemon/src/bad-drizzle.ts',
          content: `import { eq } from 'drizzle-orm';\nexport const x = eq;\n`,
        },
        {
          relPath: 'packages/storage/src/ok-drizzle.ts',
          content: `import { eq } from 'drizzle-orm';\nexport const x = eq;\n`,
        },
      ];
      const importViolations = findForbiddenImportViolations(synthetic, {
        forbiddenPackage: 'drizzle-orm',
        includePath: () => true,
        excludePath: (relPath) => relPath.startsWith('packages/storage/'),
      });
      expect(importViolations).toHaveLength(1);
      expect(importViolations[0]?.file).toBe('apps/daemon/src/bad-drizzle.ts');

      expect(
        findSqliteManifestViolations([
          {
            name: '@singularity/daemon',
            relPath: 'apps/daemon/package.json',
            deps: ['drizzle-orm', 'better-sqlite3'],
          },
          {
            name: '@singularity/storage',
            relPath: 'packages/storage/package.json',
            deps: ['drizzle-orm', 'better-sqlite3'],
          },
        ]),
      ).toEqual([
        'apps/daemon/package.json: better-sqlite3',
        'apps/daemon/package.json: drizzle-orm',
      ]);
    });
  });

  describe('ADR numbers are unique', () => {
    it('passes on the real docs/adr directory', () => {
      expect(findDuplicateAdrNumbers(listAdrFileNames())).toEqual([]);
    });

    it('rejects two ADR files that share the same number', () => {
      expect(
        findDuplicateAdrNumbers([
          '0018-bot-memory-lifecycle-and-session-rotation.md',
          '0018-sandboxed-providers-use-login-keychain.md',
          '0019-daemon-cdp-headless-browser.md',
        ]),
      ).toEqual([
        {
          number: '0018',
          files: [
            '0018-bot-memory-lifecycle-and-session-rotation.md',
            '0018-sandboxed-providers-use-login-keychain.md',
          ],
        },
      ]);
    });
  });
});
