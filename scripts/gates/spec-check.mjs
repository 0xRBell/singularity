import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ALLOWED_STATUSES = new Set(['Draft', 'Ready', 'In Progress', 'Implemented', 'Superseded']);
const ACTIVE_STATUSES = new Set(['Ready', 'In Progress']);
const IGNORED_BASENAMES = new Set(['00-overview.md', 'ui-principles.md']);
const REQUIRED_HEADINGS = [
  '## 1. Non-Goals',
  '## 2. Invariants',
  '## 6. Ordered Milestones',
  '## 7. Verification',
];

/**
 * Replace lines inside fenced code blocks with empty lines while preserving line numbers.
 * @param {string} markdown
 * @returns {string[]}
 */
function stripFencedCodeBlocks(markdown) {
  const lines = markdown.split(/\r?\n/);
  const result = [];
  /** @type {{ char: string, length: number } | null} */
  let fence = null;

  for (const line of lines) {
    if (!fence) {
      const openMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
      if (openMatch) {
        const marker = openMatch[1];
        const rest = openMatch[2] ?? '';
        const char = marker[0];
        // Backtick info strings cannot contain backticks (that would be an inline code span).
        if (!(char === '`' && rest.includes('`'))) {
          fence = { char, length: marker.length };
          result.push('');
          continue;
        }
      }
      result.push(line);
    } else {
      const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (closeMatch && closeMatch[1][0] === fence.char && closeMatch[1].length >= fence.length) {
        fence = null;
      }
      result.push('');
    }
  }

  return result;
}

/**
 * Strip inline code spans (`...`, ``...``) from a single line.
 * @param {string} line
 * @returns {string}
 */
function stripInlineCodeSpans(line) {
  return line.replace(/(`+)([^\n]*?)\1/g, ' ');
}

/**
 * Check whether a design markdown file path should be ignored by spec validation.
 * @param {string} filePath
 * @param {string} [designsDir]
 * @returns {boolean}
 */
function isIgnoredSpecPath(filePath, designsDir) {
  const resolvedFile = path.resolve(filePath);
  const normalized = resolvedFile.split(path.sep).join('/');
  const basename = path.posix.basename(normalized);
  if (IGNORED_BASENAMES.has(basename)) {
    return true;
  }

  if (designsDir) {
    const resolvedDesignsDir = path.resolve(designsDir);
    const relFromDesigns = path
      .relative(resolvedDesignsDir, resolvedFile)
      .split(path.sep)
      .join('/');
    if (relFromDesigns && !relFromDesigns.startsWith('../') && relFromDesigns !== '..') {
      return relFromDesigns === 'archive' || relFromDesigns.startsWith('archive/');
    }
  }

  return normalized.includes('/designs/archive/');
}

/**
 * Validate a single spec file's markdown content.
 * @param {string} content
 * @param {string} filePath
 * @param {{ strictAll?: boolean }} [options]
 * @returns {{ filePath: string, status: string | null, errors: string[] }}
 */
export function checkSpecContent(content, filePath, options = {}) {
  const { strictAll = false } = options;
  const errors = [];
  const lines = stripFencedCodeBlocks(content);
  const strippedText = lines.join('\n');

  const statusMatch = strippedText.match(/^\*\*Status:\*\*\s*(.+?)\s*$/m);
  const status = statusMatch ? statusMatch[1].trim() : null;

  if (!status) {
    errors.push('Missing "**Status:** <value>" line.');
  } else if (!ALLOWED_STATUSES.has(status)) {
    errors.push(
      `Invalid "**Status:** ${status}" (expected one of: ${Array.from(ALLOWED_STATUSES).join(', ')}).`,
    );
  }

  const shouldStrictCheck = strictAll || (status !== null && ACTIVE_STATUSES.has(status));
  if (shouldStrictCheck) {
    const headings = lines.filter((line) => /^##\s+/.test(line)).map((line) => line.trim());
    for (const required of REQUIRED_HEADINGS) {
      const needle = required.toLowerCase();
      if (!headings.some((heading) => heading.toLowerCase().includes(needle))) {
        errors.push(`Missing required section heading matching "${required}".`);
      }
    }

    const tbdLines = [];
    for (let index = 0; index < lines.length; index += 1) {
      const cleanedLine = stripInlineCodeSpans(lines[index]);
      if (/\bTBD\b/.test(cleanedLine)) {
        tbdLines.push(index + 1);
      }
    }
    if (tbdLines.length > 0) {
      errors.push(
        `Contains bare "TBD" marker outside code blocks/spans on line(s): ${tbdLines.join(', ')}.`,
      );
    }
  }

  return { filePath, status, errors };
}

/**
 * Validate specs in a designs directory or an explicit list of files.
 * @param {{ dir?: string, files?: string[], strictAll?: boolean }} [options]
 * @returns {{
 *   ok: boolean,
 *   checkedFiles: Array<{ filePath: string, status: string | null, errors: string[] }>,
 *   activeSpecs: string[],
 *   errors: Array<{ filePath: string, message: string }>
 * }}
 */
export function checkDesignsDir(options = {}) {
  const designsDir = path.resolve(options.dir ?? path.join(process.cwd(), 'designs'));
  const strictAll = Boolean(options.strictAll);
  const explicitFiles = options.files ?? [];

  /** @type {string[]} */
  let targetFiles;
  if (explicitFiles.length > 0) {
    targetFiles = explicitFiles
      .map((file) => path.resolve(file))
      .filter((file) => !isIgnoredSpecPath(file, designsDir));
  } else {
    if (!fs.existsSync(designsDir)) {
      return {
        ok: false,
        checkedFiles: [],
        activeSpecs: [],
        errors: [{ filePath: designsDir, message: `Designs directory not found: ${designsDir}` }],
      };
    }

    targetFiles = fs
      .readdirSync(designsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .map((entry) => path.join(designsDir, entry.name))
      .filter((file) => !isIgnoredSpecPath(file, designsDir))
      .sort();
  }

  const checkedFiles = [];
  const activeSpecs = [];
  const errors = [];

  for (const filePath of targetFiles) {
    if (!fs.existsSync(filePath)) {
      const message = `Spec file not found: ${filePath}`;
      checkedFiles.push({ filePath, status: null, errors: [message] });
      errors.push({ filePath, message });
      continue;
    }

    const content = fs.readFileSync(filePath, 'utf8');
    const result = checkSpecContent(content, filePath, { strictAll });
    checkedFiles.push(result);

    if (result.status !== null && ACTIVE_STATUSES.has(result.status)) {
      activeSpecs.push(filePath);
    }
    for (const message of result.errors) {
      errors.push({ filePath, message });
    }
  }

  return {
    ok: errors.length === 0,
    checkedFiles,
    activeSpecs,
    errors,
  };
}

function parseCliArgs(argv) {
  let dir;
  let strictAll = false;
  const files = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--strict-all') {
      strictAll = true;
    } else if (arg === '--dir') {
      dir = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--dir=')) {
      dir = arg.slice('--dir='.length);
    } else if (arg === '--help' || arg === '-h') {
      return { help: true, dir, strictAll, files };
    } else {
      files.push(arg);
    }
  }

  return { help: false, dir, strictAll, files };
}

function isMainModule() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMainModule()) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      'Usage: node scripts/gates/spec-check.mjs [--dir <designsDir>] [--strict-all] [file...]',
    );
    process.exit(0);
  }

  const result = checkDesignsDir({
    dir: args.dir,
    files: args.files,
    strictAll: args.strictAll,
  });

  if (!result.ok) {
    for (const err of result.errors) {
      const rel = path.relative(process.cwd(), err.filePath) || err.filePath;
      console.error(`[gate:spec] ${rel}: ${err.message}`);
    }
    process.exit(1);
  }

  process.exit(0);
}
