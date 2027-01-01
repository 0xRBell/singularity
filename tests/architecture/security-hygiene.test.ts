import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parser as tsParser } from 'typescript-eslint';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const IGNORED_DIRS = new Set(['node_modules', 'dist', 'out', 'build', '__tests__']);
const CODE_EXTENSIONS = new Set(['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs']);

interface AstNode {
  type: string;
  loc?: { start: { line: number; column: number } };
  [key: string]: unknown;
}

export interface SecurityViolation {
  file: string;
  line: number;
  rule: string;
  detail: string;
}

function toPosix(filePath: string): string {
  return filePath.split(path.sep).join('/');
}

function collectNonTestCodeFiles(absDir: string): Array<{ relPath: string; content: string }> {
  const results: Array<{ relPath: string; content: string }> = [];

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
        if (/\.(?:test|spec)\.[^.]+$/.test(entry.name) || entry.name.endsWith('.d.ts')) continue;
        if (!CODE_EXTENSIONS.has(path.extname(entry.name))) continue;
        results.push({
          relPath: toPosix(path.relative(REPO_ROOT, absPath)),
          content: fs.readFileSync(absPath, 'utf8'),
        });
      }
    }
  }

  walk(absDir);
  return results;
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

function walkAst(
  node: unknown,
  visit: (node: AstNode, parent: AstNode | null, key: string | null) => void,
  parent: AstNode | null = null,
  parentKey: string | null = null,
): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, visit, parent, parentKey);
    return;
  }
  const astNode = node as AstNode;
  if (typeof astNode.type === 'string') {
    visit(astNode, parent, parentKey);
  }
  for (const [key, value] of Object.entries(astNode)) {
    if (key === 'parent' || key === 'loc' || key === 'range' || key === 'tokens') continue;
    if (value && typeof value === 'object') {
      walkAst(value, visit, astNode, key);
    }
  }
}

function unwrapExpr(node: AstNode | undefined): AstNode | undefined {
  let cur = node;
  while (
    cur &&
    (cur.type === 'AwaitExpression' ||
      cur.type === 'ChainExpression' ||
      cur.type === 'TSAsExpression' ||
      cur.type === 'TSNonNullExpression' ||
      cur.type === 'TSTypeAssertion')
  ) {
    cur = (cur.argument ?? cur.expression) as AstNode | undefined;
  }
  return cur;
}

function containsStringMatching(node: unknown, pattern: RegExp): boolean {
  let found = false;
  walkAst(node, (n) => {
    if (found) return;
    if (n.type === 'Literal' && typeof n.value === 'string' && pattern.test(n.value)) {
      found = true;
    } else if (n.type === 'TemplateElement') {
      const val = n.value as { raw?: string; cooked?: string } | undefined;
      if ((val?.cooked && pattern.test(val.cooked)) || (val?.raw && pattern.test(val.raw))) {
        found = true;
      }
    }
  });
  return found;
}

function isFileReadCall(node: AstNode | undefined): boolean {
  const expr = unwrapExpr(node);
  if (!expr || expr.type !== 'CallExpression') return false;
  const callee = expr.callee as AstNode | undefined;
  if (!callee) return false;
  if (callee.type === 'Identifier') {
    return callee.name === 'readFile' || callee.name === 'readFileSync';
  }
  if (callee.type === 'MemberExpression' && !callee.computed) {
    const prop = callee.property as AstNode | undefined;
    return (
      prop?.type === 'Identifier' && (prop.name === 'readFile' || prop.name === 'readFileSync')
    );
  }
  return false;
}

function isDaemonTokenPathRef(node: unknown, tokenPathVars: Set<string>): boolean {
  if (containsStringMatching(node, /daemon\.token/)) return true;
  let found = false;
  walkAst(node, (n, parent, parentKey) => {
    if (found) return;
    if (n.type === 'Identifier' && typeof n.name === 'string') {
      if (parent?.type === 'Property' && parentKey === 'key' && !parent.computed) return;
      if (parent?.type === 'MemberExpression' && parentKey === 'property' && !parent.computed) {
        if (n.name === 'tokenPath') found = true;
        return;
      }
      if (n.name === 'tokenPath' || tokenPathVars.has(n.name)) {
        found = true;
      }
    }
  });
  return found;
}

function isDaemonTokenReadExpr(node: AstNode | undefined, tokenPathVars: Set<string>): boolean {
  const expr = unwrapExpr(node);
  if (!isFileReadCall(expr)) return false;
  const args = Array.isArray(expr?.arguments) ? (expr.arguments as AstNode[]) : [];
  return args.some((arg) => isDaemonTokenPathRef(arg, tokenPathVars));
}

function isSecretStoreExpr(node: AstNode | undefined, secretStoreVars: Set<string>): boolean {
  const expr = unwrapExpr(node);
  if (!expr) return false;
  if (expr.type === 'Identifier' && typeof expr.name === 'string') {
    return /secretStores?/i.test(expr.name) || secretStoreVars.has(expr.name);
  }
  if (expr.type === 'MemberExpression' && !expr.computed) {
    const prop = expr.property as AstNode | undefined;
    return (
      prop?.type === 'Identifier' &&
      typeof prop.name === 'string' &&
      /secretStores?/i.test(prop.name)
    );
  }
  if (expr.type === 'CallExpression') {
    const callee = expr.callee as AstNode | undefined;
    if (callee?.type === 'Identifier' && typeof callee.name === 'string') {
      return /getSecretStore/i.test(callee.name);
    }
    if (callee?.type === 'MemberExpression' && !callee.computed) {
      const prop = callee.property as AstNode | undefined;
      return (
        prop?.type === 'Identifier' &&
        typeof prop.name === 'string' &&
        /getSecretStore/i.test(prop.name)
      );
    }
  }
  return false;
}

function isSecretStoreGetCall(node: AstNode | undefined, secretStoreVars: Set<string>): boolean {
  const expr = unwrapExpr(node);
  if (!expr || expr.type !== 'CallExpression') return false;
  const callee = expr.callee as AstNode | undefined;
  if (!callee || callee.type !== 'MemberExpression' || callee.computed) return false;
  const prop = callee.property as AstNode | undefined;
  if (prop?.type !== 'Identifier' || prop.name !== 'get') return false;
  return isSecretStoreExpr(callee.object as AstNode | undefined, secretStoreVars);
}

function detectTaintInSubtree(
  node: unknown,
  tokenPathVars: Set<string>,
  secretStoreVars: Set<string>,
  taintedVars: Map<string, string>,
): string | null {
  let reason: string | null = null;
  walkAst(node, (n, parent, parentKey) => {
    if (reason) return;
    if (isDaemonTokenReadExpr(n, tokenPathVars)) {
      reason = 'raw daemon.token read';
      return;
    }
    if (isSecretStoreGetCall(n, secretStoreVars)) {
      reason = 'raw secretStore.get(...) value';
      return;
    }
    if (n.type === 'Identifier' && typeof n.name === 'string') {
      if (parent?.type === 'Property' && parentKey === 'key' && !parent.computed) return;
      if (parent?.type === 'MemberExpression' && parentKey === 'property' && !parent.computed)
        return;
      const existing = taintedVars.get(n.name);
      if (existing) {
        reason = existing;
      }
    }
  });
  return reason;
}

interface ExtractedAssignment {
  targetName: string;
  expr: AstNode;
  isTokenPathProp?: boolean;
}

function getStaticPropertyKeyName(prop: AstNode): string | null {
  const key = prop.key as AstNode | undefined;
  if (!key) return null;
  if (!prop.computed && key.type === 'Identifier' && typeof key.name === 'string') {
    return key.name;
  }
  if (key.type === 'Literal' && typeof key.value === 'string') {
    return key.value;
  }
  return null;
}

function getArrayElementsFromRhs(rhs: AstNode): (AstNode | null)[] | null {
  const expr = unwrapExpr(rhs);
  if (!expr) return null;
  if (expr.type === 'ArrayExpression' && Array.isArray(expr.elements)) {
    return expr.elements as (AstNode | null)[];
  }
  if (expr.type === 'CallExpression') {
    const callee = expr.callee as AstNode | undefined;
    if (callee?.type === 'MemberExpression' && !callee.computed) {
      const obj = callee.object as AstNode | undefined;
      const prop = callee.property as AstNode | undefined;
      if (
        obj?.type === 'Identifier' &&
        obj.name === 'Promise' &&
        prop?.type === 'Identifier' &&
        (prop.name === 'all' || prop.name === 'allSettled')
      ) {
        const args = Array.isArray(expr.arguments) ? (expr.arguments as AstNode[]) : [];
        const firstArg = unwrapExpr(args[0]);
        if (firstArg?.type === 'ArrayExpression' && Array.isArray(firstArg.elements)) {
          return firstArg.elements as (AstNode | null)[];
        }
      }
    }
  }
  return null;
}

function extractAssignmentsFromPattern(
  pattern: AstNode | undefined,
  rhs: AstNode,
  out: ExtractedAssignment[],
  isTokenPathProp = false,
): void {
  if (!pattern) return;
  if (pattern.type === 'Identifier' && typeof pattern.name === 'string') {
    out.push({ targetName: pattern.name, expr: rhs, isTokenPathProp });
    return;
  }
  if (pattern.type === 'AssignmentPattern') {
    extractAssignmentsFromPattern(pattern.left as AstNode | undefined, rhs, out, isTokenPathProp);
    return;
  }
  if (pattern.type === 'RestElement') {
    extractAssignmentsFromPattern(pattern.argument as AstNode | undefined, rhs, out, false);
    return;
  }
  if (pattern.type === 'ArrayPattern') {
    const elements = Array.isArray(pattern.elements)
      ? (pattern.elements as (AstNode | null)[])
      : [];
    const rhsElements = getArrayElementsFromRhs(rhs);
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      if (!el) continue;
      if (el.type === 'RestElement') {
        extractAssignmentsFromPattern(el.argument as AstNode | undefined, rhs, out, false);
        continue;
      }
      const matched = rhsElements?.[i] ?? undefined;
      extractAssignmentsFromPattern(
        el,
        matched && matched.type !== 'SpreadElement' ? matched : rhs,
        out,
        false,
      );
    }
    return;
  }
  if (pattern.type === 'ObjectPattern') {
    const props = Array.isArray(pattern.properties) ? (pattern.properties as AstNode[]) : [];
    const unwrappedRhs = unwrapExpr(rhs);
    const rhsObjProps = new Map<string, AstNode>();
    let rhsHasSpread = false;
    if (unwrappedRhs?.type === 'ObjectExpression' && Array.isArray(unwrappedRhs.properties)) {
      for (const p of unwrappedRhs.properties as AstNode[]) {
        if (p.type === 'SpreadElement') {
          rhsHasSpread = true;
          continue;
        }
        if (p.type === 'Property') {
          const name = getStaticPropertyKeyName(p);
          if (name && p.value) {
            rhsObjProps.set(name, p.value as AstNode);
          }
        }
      }
    }
    for (const prop of props) {
      if (prop.type === 'RestElement') {
        extractAssignmentsFromPattern(prop.argument as AstNode | undefined, rhs, out, false);
        continue;
      }
      if (prop.type !== 'Property') continue;
      const keyName = getStaticPropertyKeyName(prop);
      const matchedExpr =
        keyName && unwrappedRhs?.type === 'ObjectExpression' && !rhsHasSpread
          ? (rhsObjProps.get(keyName) ?? rhs)
          : rhs;
      extractAssignmentsFromPattern(
        prop.value as AstNode | undefined,
        matchedExpr,
        out,
        keyName === 'tokenPath',
      );
    }
  }
}

function isHttpResponseSerializationCall(node: AstNode): boolean {
  if (node.type === 'NewExpression') {
    const callee = node.callee as AstNode | undefined;
    return callee?.type === 'Identifier' && callee.name === 'Response';
  }
  if (node.type !== 'CallExpression') return false;
  const callee = node.callee as AstNode | undefined;
  if (!callee || callee.type !== 'MemberExpression' || callee.computed) return false;
  const prop = callee.property as AstNode | undefined;
  if (prop?.type !== 'Identifier') return false;
  return (
    prop.name === 'json' || prop.name === 'text' || prop.name === 'body' || prop.name === 'html'
  );
}

function isJsonStringifyCall(node: AstNode): boolean {
  if (node.type !== 'CallExpression') return false;
  const callee = node.callee as AstNode | undefined;
  if (!callee || callee.type !== 'MemberExpression' || callee.computed) return false;
  const obj = callee.object as AstNode | undefined;
  const prop = callee.property as AstNode | undefined;
  return (
    obj?.type === 'Identifier' &&
    obj.name === 'JSON' &&
    prop?.type === 'Identifier' &&
    prop.name === 'stringify'
  );
}

function isDaemonResponseSerializationCall(node: AstNode): boolean {
  return isHttpResponseSerializationCall(node) || isJsonStringifyCall(node);
}

export function findDaemonRouteSecretViolations(
  files: Array<{ relPath: string; content: string }>,
): SecurityViolation[] {
  const violations: SecurityViolation[] = [];

  for (const file of files) {
    if (!/daemon\.token|tokenPath|secretStore/i.test(file.content)) continue;
    const ast = parseTsAst(file.content);
    const tokenPathVars = new Set<string>();
    const secretStoreVars = new Set<string>();
    const taintedVars = new Map<string, string>();

    const assignments: ExtractedAssignment[] = [];
    walkAst(ast, (node) => {
      if (node.type === 'VariableDeclarator') {
        const id = node.id as AstNode | undefined;
        const init = node.init as AstNode | undefined;
        if (id && init) {
          extractAssignmentsFromPattern(id, init, assignments);
        }
      } else if (node.type === 'AssignmentExpression') {
        const left = node.left as AstNode | undefined;
        const right = node.right as AstNode | undefined;
        if (left && right) {
          extractAssignmentsFromPattern(left, right, assignments);
        }
      }
    });

    // Fixed-point taint propagation through local variables
    for (let pass = 0; pass < 4; pass++) {
      let changed = false;
      for (const { targetName, expr, isTokenPathProp } of assignments) {
        if (isTokenPathProp && !tokenPathVars.has(targetName)) {
          tokenPathVars.add(targetName);
          changed = true;
        }
        if (!isFileReadCall(expr) && isDaemonTokenPathRef(expr, tokenPathVars)) {
          if (!tokenPathVars.has(targetName)) {
            tokenPathVars.add(targetName);
            changed = true;
          }
        }
        if (isSecretStoreExpr(expr, secretStoreVars)) {
          if (!secretStoreVars.has(targetName)) {
            secretStoreVars.add(targetName);
            changed = true;
          }
        }
        const taint = detectTaintInSubtree(expr, tokenPathVars, secretStoreVars, taintedVars);
        if (taint && !taintedVars.has(targetName)) {
          taintedVars.set(targetName, taint);
          changed = true;
        }
      }
      if (!changed) break;
    }

    walkAst(ast, (node) => {
      if (!isDaemonResponseSerializationCall(node)) return;
      const args = Array.isArray(node.arguments) ? (node.arguments as AstNode[]) : [];
      for (const arg of args) {
        const taint = detectTaintInSubtree(arg, tokenPathVars, secretStoreVars, taintedVars);
        if (taint) {
          violations.push({
            file: file.relPath,
            line: node.loc?.start.line ?? 1,
            rule: 'no-raw-secret-http-response',
            detail: `HTTP response serializes ${taint}`,
          });
          break;
        }
      }
    });
  }

  return violations;
}

const SPAWN_FN_NAMES = new Set([
  'spawn',
  'spawnSync',
  'exec',
  'execSync',
  'execFile',
  'execFileSync',
  'fork',
]);

function getSpawnFunctionName(node: AstNode): string | null {
  if (node.type !== 'CallExpression') return null;
  const callee = node.callee as AstNode | undefined;
  if (!callee) return null;
  if (
    callee.type === 'Identifier' &&
    typeof callee.name === 'string' &&
    SPAWN_FN_NAMES.has(callee.name)
  ) {
    return callee.name;
  }
  if (callee.type === 'MemberExpression' && !callee.computed) {
    const obj = callee.object as AstNode | undefined;
    const prop = callee.property as AstNode | undefined;
    if (
      obj?.type === 'Identifier' &&
      (obj.name === 'child_process' || obj.name === 'cp' || obj.name === 'childProcess') &&
      prop?.type === 'Identifier' &&
      typeof prop.name === 'string' &&
      SPAWN_FN_NAMES.has(prop.name)
    ) {
      return prop.name;
    }
  }
  return null;
}

function isProcessEnvNode(node: AstNode | undefined): boolean {
  const expr = unwrapExpr(node);
  if (!expr || expr.type !== 'MemberExpression' || expr.computed) return false;
  const obj = expr.object as AstNode | undefined;
  const prop = expr.property as AstNode | undefined;
  return (
    obj?.type === 'Identifier' &&
    obj.name === 'process' &&
    prop?.type === 'Identifier' &&
    prop.name === 'env'
  );
}

function isEnvSanitizerCall(node: AstNode | undefined): boolean {
  const expr = unwrapExpr(node);
  if (!expr || expr.type !== 'CallExpression') return false;
  const callee = expr.callee as AstNode | undefined;
  if (!callee) return false;
  if (callee.type === 'Identifier' && typeof callee.name === 'string') {
    return /(?:sanitize.*env|buildSanitized.*env)/i.test(callee.name);
  }
  if (callee.type === 'MemberExpression' && !callee.computed) {
    const prop = callee.property as AstNode | undefined;
    return (
      prop?.type === 'Identifier' &&
      typeof prop.name === 'string' &&
      /(?:sanitize.*env|buildSanitized.*env)/i.test(prop.name)
    );
  }
  return false;
}

function containsUnfilteredProcessEnv(node: AstNode | undefined, rawEnvVars: Set<string>): boolean {
  const expr = unwrapExpr(node);
  if (!expr) return false;
  if (isEnvSanitizerCall(expr)) {
    const args = Array.isArray(expr.arguments) ? (expr.arguments as AstNode[]) : [];
    return args.slice(1).some((arg) => containsUnfilteredProcessEnv(arg, rawEnvVars));
  }
  if (isProcessEnvNode(expr)) return true;
  if (expr.type === 'Identifier' && typeof expr.name === 'string') {
    return rawEnvVars.has(expr.name);
  }
  if (expr.type === 'SpreadElement') {
    return containsUnfilteredProcessEnv(expr.argument as AstNode | undefined, rawEnvVars);
  }
  if (expr.type === 'ObjectExpression') {
    const props = Array.isArray(expr.properties) ? (expr.properties as AstNode[]) : [];
    return props.some((prop) => {
      if (prop.type === 'SpreadElement') {
        return containsUnfilteredProcessEnv(prop.argument as AstNode | undefined, rawEnvVars);
      }
      return false;
    });
  }
  if (expr.type === 'ConditionalExpression') {
    return (
      containsUnfilteredProcessEnv(expr.consequent as AstNode | undefined, rawEnvVars) ||
      containsUnfilteredProcessEnv(expr.alternate as AstNode | undefined, rawEnvVars)
    );
  }
  if (expr.type === 'LogicalExpression') {
    return (
      containsUnfilteredProcessEnv(expr.left as AstNode | undefined, rawEnvVars) ||
      containsUnfilteredProcessEnv(expr.right as AstNode | undefined, rawEnvVars)
    );
  }
  if (expr.type === 'CallExpression') {
    const args = Array.isArray(expr.arguments) ? (expr.arguments as AstNode[]) : [];
    return args.some((arg) => containsUnfilteredProcessEnv(arg, rawEnvVars));
  }
  return false;
}

function getPropertyValue(obj: AstNode, propName: string): AstNode | undefined {
  if (obj.type !== 'ObjectExpression') return undefined;
  const props = Array.isArray(obj.properties) ? (obj.properties as AstNode[]) : [];
  for (const prop of props) {
    if (prop.type !== 'Property') continue;
    const key = prop.key as AstNode | undefined;
    if (!prop.computed && key?.type === 'Identifier' && key.name === propName) {
      return prop.value as AstNode | undefined;
    }
    if (key?.type === 'Literal' && key.value === propName) {
      return prop.value as AstNode | undefined;
    }
  }
  return undefined;
}

export function findSpawnEnvViolations(
  files: Array<{ relPath: string; content: string }>,
): SecurityViolation[] {
  const violations: SecurityViolation[] = [];

  for (const file of files) {
    if (!/\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\b/.test(file.content)) {
      continue;
    }
    const ast = parseTsAst(file.content);
    const rawEnvVars = new Set<string>();

    const assignments: Array<{ targetName: string; expr: AstNode }> = [];
    walkAst(ast, (node) => {
      if (node.type === 'VariableDeclarator') {
        const id = node.id as AstNode | undefined;
        const init = node.init as AstNode | undefined;
        if (id?.type === 'Identifier' && typeof id.name === 'string' && init) {
          assignments.push({ targetName: id.name, expr: init });
        }
      } else if (node.type === 'AssignmentExpression') {
        const left = node.left as AstNode | undefined;
        const right = node.right as AstNode | undefined;
        if (left?.type === 'Identifier' && typeof left.name === 'string' && right) {
          assignments.push({ targetName: left.name, expr: right });
        }
      }
    });

    for (let pass = 0; pass < 4; pass++) {
      let changed = false;
      for (const { targetName, expr } of assignments) {
        if (containsUnfilteredProcessEnv(expr, rawEnvVars) && !rawEnvVars.has(targetName)) {
          rawEnvVars.add(targetName);
          changed = true;
        }
      }
      if (!changed) break;
    }

    walkAst(ast, (node) => {
      const fnName = getSpawnFunctionName(node);
      if (!fnName) return;
      const args = Array.isArray(node.arguments) ? (node.arguments as AstNode[]) : [];
      const optionsArg =
        fnName === 'exec' || fnName === 'execSync'
          ? args[1]
          : (args[2] ?? (args[1]?.type === 'ObjectExpression' ? args[1] : undefined));

      if (!optionsArg || optionsArg.type !== 'ObjectExpression') {
        violations.push({
          file: file.relPath,
          line: node.loc?.start.line ?? 1,
          rule: 'sanitized-spawn-env',
          detail: `${fnName}(...) must pass an explicit sanitized env object`,
        });
        return;
      }

      const envProp = getPropertyValue(optionsArg, 'env');
      if (!envProp) {
        violations.push({
          file: file.relPath,
          line: node.loc?.start.line ?? 1,
          rule: 'sanitized-spawn-env',
          detail: `${fnName}(...) omits options.env and would inherit unfiltered process.env`,
        });
        return;
      }

      if (containsUnfilteredProcessEnv(envProp, rawEnvVars)) {
        violations.push({
          file: file.relPath,
          line: node.loc?.start.line ?? 1,
          rule: 'sanitized-spawn-env',
          detail: `${fnName}(...) passes unfiltered process.env without using a sanitization helper`,
        });
      }
    });
  }

  return violations;
}

const MCP_SECRET_PLACEHOLDER_RE = /\$\{secret:[A-Za-z0-9._:/-]+\}/;
const MCP_REDACTED_VALUE_RE = /^(?:\[redacted\]|\*\*\*|<redacted>)$/i;

export function isAllowedMcpSecretFieldValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (MCP_REDACTED_VALUE_RE.test(trimmed)) return true;
  if (MCP_SECRET_PLACEHOLDER_RE.test(trimmed)) {
    const withoutRefs = trimmed.replace(/\$\{secret:[A-Za-z0-9._:/-]+\}/g, '').trim();
    return withoutRefs === '' || /^(?:Bearer|Basic|Token)$/i.test(withoutRefs);
  }
  return false;
}

export function findMcpEnvHeaderRecordViolations(
  records: Array<{
    id?: string;
    config?: { env?: Record<string, string>; headers?: Record<string, string> };
  }>,
): string[] {
  const violations: string[] = [];
  for (const record of records) {
    const id = record.id ?? 'unknown';
    for (const [key, value] of Object.entries(record.config?.env ?? {})) {
      if (!isAllowedMcpSecretFieldValue(value)) {
        violations.push(`${id}.env.${key}`);
      }
    }
    for (const [key, value] of Object.entries(record.config?.headers ?? {})) {
      if (!isAllowedMcpSecretFieldValue(value)) {
        violations.push(`${id}.headers.${key}`);
      }
    }
  }
  return violations;
}

function collectSpawnEnvScanFiles(): Array<{ relPath: string; content: string }> {
  const roots = ['packages/acp/src', 'packages/plugins/src', 'apps/daemon/src/automation'];
  return roots.flatMap((rel) => collectNonTestCodeFiles(path.join(REPO_ROOT, rel)));
}

describe('Security hygiene fitness gates', () => {
  describe('Daemon HTTP and MCP serializers never return raw daemon.token or secretStore.get(...) values', () => {
    it('passes on all real apps/daemon/src/** non-test files', () => {
      const daemonFiles = collectNonTestCodeFiles(path.join(REPO_ROOT, 'apps/daemon/src'));
      expect(daemonFiles.length).toBeGreaterThan(0);
      expect(findDaemonRouteSecretViolations(daemonFiles)).toEqual([]);
    });

    it('rejects synthetic daemon route returning raw daemon.token contents in c.json or c.text', () => {
      const synthetic = [
        {
          relPath: 'apps/daemon/src/routes/bad-token-json.ts',
          content: `
            import fs from 'node:fs';
            import path from 'node:path';
            export function route(c: any, homeDir: string) {
              const tokenPath = path.join(homeDir, 'daemon.token');
              const token = fs.readFileSync(tokenPath, 'utf8').trim();
              return c.json({ token });
            }
          `,
        },
        {
          relPath: 'apps/daemon/src/routes/bad-token-text.ts',
          content: `
            import fs from 'node:fs/promises';
            export async function route(c: any) {
              return c.text(await fs.readFile('/tmp/.singularity/daemon.token', 'utf8'));
            }
          `,
        },
        {
          relPath: 'apps/daemon/src/routes/bad-token-bare-ident.ts',
          content: `
            import fs from 'node:fs';
            export function route(c: any, tokenPath: string) {
              const raw = fs.readFileSync(tokenPath, 'utf8');
              return c.json({ raw });
            }
          `,
        },
      ];

      const violations = findDaemonRouteSecretViolations(synthetic);
      expect(violations).toHaveLength(3);
      expect(violations.map((v) => v.file)).toEqual([
        'apps/daemon/src/routes/bad-token-json.ts',
        'apps/daemon/src/routes/bad-token-text.ts',
        'apps/daemon/src/routes/bad-token-bare-ident.ts',
      ]);
    });

    it('rejects synthetic daemon route returning raw secretStore.get(...) values', () => {
      const synthetic = [
        {
          relPath: 'apps/daemon/src/routes/bad-secret-var.ts',
          content: `
            export async function route(c: any, options: any) {
              const secretStore = options.pluginManager.getSecretStore('ws_1');
              const rawValue = await secretStore.get('OPENAI_API_KEY');
              return c.json({ value: rawValue });
            }
          `,
        },
        {
          relPath: 'apps/daemon/src/routes/bad-secret-aliased-store.ts',
          content: `
            export async function route(c: any, options: any) {
              const store = options.pluginManager.getSecretStore('ws_1');
              const val = await store.get('K');
              return c.json({ val });
            }
          `,
        },
        {
          relPath: 'apps/daemon/src/routes/bad-secret-array-destructure.ts',
          content: `
            export async function route(c: any, secretStore: any) {
              const [secret] = await Promise.all([secretStore.get('K')]);
              return c.json({ secret });
            }
          `,
        },
        {
          relPath: 'apps/daemon/src/routes/bad-secret-object-destructure.ts',
          content: `
            export async function route(c: any, secretStore: any) {
              const { secret } = { secret: await secretStore.get('K') };
              return c.json({ secret });
            }
          `,
        },
        {
          relPath: 'apps/daemon/src/routes/bad-secret-inline.ts',
          content: `
            export async function route(c: any, secretStore: any) {
              return c.json({ secret: await secretStore.get(c.req.param('ref')) });
            }
          `,
        },
        {
          relPath: 'apps/daemon/src/routes/safe-metadata.ts',
          content: `
            export async function route(c: any, options: any) {
              const secrets = await options.pluginManager.listSecretsMetadata('ws_1');
              return c.json({ secrets });
            }
          `,
        },
      ];

      const violations = findDaemonRouteSecretViolations(synthetic);
      expect(violations).toHaveLength(5);
      expect(violations.map((v) => v.file)).toEqual([
        'apps/daemon/src/routes/bad-secret-var.ts',
        'apps/daemon/src/routes/bad-secret-aliased-store.ts',
        'apps/daemon/src/routes/bad-secret-array-destructure.ts',
        'apps/daemon/src/routes/bad-secret-object-destructure.ts',
        'apps/daemon/src/routes/bad-secret-inline.ts',
      ]);
    });
  });

  describe('MCP env and headers returned to clients are secret refs or redacted', () => {
    it('accepts secret refs and redacted placeholders and rejects raw values', () => {
      expect(isAllowedMcpSecretFieldValue('${secret:LINEAR_TOKEN}')).toBe(true);
      expect(isAllowedMcpSecretFieldValue('Bearer ${secret:LINEAR_TOKEN}')).toBe(true);
      expect(isAllowedMcpSecretFieldValue('[redacted]')).toBe(true);
      expect(isAllowedMcpSecretFieldValue('[REDACTED]')).toBe(true);
      expect(isAllowedMcpSecretFieldValue('')).toBe(true);
      expect(isAllowedMcpSecretFieldValue('lin_api_ultra_secret_value_777')).toBe(false);
      expect(
        findMcpEnvHeaderRecordViolations([
          {
            id: 'ok',
            config: {
              env: { TOKEN: '${secret:TOKEN}' },
              headers: { Authorization: 'Bearer ${secret:TOKEN}' },
            },
          },
          {
            id: 'bad',
            config: {
              env: { TOKEN: 'raw-secret' },
              headers: { Authorization: 'Bearer raw-secret' },
            },
          },
        ]),
      ).toEqual(['bad.env.TOKEN', 'bad.headers.Authorization']);
    });

    it('requires daemon MCP serializers to redact env and headers before responding', () => {
      const pluginManager = fs.readFileSync(
        path.join(REPO_ROOT, 'apps/daemon/src/plugin-manager.ts'),
        'utf8',
      );
      const mcpSecrets = fs.readFileSync(
        path.join(REPO_ROOT, 'packages/plugins/src/mcp-secrets.ts'),
        'utf8',
      );
      const harness = fs.readFileSync(
        path.join(REPO_ROOT, 'apps/daemon/src/harness-control-plane.ts'),
        'utf8',
      );
      expect(mcpSecrets).toContain('export function redactMcpServerRecordSecrets');
      expect(mcpSecrets).toContain('export function redactMcpServerConfigSecrets');
      expect(pluginManager).toContain('return servers.map(redactMcpServerRecordSecrets)');
      expect(pluginManager).toContain('return redactMcpServerRecordSecrets(saved)');
      expect(pluginManager).toContain('mcpServer: redactMcpServerRecordSecrets(saved)');
      expect(harness).toContain('redactMcpServerConfigSecrets');
    });
  });

  describe('Plugin, hook, Service, health-check, and ACP spawners never pass raw unfiltered process.env', () => {
    it('passes on real ACP, plugins, and daemon automation spawners', () => {
      const spawnFiles = collectSpawnEnvScanFiles();
      expect(spawnFiles.length).toBeGreaterThan(0);
      expect(findSpawnEnvViolations(spawnFiles)).toEqual([]);
    });

    it('rejects synthetic ACP spawners passing raw process.env or spreading ...process.env', () => {
      const synthetic = [
        {
          relPath: 'packages/acp/src/bad-direct.ts',
          content: `
            import { spawn } from 'node:child_process';
            export function run() {
              return spawn('agent', [], { env: process.env });
            }
          `,
        },
        {
          relPath: 'packages/acp/src/bad-spread.ts',
          content: `
            import { spawn } from 'node:child_process';
            export function run(extra: Record<string, string>) {
              return spawn('agent', [], { env: { ...process.env, ...extra } });
            }
          `,
        },
        {
          relPath: 'packages/acp/src/bad-indirect.ts',
          content: `
            import { spawn } from 'node:child_process';
            export function run() {
              const env = { ...process.env, FOO: '1' };
              return spawn('agent', [], { cwd: '/tmp', env });
            }
          `,
        },
        {
          relPath: 'packages/acp/src/bad-omitted.ts',
          content: `
            import { spawn } from 'node:child_process';
            export function run() {
              return spawn('agent', [], { cwd: '/tmp' });
            }
          `,
        },
        {
          relPath: 'packages/acp/src/bad-sanitizer-overrides-spread.ts',
          content: `
            import { spawn } from 'node:child_process';
            import { sanitizeSpawnEnv } from './discovery.js';
            export function run() {
              return spawn('agent', [], { env: sanitizeSpawnEnv(process.env, { ...process.env }) });
            }
          `,
        },
        {
          relPath: 'packages/acp/src/bad-sanitizer-overrides-var.ts',
          content: `
            import { spawn } from 'node:child_process';
            import { sanitizeSpawnEnv } from './discovery.js';
            export function run() {
              const raw = process.env;
              return spawn('agent', [], { env: sanitizeSpawnEnv(process.env, raw) });
            }
          `,
        },
        {
          relPath: 'packages/acp/src/safe-sanitized.ts',
          content: `
            import { spawn } from 'node:child_process';
            import { sanitizeSpawnEnv } from './discovery.js';
            export function run(extra: Record<string, string>) {
              return spawn('agent', [], { env: sanitizeSpawnEnv(process.env, extra) });
            }
          `,
        },
        {
          relPath: 'packages/acp/src/safe-minimal.ts',
          content: `
            import { spawn } from 'node:child_process';
            export function run() {
              return spawn('agent', [], { env: { PATH: '/usr/bin' } });
            }
          `,
        },
      ];

      const violations = findSpawnEnvViolations(synthetic);
      expect(violations).toHaveLength(6);
      expect(violations.map((v) => v.file)).toEqual([
        'packages/acp/src/bad-direct.ts',
        'packages/acp/src/bad-spread.ts',
        'packages/acp/src/bad-indirect.ts',
        'packages/acp/src/bad-omitted.ts',
        'packages/acp/src/bad-sanitizer-overrides-spread.ts',
        'packages/acp/src/bad-sanitizer-overrides-var.ts',
      ]);
    });
  });
});
