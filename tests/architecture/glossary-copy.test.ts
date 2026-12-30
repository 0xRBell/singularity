import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseForESLint as parseSvelte } from 'svelte-eslint-parser';
import { parser as tsParser } from 'typescript-eslint';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const IGNORED_DIRS = new Set(['node_modules', 'dist', 'out', 'build']);

export interface BannedGlossaryTerm {
  label: string;
  canonical: string;
  pattern: RegExp;
}

export const BANNED_UI_GLOSSARY_TERMS: readonly BannedGlossaryTerm[] = [
  { label: 'Code Session(s)', canonical: 'Agent(s)', pattern: /\bcode\s+sessions?\b/i },
  { label: 'Direct Message(s)', canonical: 'Direct Chat(s)', pattern: /\bdirect\s+messages?\b/i },
  { label: 'Todo list(s)', canonical: 'Checklist(s)', pattern: /\btodo\s+lists?\b/i },
  {
    label: 'Permission mode(s)',
    canonical: 'Autonomy Policy',
    pattern: /\bpermission\s+modes?\b/i,
  },
];

const USER_FACING_ATTRIBUTES = new Set([
  'title',
  'aria-label',
  'aria-description',
  'placeholder',
  'alt',
]);

interface AstNode {
  type: string;
  loc?: { start: { line: number; column: number } };
  [key: string]: unknown;
}

export interface GlossaryViolation {
  file: string;
  line: number;
  term: string;
  canonical: string;
  snippet: string;
}

function toPosix(filePath: string): string {
  return filePath.split(path.sep).join('/');
}

function collectSvelteFiles(absDir: string): Array<{ relPath: string; content: string }> {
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
      } else if (entry.isFile() && entry.name.endsWith('.svelte')) {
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

function checkTextForBannedTerms(
  file: string,
  line: number,
  text: string,
  violations: GlossaryViolation[],
): void {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return;

  for (const term of BANNED_UI_GLOSSARY_TERMS) {
    if (term.pattern.test(normalized)) {
      violations.push({
        file,
        line,
        term: term.label,
        canonical: term.canonical,
        snippet: normalized.slice(0, 120),
      });
    }
  }
}

function walkExpressionStrings(node: unknown, onText: (text: string, line: number) => void): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkExpressionStrings(item, onText);
    return;
  }
  const astNode = node as AstNode;
  const line = astNode.loc?.start.line ?? 1;

  if (astNode.type === 'Literal' && typeof astNode.value === 'string') {
    onText(astNode.value, line);
    return;
  }
  if (astNode.type === 'TemplateElement') {
    const val = astNode.value as { cooked?: string; raw?: string } | undefined;
    const text = val?.cooked ?? val?.raw ?? '';
    if (text) onText(text, line);
    return;
  }

  for (const [key, value] of Object.entries(astNode)) {
    if (key === 'parent' || key === 'loc' || key === 'range' || key === 'tokens') continue;
    if (value && typeof value === 'object') {
      walkExpressionStrings(value, onText);
    }
  }
}

function walkSvelteTemplate(node: unknown, file: string, violations: GlossaryViolation[]): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkSvelteTemplate(item, file, violations);
    return;
  }

  const astNode = node as AstNode;
  const type = astNode.type;

  // Skip <script>, <style>, and HTML comments completely
  if (
    type === 'SvelteScriptElement' ||
    type === 'SvelteStyleElement' ||
    type === 'SvelteHTMLComment'
  ) {
    return;
  }

  if (type === 'SvelteText') {
    if (typeof astNode.value === 'string') {
      checkTextForBannedTerms(file, astNode.loc?.start.line ?? 1, astNode.value, violations);
    }
    return;
  }

  if (type === 'SvelteAttribute') {
    const keyNode = astNode.key as AstNode | undefined;
    const attrName = typeof keyNode?.name === 'string' ? keyNode.name.toLowerCase() : '';
    if (!USER_FACING_ATTRIBUTES.has(attrName)) {
      return;
    }

    const values = Array.isArray(astNode.value) ? (astNode.value as AstNode[]) : [];
    for (const part of values) {
      if (part.type === 'SvelteLiteral' && typeof part.value === 'string') {
        checkTextForBannedTerms(file, part.loc?.start.line ?? 1, part.value, violations);
      } else if (part.type === 'SvelteMustacheTag') {
        walkExpressionStrings(part.expression, (text, line) => {
          checkTextForBannedTerms(file, line, text, violations);
        });
      }
    }
    return;
  }

  // Rendered template text mustache expression (SvelteAttribute returns early above)
  if (type === 'SvelteMustacheTag') {
    walkExpressionStrings(astNode.expression, (text, line) => {
      checkTextForBannedTerms(file, line, text, violations);
    });
    return;
  }

  for (const [key, value] of Object.entries(astNode)) {
    if (
      key === 'parent' ||
      key === 'loc' ||
      key === 'range' ||
      key === 'tokens' ||
      key === 'expression' ||
      key === 'context' ||
      key === 'key'
    ) {
      continue;
    }
    if (value && typeof value === 'object') {
      walkSvelteTemplate(value, file, violations);
    }
  }
}

const BANNED_PREFILTER_RE =
  /\b(?:code\s+sessions?|direct\s+messages?|todo\s+lists?|permission\s+modes?)\b/i;

function blankSvelteScriptAndStyleBodies(content: string): string {
  return content
    .replace(
      /(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi,
      (_match, open: string, body: string, close: string) =>
        `${open}${body.replace(/[^\n]/g, '')}${close}`,
    )
    .replace(
      /(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi,
      (_match, open: string, body: string, close: string) =>
        `${open}${body.replace(/[^\n]/g, '')}${close}`,
    );
}

export function findGlossaryCopyViolations(
  files: Array<{ relPath: string; content: string }>,
): GlossaryViolation[] {
  const violations: GlossaryViolation[] = [];

  for (const file of files) {
    const templateContent = blankSvelteScriptAndStyleBodies(file.content);
    if (!BANNED_PREFILTER_RE.test(templateContent)) continue;
    const parsed = parseSvelte(templateContent, {
      parser: tsParser,
      svelteConfig: {
        compilerOptions: {
          runes: true,
        },
      },
    });
    walkSvelteTemplate(parsed.ast, file.relPath, violations);
  }

  return violations;
}

describe('GLOSSARY.md canonical UI copy hygiene', () => {
  it('passes on all real apps/web/src/**/*.svelte files', () => {
    const svelteFiles = collectSvelteFiles(path.join(REPO_ROOT, 'apps/web/src'));
    expect(svelteFiles.length).toBeGreaterThan(0);
    expect(findGlossaryCopyViolations(svelteFiles)).toEqual([]);
  });

  it('rejects synthetic Svelte markup containing banned GLOSSARY.md UI labels', () => {
    const synthetic = [
      {
        relPath: 'apps/web/src/lib/components/BadText.svelte',
        content: `
          <script lang="ts">
            const codeSession = { id: 'cs_1' };
          </script>
          <section data-testid="code-session-card">
            <h2>Active Code Session</h2>
            <p>Track your Todo list below.</p>
            <button type="button" title="Open Direct Message" aria-label="Change Permission mode">
              {codeSession.id}
            </button>
          </section>
        `,
      },
      {
        relPath: 'apps/web/src/lib/components/BadAttrExpr.svelte',
        content: `
          <script lang="ts">
            let { open = false }: { open?: boolean } = $props();
          </script>
          <button type="button" title={open ? 'Hide Code Sessions' : 'Show Code Sessions'}>
            Toggle
          </button>
        `,
      },
    ];

    const violations = findGlossaryCopyViolations(synthetic);
    expect(violations.map((v) => v.term)).toEqual([
      'Code Session(s)',
      'Todo list(s)',
      'Direct Message(s)',
      'Permission mode(s)',
      'Code Session(s)',
      'Code Session(s)',
    ]);
  });

  it('accepts canonical GLOSSARY.md labels, HTML comments, script identifiers, and data-testid attributes', () => {
    const synthetic = [
      {
        relPath: 'apps/web/src/lib/components/Good.svelte',
        content: `
          <script lang="ts">
            // Internal Code Session identifier in script is allowed
            let { codeSessionTitle = 'Agent' }: { codeSessionTitle?: string } = $props();
          </script>
          <!-- HTML comment mentioning Code Session is ignored -->
          <section data-testid="code-session-panel">
            <h2>{codeSessionTitle}</h2>
            <p>Checklist progress for this Direct Chat</p>
            <input placeholder="Configure Autonomy Policy" aria-label="Agent Checklist" />
          </section>
        `,
      },
    ];

    expect(findGlossaryCopyViolations(synthetic)).toEqual([]);
  });
});
