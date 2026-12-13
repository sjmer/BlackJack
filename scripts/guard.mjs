import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const IGNORED_DIRS = new Set([
  '.git',
  '.pnpm-store',
  '.artifacts',
  'node_modules',
  'dist',
]);

const IGNORED_FILES = new Set([
  'HANDOFF.md',
  '.npmrc',
  '.deploy.local.json',
  'pnpm-lock.yaml',
  'start.local.cmd',
]);

const TEXT_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.css',
  '.html',
  '.md',
  '.json',
  '.yml',
  '.yaml',
  '.cmd',
]);

const LOCAL_PATH_PATTERNS = [
  { label: 'Windows drive path', regex: /\b[A-Za-z]:\\/ },
  { label: 'macOS home path', regex: /\/Users\/[A-Za-z0-9._-]+\// },
  { label: 'Linux home path', regex: /\/home\/[A-Za-z0-9._-]+\// },
];

const UI_PARENS_CLUTTER = /（[^）]{4,}）/;

const errors = [];

function walk(dir) {
  const files = [];

  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);

    if (stat.isDirectory()) {
      if (!IGNORED_DIRS.has(entry)) {
        files.push(...walk(full));
      }
      continue;
    }

    if (IGNORED_FILES.has(entry)) {
      continue;
    }

    if (TEXT_EXTENSIONS.has(extname(entry).toLowerCase())) {
      files.push(full);
    }
  }

  return files;
}

function checkStartCmd() {
  const cmdPath = join(ROOT, 'start.cmd');
  if (!existsSync(cmdPath)) {
    return;
  }

  const raw = readFileSync(cmdPath);

  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] > 0x7f) {
      errors.push(`start.cmd contains non-ASCII byte 0x${raw[i].toString(16)} at offset ${i}`);
      break;
    }
  }

  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === 0x0a && (i === 0 || raw[i - 1] !== 0x0d)) {
      errors.push('start.cmd contains LF-only line ending; must use CRLF for cmd.exe');
      break;
    }
  }
}

function checkPrivacyLeaks(files) {
  for (const file of files) {
    const rel = relative(ROOT, file).replace(/\\/g, '/');
    const content = readFileSync(file, 'utf8');
    const lines = content.split(/\r?\n/);

    lines.forEach((line, index) => {
      for (const { label, regex } of LOCAL_PATH_PATTERNS) {
        if (regex.test(line)) {
          errors.push(`${rel}:${index + 1} leaks ${label}: ${line.trim()}`);
        }
      }
    });
  }
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '))
    .replace(/^\s*\/\/.*$/gm, '');
}

function checkUiParentheticalClutter(files) {
  for (const file of files) {
    const rel = relative(ROOT, file).replace(/\\/g, '/');
    if (
      !rel.startsWith('packages/client/src/components/') ||
      !rel.endsWith('.tsx') ||
      rel.endsWith('RulesDialog.tsx') ||
      rel.endsWith('.test.tsx')
    ) {
      continue;
    }

    const stripped = stripComments(readFileSync(file, 'utf8'));
    const lines = stripped.split(/\r?\n/);

    lines.forEach((line, index) => {
      const match = line.match(UI_PARENS_CLUTTER);
      if (match) {
        errors.push(
          `${rel}:${index + 1} has verbose parenthetical UI copy "${match[0]}" (move rule explanations into RulesDialog)`,
        );
      }
    });
  }
}

const files = walk(ROOT);
checkStartCmd();
checkPrivacyLeaks(files);
checkUiParentheticalClutter(files);

if (errors.length > 0) {
  console.error('Guard checks failed:');
  for (const message of errors) {
    console.error(`  - ${message}`);
  }
  process.exit(1);
}

console.log(`Guard checks passed (${files.length} files scanned).`);
