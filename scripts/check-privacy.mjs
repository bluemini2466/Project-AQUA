#!/usr/bin/env node
/**
 * Project AQUA — Privacy & Partition Guard (PUBLIC / PRIVATE / LOCAL)
 *
 * Zero hardcoded private strings: safe to store in PUBLIC repositories.
 * Supports:
 *   --mode=public-audit|build-audit|package-audit|pre-commit
 *   --pack-dir=<path>     Unpacked package directory for package-audit (default: release/win-unpacked)
 *   --staged              Read staged paths & index blobs via Git Index
 *   --file=<path>         Explicit target file (repeatable; safe with spaces)
 *   --files=<p1,p2>       Comma-separated target files
 *   --root=<path>         Override project root (defaults to repository root)
 *   --keywords=<k1,k2>    Additional sensitive keywords
 *   --scan-build / --no-scan-build
 *   --include-docs
 *   --json
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');

const IGNORED_DIRS = new Set(['node_modules', '.venv', '.git', '.idea', '.vscode']);

const AUDIT_DOCS = new Set([
  'V02_PRIVACY_AUDIT.md',
  'V02_BACKUP_REPORT.md',
  'V02_PRIVACY_GUARD_DESIGN.md',
  'V02_M1_FINAL_REVIEW.md',
  'V02_M1_PATCH_REPORT.md',
  'V02_M2_SECURITY_FIX_REPORT.md',
]);

const TEXT_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.map',
  '.json', '.yml', '.yaml', '.toml', '.md', '.txt',
  '.html', '.css', '.scss', '.py', '.sh', '.ps1', '.bat', '.svg',
]);

const TEXT_BASENAMES = new Set([
  '.gitignore', '.gitattributes', '.editorconfig',
  '.npmrc', '.yarnrc', '.yarnrc.yml', '.prettierrc', '.eslintrc',
  'pre-commit', 'commit-msg', 'Dockerfile', 'Makefile',
]);

const KNOWN_BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.bmp',
  '.mp4', '.webm', '.mov', '.avi', '.mkv',
  '.mp3', '.wav', '.ogg', '.flac',
  '.woff', '.woff2', '.ttf', '.eot',
  '.zip', '.tar', '.gz', '.7z', '.exe', '.dll', '.node', '.asar',
]);

const FORBIDDEN_BUILD_EXTENSIONS = new Set([
  '.key', '.pem', '.p12', '.pfx', '.db', '.sqlite', '.sqlite3', '.mp4', '.webm', '.enc',
]);

const LOCAL_SENSITIVE_PATH_PATTERNS = [
  /(^|\/)aqua-data(\/|$)/i,
  /(^|\/)vault\.enc$/i,
  /\.enc$/i,
  /\.corrupt\.[^/]+$/i,
  /(^|\/)commit-journal\.json$/i,
  /^staging(\/|$)/i,
  /(^|\/)(aqua-data|local)\/(?:.+\/)?staging(\/|$)/i,
  /(^|\/)staging\/(?:\.import-lock\.json|commit-journal\.json|import-[^/]+|backup-[^/]+)/i,
];

const FORBIDDEN_PUBLIC_PATH_PATTERNS = [
  /^assets\/private\//i,
  /(^|\/)private(\/|$)/i,
  /^docs\/internal\//i,
  /(^|\/)local(\/|$)/i,
  /^config\/private\.local\.json$/i,
  /^config\/.*\.local\.json$/i,
  /^config\/private(?!\.local\.example\.json$).*\.json$/i,
  /^\.env($|\.(?!example$).*)/i,
  /^\.npmrc$/i,
  /\.(pem|key|p12|pfx|db|sqlite|sqlite3|enc)$/i,
  /^logs\//i,
  /^tmp\//i,
  ...LOCAL_SENSITIVE_PATH_PATTERNS,
];

const ALLOWED_PROD_ELECTRON_FILES = new Set([
  'appMain.js',
  'atomicFile.js',
  'characterImporter.js',
  'characterRegistry.js',
  'imageInspector.js',
  'main.js',
  'preload.js',
  'secretsStore.js',
  'security.js',
  'settingsStore.js',
  'zipReader.js',
  'zones.js',
]);

const FORBIDDEN_BUILD_DEVHOOK_FILES = new Set([
  'dist-electron/devHooks.js',
  'dist-electron/devHooks.d.ts',
  'dist-electron/devHooks.js.map',
  'dist-electron/main.dev.js',
  'dist-electron/main.dev.d.ts',
  'dist-electron/main.dev.js.map',
]);

const FORBIDDEN_BUILD_DEVHOOK_SYMBOLS = [
  'devHooks',
  'main.dev',
  'AQUA_SECURITY_PROBE',
  'AQUA_EXTRA_SECURITY_PROBES',
  'AQUA_ENABLE_TEST_HOOKS',
  'AQUA_CAPTURE_DIR',
  'AQUA_RECORD_PHASE5_DIR',
  'AQUA_M33_PROBE',
  'setDisplayMediaRequestHandler',
];

const ASCII_STOPWORDS = new Set([
  'main', 'test', 'demo', 'true', 'false', 'null', 'json', 'text',
  'aqua', 'ready', 'default', 'public', 'local', 'private', 'phase', 'stage',
]);

const GENERIC_PRIVATE_REF_RULES = [
  { id: 'private-asset-path', label: 'Private character asset path reference', regex: /private\/characters\//g, severity: 'error' },
  { id: 'assets-private-path', label: 'Legacy assets/private path reference', regex: /assets\/private\//g, severity: 'error' },
  { id: 'ref-filename', label: 'Private reference image filename', regex: /\bref0[1-9]_[a-z0-9_]+\.(jpg|png|webp)\b/gi, severity: 'error' },
  { id: 'private-config-ref', label: 'Private local config filename reference', regex: /private\.local\.json/g, severity: 'info' },
];

const SECRET_RULES = [
  {
    id: 'openai-key',
    label: 'Potential OpenAI/Anthropic API key',
    regex: /(?<![A-Za-z0-9_-])sk-(?:proj-|svcacct-|ant-api\d{2}-)?(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
    severity: 'error',
  },
  {
    id: 'github-token',
    label: 'Potential GitHub Personal Access Token',
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
    severity: 'error',
  },
  {
    id: 'google-api-key',
    label: 'Potential Google API key',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    severity: 'error',
  },
  {
    id: 'aws-access-key',
    label: 'Potential AWS Access Key ID',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    severity: 'error',
  },
  {
    id: 'slack-token',
    label: 'Potential Slack API token',
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    severity: 'error',
  },
  {
    id: 'npm-auth-token',
    label: 'Potential npm authentication token',
    regex: /_authToken\s*=\s*(?!\$\{)[^\s"'`]{8,}|\bnpm_[A-Za-z0-9]{20,}\b/g,
    severity: 'error',
  },
  {
    id: 'private-key-block',
    label: 'Private key block header',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
    severity: 'error',
  },
  {
    id: 'bearer-token',
    label: 'Hardcoded Bearer token',
    regex: /Authorization["']?\s*[:=]\s*["']Bearer\s+(?!\$\{)[A-Za-z0-9._-]{16,}/gi,
    severity: 'error',
  },
  {
    id: 'env-secret-assign',
    label: 'Hardcoded secret/API key assignment',
    regex: /\b(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|AWS_SECRET_ACCESS_KEY|GITHUB_TOKEN|SLACK_TOKEN)\s*[:=]\s*["']?(?![\s$<{])(?=[A-Za-z0-9._/+=-]*\d)[A-Za-z0-9._/+=-]{16,}["']?/g,
    severity: 'error',
  },
];

function parseArgs(argv) {
  const opts = {
    root: DEFAULT_ROOT,
    mode: 'public-audit',
    packDir: null,
    staged: false,
    scanBuild: true,
    includeDocs: false,
    json: false,
    keywords: [],
    files: [],
  };

  for (const arg of argv) {
    if (arg.startsWith('--root=')) {
      opts.root = path.resolve(arg.slice('--root='.length));
    } else if (arg.startsWith('--mode=')) {
      opts.mode = arg.slice('--mode='.length);
    } else if (arg.startsWith('--pack-dir=')) {
      opts.packDir = path.resolve(arg.slice('--pack-dir='.length));
    } else if (arg === '--staged') {
      opts.staged = true;
    } else if (arg === '--scan-build') {
      opts.scanBuild = true;
    } else if (arg === '--no-scan-build') {
      opts.scanBuild = false;
    } else if (arg === '--include-docs') {
      opts.includeDocs = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg.startsWith('--keywords=')) {
      const raw = arg.slice('--keywords='.length);
      opts.keywords.push(...raw.split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg.startsWith('--file=')) {
      const f = arg.slice('--file='.length).trim();
      if (f) opts.files.push(f);
    } else if (arg.startsWith('--files=')) {
      const raw = arg.slice('--files='.length);
      opts.files.push(...raw.split(',').map((s) => s.trim()).filter(Boolean));
    }
  }
  return opts;
}

function toPosixRel(rootDir, absPath) {
  return path.relative(rootDir, absPath).replace(/\\/g, '/');
}

function isLocalSensitiveRelPath(relPath) {
  return (
    /^config\/.*\.local\.json$/i.test(relPath) ||
    /^(local|logs|tmp)\//i.test(relPath) ||
    /\.(db|sqlite|sqlite3)$/i.test(relPath) ||
    /^\.env($|\.(?!example$).*)/i.test(relPath) ||
    /^\.npmrc$/i.test(relPath) ||
    LOCAL_SENSITIVE_PATH_PATTERNS.some((rx) => rx.test(relPath))
  );
}

function classifyZone(relPath) {
  if (/^(dist|dist-electron|release)\//i.test(relPath)) return 'BUILD';
  if (/^(assets\/private|private|docs\/internal)\//i.test(relPath)) return 'PRIVATE';
  if (/(^|\/)private\//i.test(relPath)) return 'PRIVATE';
  if (AUDIT_DOCS.has(relPath)) return 'AUDIT_DOC';
  if (/^config\/private\.local\.json$/i.test(relPath)) return 'PRIVATE';
  if (/^config\/private\.(?!local\.example\.json$).+\.json$/i.test(relPath)) return 'PRIVATE';
  if (/^config\/privacy-keywords\.local\.json$/i.test(relPath)) return 'PRIVATE';
  if (isLocalSensitiveRelPath(relPath)) return 'LOCAL';
  return 'PUBLIC';
}

function readJsonStrict(rootDir, absPath, findings) {
  if (!fs.existsSync(absPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(absPath, 'utf-8'));
  } catch (err) {
    findings.push({
      severity: 'error',
      category: 'corrupted-private-config',
      file: toPosixRel(rootDir, absPath),
      line: 0,
      rule: 'json-parse-error',
      detail: `Private JSON exists but failed to parse: ${err instanceof Error ? err.message : String(err)}`,
    });
    return null;
  }
}

function walkFiles(dirPath, out = [], extraIgnoredDirs = null) {
  if (!fs.existsSync(dirPath)) return out;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    if (extraIgnoredDirs && extraIgnoredDirs.has(entry.name)) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out, extraIgnoredDirs);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function isValidDynamicKeyword(term) {
  if (!term || typeof term !== 'string') return false;
  const clean = term.trim();
  if (clean.length < 2) return false;
  const isPureAscii = /^[A-Za-z0-9._ -]+$/.test(clean);
  if (isPureAscii) {
    if (clean.length < 4) return false;
    if (ASCII_STOPWORDS.has(clean.toLowerCase())) return false;
  }
  return true;
}

function deriveDynamicKeywords(rootDir, extraKeywords, findings) {
  const kwMap = new Map();
  const addKw = (term, source, bypassStopword = false) => {
    if (!term || typeof term !== 'string') return;
    const clean = term.trim();
    if (!bypassStopword && !isValidDynamicKeyword(clean)) return;
    if (clean.length < 2) return;
    const lower = clean.toLowerCase();
    if (!kwMap.has(lower)) {
      kwMap.set(lower, { raw: clean, source });
    }
  };

  for (const term of extraKeywords) addKw(term, 'cli:--keywords', true);

  const envKw = process.env.AQUA_PRIVATE_KEYWORDS;
  if (envKw) {
    for (const term of envKw.split(',')) addKw(term, 'env:AQUA_PRIVATE_KEYWORDS', true);
  }

  const privateConfigCandidates = [
    path.join(rootDir, 'config', 'private.local.json'),
    path.join(rootDir, 'private', 'config', 'private.manifest.json'),
    path.join(rootDir, 'config', 'privacy-keywords.local.json'),
  ];
  for (const cfgPath of privateConfigCandidates) {
    const cfg = readJsonStrict(rootDir, cfgPath, findings);
    if (!cfg) continue;
    const rel = toPosixRel(rootDir, cfgPath);
    if (typeof cfg.welcomeMessage === 'string') addKw(cfg.welcomeMessage, rel);
    if (Array.isArray(cfg.keywords)) {
      for (const kw of cfg.keywords) addKw(kw, rel);
    }
    if (cfg.characterOverrides && typeof cfg.characterOverrides === 'object') {
      for (const [charId, ov] of Object.entries(cfg.characterOverrides)) {
        addKw(charId, rel);
        if (ov && typeof ov.portraitPath === 'string') addKw(ov.portraitPath, rel);
      }
    }
  }

  for (const rootRel of ['assets/private', 'private/characters']) {
    const abs = path.join(rootDir, rootRel);
    for (const f of walkFiles(abs)) {
      const base = path.basename(f);
      if (base !== 'asset_manifest.json' && base !== 'character.json') continue;
      const data = readJsonStrict(rootDir, f, findings);
      if (!data) continue;
      const rel = toPosixRel(rootDir, f);
      if (typeof data.characterId === 'string') addKw(data.characterId, rel);
      if (typeof data.id === 'string') addKw(data.id, rel);
      if (typeof data.name === 'string') addKw(data.name, rel);
      if (typeof data.displayName === 'string') addKw(data.displayName, rel);
      if (typeof data.welcomeMessage === 'string') addKw(data.welcomeMessage, rel);
      if (Array.isArray(data.aliases)) {
        for (const a of data.aliases) addKw(a, rel);
      }
      if (data.references && typeof data.references === 'object') {
        for (const refVal of Object.values(data.references)) {
          if (refVal && typeof refVal === 'object' && typeof refVal.file === 'string') {
            addKw(path.basename(refVal.file), rel);
          } else if (typeof refVal === 'string') {
            addKw(path.basename(refVal), rel);
          }
        }
      }
    }
  }

  return kwMap;
}

function collectPrivateBinaryHashes(rootDir) {
  const hashes = new Map();
  for (const rootRel of ['assets/private', 'private']) {
    const abs = path.join(rootDir, rootRel);
    for (const f of walkFiles(abs)) {
      const ext = path.extname(f).toLowerCase();
      if (KNOWN_BINARY_EXTENSIONS.has(ext)) {
        const digest = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
        hashes.set(digest, toPosixRel(rootDir, f));
      }
    }
  }
  return hashes;
}

function isTextBuffer(relPath, buf) {
  const base = path.basename(relPath);
  const ext = path.extname(relPath).toLowerCase();
  if (KNOWN_BINARY_EXTENSIONS.has(ext)) return false;
  if (TEXT_EXTENSIONS.has(ext) || TEXT_BASENAMES.has(base)) return true;
  if (/^\.env(\.|$)/i.test(base) || /^\.(npmrc|yarnrc)/i.test(base)) return true;
  const sample = buf.subarray(0, 8192);
  return !sample.includes(0);
}

function scanTextContent(relPath, content, dynamicKeywords, zone) {
  const findings = [];
  const lines = content.split(/\r?\n/);
  const isBuild = zone === 'BUILD';
  const isSelf = relPath === 'scripts/check-privacy.mjs';

  // 1. Case-insensitive dynamic private keywords
  for (const [kwLower, { raw, source }] of dynamicKeywords.entries()) {
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(kwLower)) {
        findings.push({
          severity: 'error',
          category: isBuild ? 'build-keyword-leak' : 'public-keyword-leak',
          file: relPath,
          line: i + 1,
          rule: `keyword:${raw}`,
          detail: `Matched sensitive keyword (case-insensitive) derived from ${source}`,
        });
        if (isBuild) break;
      }
    }
  }

  // 2. Generic private path & reference rules
  for (const rule of GENERIC_PRIVATE_REF_RULES) {
    const allowConfigLoaderInfo =
      relPath === '.gitignore' ||
      isSelf ||
      (rule.id === 'private-config-ref' &&
        (relPath === 'electron/zones.ts' ||
          relPath === 'dist-electron/zones.js' ||
          relPath === 'V02_PRIVACY_AUDIT.md'));

    for (let i = 0; i < lines.length; i++) {
      rule.regex.lastIndex = 0;
      if (rule.regex.test(lines[i])) {
        findings.push({
          severity: allowConfigLoaderInfo ? 'info' : rule.severity,
          category: isBuild ? 'build-path-leak' : 'public-path-ref',
          file: relPath,
          line: i + 1,
          rule: rule.id,
          detail: rule.label,
        });
        if (isBuild) break;
      }
    }
  }

  // 3. Generic secret/token patterns
  for (const rule of SECRET_RULES) {
    for (let i = 0; i < lines.length; i++) {
      rule.regex.lastIndex = 0;
      if (rule.regex.test(lines[i])) {
        findings.push({
          severity: rule.severity,
          category: 'secret-leak',
          file: relPath,
          line: i + 1,
          rule: rule.id,
          detail: rule.label,
        });
        if (isBuild) break;
      }
    }
  }

  // 4. Production BUILD-only check: forbid devHooks/probe symbols across JS/CSS/HTML/JSON/map
  if (isBuild && !/\.svg$/i.test(relPath)) {
    for (const sym of FORBIDDEN_BUILD_DEVHOOK_SYMBOLS) {
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].includes(sym)) {
          findings.push({
            severity: 'error',
            category: 'build-devhook-leak',
            file: relPath,
            line: i + 1,
            rule: `forbidden-build-symbol:${sym}`,
            detail: `Development test/capture hook symbol '${sym}' leaked into production build output`,
          });
          break;
        }
      }
    }
  }

  return findings;
}

function escapeRegExpChar(ch) {
  return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function compileGitignoreGlobToRegexSource(pattern) {
  let out = '';
  let i = 0;
  while (i < pattern.length) {
    if (pattern[i] === '*' && pattern[i + 1] === '*') {
      if (pattern[i + 2] === '/') {
        out += '(?:.*/)?';
        i += 3;
      } else {
        out += '.*';
        i += 2;
      }
      continue;
    }
    if (pattern[i] === '*') {
      out += '[^/]*';
      i += 1;
      continue;
    }
    if (pattern[i] === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }
    if (pattern[i] === '\\' && i + 1 < pattern.length) {
      out += escapeRegExpChar(pattern[i + 1]);
      i += 2;
      continue;
    }
    out += escapeRegExpChar(pattern[i]);
    i += 1;
  }
  return out;
}

function stripUnescapedTrailingSpaces(line) {
  let end = line.length;
  while (end > 0 && line[end - 1] === ' ') {
    let slashes = 0;
    let k = end - 2;
    while (k >= 0 && line[k] === '\\') {
      slashes += 1;
      k -= 1;
    }
    if (slashes % 2 === 1) break;
    end -= 1;
  }
  return line.slice(0, end);
}

function parseGitignoreRules(content) {
  const rules = [];
  const rawLines = content.split(/\r?\n/);

  for (let idx = 0; idx < rawLines.length; idx++) {
    let raw = rawLines[idx].replace(/\r$/, '');
    if (raw.trim().length === 0) continue;
    if (raw.startsWith('#')) continue;

    raw = stripUnescapedTrailingSpaces(raw);
    if (raw.length === 0) continue;

    let negated = false;
    if (raw.startsWith('!')) {
      negated = true;
      raw = raw.slice(1);
    } else if (raw.startsWith('\\#') || raw.startsWith('\\!')) {
      raw = raw.slice(1);
    }
    if (raw.length === 0) continue;

    let dirOnly = false;
    if (raw.endsWith('/') && !raw.endsWith('\\/')) {
      dirOnly = true;
      raw = raw.slice(0, -1);
    }
    if (raw.length === 0) continue;

    const hasLeadingSlash = raw.startsWith('/');
    if (hasLeadingSlash) {
      raw = raw.slice(1);
    }
    if (raw.length === 0) continue;

    const anchored = hasLeadingSlash || raw.includes('/');
    const regexSrc = compileGitignoreGlobToRegexSource(raw);
    const regex = anchored
      ? new RegExp(`^${regexSrc}$`)
      : new RegExp(`^${regexSrc}$`);

    rules.push({
      line: idx + 1,
      rawLine: rawLines[idx],
      negated,
      dirOnly,
      anchored,
      regex,
    });
  }

  return rules;
}

function matchSingleGitignoreTarget(rules, relPath, isDir) {
  const cleanRel = relPath.replace(/^\/+/, '').replace(/\/+$/, '');
  const baseName = path.posix.basename(cleanRel);
  let ignored = false;
  let decidingRule = null;
  let ignoredByRule = null;
  let negatedByRule = null;

  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    const candidate = rule.anchored ? cleanRel : baseName;
    if (rule.regex.test(candidate)) {
      ignored = !rule.negated;
      decidingRule = rule;
      if (rule.negated) {
        negatedByRule = rule;
      } else {
        ignoredByRule = rule;
      }
    }
  }

  return { ignored, decidingRule, ignoredByRule, negatedByRule };
}

function evaluateGitignorePath(rules, relPath, isDir) {
  const cleanRel = relPath.replace(/^\/+/, '').replace(/\/+$/, '');
  const parts = cleanRel.split('/').filter(Boolean);

  // If any ancestor directory is ignored by gitignore, Git stops descending and children remain ignored
  for (let i = 1; i < parts.length; i++) {
    const ancestor = parts.slice(0, i).join('/');
    const res = matchSingleGitignoreTarget(rules, ancestor, true);
    if (res.ignored) {
      return {
        ignored: true,
        viaAncestor: ancestor,
        decidingRule: res.decidingRule,
        ignoredByRule: res.ignoredByRule,
        negatedByRule: res.negatedByRule,
      };
    }
  }

  const leaf = matchSingleGitignoreTarget(rules, cleanRel, isDir);
  return {
    ...leaf,
    viaAncestor: null,
  };
}

function auditGitignoreAlignment(rootDir, findings) {
  const gitignorePath = path.join(rootDir, '.gitignore');
  if (!fs.existsSync(gitignorePath)) {
    findings.push({
      severity: 'error',
      category: 'gitignore-alignment',
      file: '.gitignore',
      line: 0,
      rule: 'gitignore-missing',
      detail: '.gitignore file is missing from project root',
    });
    return;
  }

  const content = fs.readFileSync(gitignorePath, 'utf-8');
  const rules = parseGitignoreRules(content);

  const mustIgnoreProbes = [
    { path: 'private/config/private.manifest.json', isDir: false, label: '/private/' },
    { path: 'assets/private/characters/sample/portrait.png', isDir: false, label: '/assets/private/' },
    { path: 'docs/internal/review.md', isDir: false, label: '/docs/internal/' },
    { path: 'config/private.local.json', isDir: false, label: 'config/private.local.json' },
    { path: 'config/private.custom.json', isDir: false, label: 'config/private.*.json' },
    { path: 'local/settings.json', isDir: false, label: '/local/' },
    { path: 'aqua-data/config/settings.json', isDir: false, label: 'aqua-data/' },
    { path: 'nested/aqua-data/settings.json', isDir: false, label: 'nested aqua-data/' },
    { path: 'vault.enc', isDir: false, label: 'vault.enc' },
    { path: 'nested/secrets/vault.enc', isDir: false, label: 'nested vault.enc' },
    { path: 'secret.enc', isDir: false, label: '*.enc' },
    { path: 'settings.json.corrupt.2026-11-26', isDir: false, label: '*.corrupt.*' },
    { path: 'commit-journal.json', isDir: false, label: 'commit-journal.json' },
    { path: 'nested/staging/commit-journal.json', isDir: false, label: 'nested commit-journal.json' },
    { path: 'cert.pem', isDir: false, label: '*.pem' },
    { path: 'secret.key', isDir: false, label: '*.key' },
    { path: 'cache.db', isDir: false, label: '*.db' },
    { path: 'app.sqlite', isDir: false, label: '*.sqlite*' },
    { path: 'app.sqlite3', isDir: false, label: '*.sqlite*' },
  ];

  for (const probe of mustIgnoreProbes) {
    const res = evaluateGitignorePath(rules, probe.path, probe.isDir);
    if (!res.ignored) {
      const neutralizationHint = res.negatedByRule
        ? ` (neutralized by negation rule '${res.negatedByRule.rawLine}' at line ${res.negatedByRule.line})`
        : '';
      findings.push({
        severity: 'error',
        category: 'gitignore-alignment',
        file: '.gitignore',
        line: res.negatedByRule?.line ?? 0,
        rule: `missing-ignore:${probe.label}`,
        detail: `Required sensitive path '${probe.path}' is NOT effectively ignored by .gitignore${neutralizationHint}`,
      });
    }
  }

  const mustNotIgnoreProbes = [
    { path: 'config/private.local.example.json', isDir: false, label: '!*.example.json template' },
    { path: '.env.example', isDir: false, label: '!.env.example template' },
    { path: 'config/launcher.public.json', isDir: false, label: 'PUBLIC launcher config' },
    { path: 'characters/aqua-demo/character.json', isDir: false, label: 'PUBLIC character manifest' },
    { path: 'characters/aqua-demo/assets/portrait.svg', isDir: false, label: 'PUBLIC character portrait' },
    { path: 'src/App.tsx', isDir: false, label: 'PUBLIC renderer source' },
    { path: 'electron/zones.ts', isDir: false, label: 'PUBLIC electron source' },
    { path: 'scripts/check-privacy.mjs', isDir: false, label: 'PUBLIC audit script' },
  ];

  for (const probe of mustNotIgnoreProbes) {
    const res = evaluateGitignorePath(rules, probe.path, probe.isDir);
    if (res.ignored) {
      const ruleInfo = res.decidingRule
        ? `line ${res.decidingRule.line} ('${res.decidingRule.rawLine}')`
        : 'ancestor rule';
      findings.push({
        severity: 'error',
        category: 'gitignore-alignment',
        file: '.gitignore',
        line: res.decidingRule?.line ?? 0,
        rule: `overbroad-ignore:${probe.label}`,
        detail: `Required PUBLIC/template file '${probe.path}' is erroneously ignored by ${ruleInfo}${res.viaAncestor ? ` via ancestor '${res.viaAncestor}'` : ''}`,
      });
    }
  }
}

function auditProductionBuildStructure(rootDir, findings) {
  const distDir = path.join(rootDir, 'dist');
  const distElectronDir = path.join(rootDir, 'dist-electron');

  const distFiles = walkFiles(distDir).map((abs) => toPosixRel(rootDir, abs));
  if (!fs.existsSync(distDir) || distFiles.length === 0) {
    findings.push({
      severity: 'error',
      category: 'build-missing-output',
      file: 'dist',
      line: 0,
      rule: 'dist-missing-or-empty',
      detail: 'Production renderer build directory dist/ is missing or empty',
    });
  } else if (!distFiles.includes('dist/index.html')) {
    findings.push({
      severity: 'error',
      category: 'build-missing-output',
      file: 'dist/index.html',
      line: 0,
      rule: 'dist-entrypoint-missing',
      detail: 'Required renderer entry dist/index.html is missing',
    });
  }

  const electronFiles = walkFiles(distElectronDir).map((abs) => toPosixRel(rootDir, abs));
  if (!fs.existsSync(distElectronDir) || electronFiles.length === 0) {
    findings.push({
      severity: 'error',
      category: 'build-missing-output',
      file: 'dist-electron',
      line: 0,
      rule: 'dist-electron-missing-or-empty',
      detail: 'Production Electron build directory dist-electron/ is missing or empty',
    });
    return;
  }

  const electronBasenames = new Set(
    electronFiles.map((f) => f.slice('dist-electron/'.length)),
  );

  for (const requiredMod of ALLOWED_PROD_ELECTRON_FILES) {
    if (!electronBasenames.has(requiredMod)) {
      findings.push({
        severity: 'error',
        category: 'build-missing-module',
        file: `dist-electron/${requiredMod}`,
        line: 0,
        rule: `missing-prod-module:${requiredMod}`,
        detail: `Required production Electron module 'dist-electron/${requiredMod}' is missing`,
      });
    }
  }

  for (const rel of electronFiles) {
    const inner = rel.slice('dist-electron/'.length);
    if (FORBIDDEN_BUILD_DEVHOOK_FILES.has(rel)) {
      findings.push({
        severity: 'error',
        category: 'build-devhook-leak',
        file: rel,
        line: 0,
        rule: 'forbidden-devhook-file',
        detail: `Development hook/entry file '${rel}' must never exist in production build (run npm run build:prod)`,
      });
    } else if (!ALLOWED_PROD_ELECTRON_FILES.has(inner)) {
      findings.push({
        severity: 'error',
        category: 'build-unexpected-file',
        file: rel,
        line: 0,
        rule: 'unexpected-build-file',
        detail: `File '${rel}' is not in the 12-module production Electron allowlist`,
      });
    }
  }
}

function getStagedTargets(rootDir) {
  const inside = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: rootDir,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  if (inside !== 'true') {
    throw new Error('Not inside a Git work tree');
  }

  const rawPaths = execFileSync(
    'git',
    ['-c', 'core.quotepath=false', 'diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'],
    { cwd: rootDir, encoding: 'buffer', stdio: ['ignore', 'pipe', 'pipe'] },
  );

  const relPaths = [];
  let start = 0;
  for (let i = 0; i < rawPaths.length; i++) {
    if (rawPaths[i] === 0) {
      if (i > start) {
        relPaths.push(rawPaths.subarray(start, i).toString('utf-8').replace(/\\/g, '/'));
      }
      start = i + 1;
    }
  }

  return relPaths.map((rel) => ({
    rel,
    readBuffer: () =>
      execFileSync('git', ['show', `:${rel}`], {
        cwd: rootDir,
        encoding: 'buffer',
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
  }));
}

function resolveExplicitTargets(rootDir, fileArgs) {
  const targets = [];
  for (const f of fileArgs) {
    const abs = path.isAbsolute(f) ? f : path.resolve(rootDir, f);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new Error(`Target file not found: ${f}`);
    }
    const relRaw = toPosixRel(rootDir, abs);
    const rel = relRaw.startsWith('..') ? f.replace(/\\/g, '/') : relRaw;
    targets.push({
      rel,
      readBuffer: () => fs.readFileSync(abs),
    });
  }
  return targets;
}

function parseAsarArchive(asarPath) {
  const buf = fs.readFileSync(asarPath);
  if (buf.length < 16) {
    throw new Error(`ASAR archive too small (${buf.length} bytes)`);
  }
  const pickle0Size = buf.readUInt32LE(0);
  const headerSize = buf.readUInt32LE(4);
  const jsonByteLength = buf.readUInt32LE(12);
  const dataOffset = 8 + headerSize;
  if (pickle0Size !== 4 || headerSize < 8 || 16 + jsonByteLength > dataOffset || dataOffset > buf.length) {
    throw new Error(
      `Invalid ASAR header layout (pickle0=${pickle0Size}, headerSize=${headerSize}, jsonLen=${jsonByteLength}, len=${buf.length})`,
    );
  }
  const headerJson = buf.subarray(16, 16 + jsonByteLength).toString('utf-8');
  const header = JSON.parse(headerJson);
  if (!header || typeof header !== 'object' || !header.files || typeof header.files !== 'object') {
    throw new Error('Malformed ASAR header JSON: missing root files map');
  }

  const entries = [];
  const symlinks = [];

  function walkNode(filesObj, prefix) {
    for (const [name, node] of Object.entries(filesObj)) {
      const relPath = prefix ? `${prefix}/${name}` : name;
      if (!node || typeof node !== 'object') continue;
      if (node.files && typeof node.files === 'object') {
        walkNode(node.files, relPath);
      } else if (typeof node.link === 'string') {
        symlinks.push({ relPath, link: node.link });
      } else {
        const size = Number(node.size ?? 0);
        const unpacked = Boolean(node.unpacked);
        let slice = null;
        if (!unpacked) {
          const offsetNum = Number(node.offset);
          if (!Number.isFinite(offsetNum) || offsetNum < 0 || size < 0 || dataOffset + offsetNum + size > buf.length) {
            throw new Error(`ASAR entry out of bounds: ${relPath} (offset=${node.offset}, size=${size})`);
          }
          slice = buf.subarray(dataOffset + offsetNum, dataOffset + offsetNum + size);
        }
        entries.push({ relPath, size, unpacked, buf: slice });
      }
    }
  }

  walkNode(header.files, '');
  return { entries, symlinks };
}

function isAllowedAsarEntryPath(relPath) {
  if (relPath === 'package.json') return true;
  if (relPath === 'config/launcher.public.json') return true;
  if (relPath.startsWith('characters/aqua-demo/')) return true;
  if (relPath.startsWith('dist/')) return true;
  if (relPath.startsWith('dist-electron/')) {
    const mod = relPath.slice('dist-electron/'.length);
    return ALLOWED_PROD_ELECTRON_FILES.has(mod);
  }
  return false;
}

function auditPackagedRelease(rootDir, packDir, dynamicKeywords, privateBinaryHashes, findings) {
  const stats = {
    packDir: toPosixRel(rootDir, packDir).startsWith('..') ? packDir : toPosixRel(rootDir, packDir),
    asarTotalEntries: 0,
    packedEntries: 0,
    unpackedEntries: 0,
  };

  if (!fs.existsSync(packDir) || !fs.statSync(packDir).isDirectory()) {
    findings.push({
      severity: 'error',
      category: 'package-missing',
      file: stats.packDir,
      line: 0,
      rule: 'pack-dir-missing',
      detail: `Packaged directory not found: ${packDir}`,
    });
    return stats;
  }

  const resourcesDir = path.join(packDir, 'resources');
  if (!fs.existsSync(resourcesDir) || !fs.statSync(resourcesDir).isDirectory()) {
    findings.push({
      severity: 'error',
      category: 'package-missing',
      file: `${stats.packDir}/resources`,
      line: 0,
      rule: 'resources-dir-missing',
      detail: 'Packaged resources/ directory is missing',
    });
    return stats;
  }

  const allowedResourcesEntries = new Set(['app.asar', 'app.asar.unpacked']);
  for (const dirent of fs.readdirSync(resourcesDir, { withFileTypes: true })) {
    if (!allowedResourcesEntries.has(dirent.name)) {
      findings.push({
        severity: 'error',
        category: 'package-unexpected-resource',
        file: `resources/${dirent.name}`,
        line: 0,
        rule: 'forbidden-resources-entry',
        detail: `Unexpected entry 'resources/${dirent.name}' in PUBLIC package (only app.asar and app.asar.unpacked allowed)`,
      });
    }
  }

  const asarPath = path.join(resourcesDir, 'app.asar');
  if (!fs.existsSync(asarPath) || !fs.statSync(asarPath).isFile()) {
    findings.push({
      severity: 'error',
      category: 'package-missing',
      file: 'resources/app.asar',
      line: 0,
      rule: 'app-asar-missing',
      detail: 'Required resources/app.asar archive is missing',
    });
    return stats;
  }

  let parsedAsar;
  try {
    parsedAsar = parseAsarArchive(asarPath);
  } catch (err) {
    findings.push({
      severity: 'error',
      category: 'package-asar-corrupt',
      file: 'resources/app.asar',
      line: 0,
      rule: 'asar-parse-error',
      detail: err instanceof Error ? err.message : String(err),
    });
    return stats;
  }

  for (const sym of parsedAsar.symlinks) {
    findings.push({
      severity: 'error',
      category: 'package-asar-symlink',
      file: `app.asar/${sym.relPath}`,
      line: 0,
      rule: 'forbidden-asar-symlink',
      detail: `Symlink entry '${sym.relPath}' -> '${sym.link}' is forbidden inside app.asar`,
    });
  }

  stats.asarTotalEntries = parsedAsar.entries.length;
  const entryMap = new Map();
  const declaredUnpackedSet = new Set();

  for (const entry of parsedAsar.entries) {
    entryMap.set(entry.relPath, entry);
    if (entry.unpacked) {
      stats.unpackedEntries += 1;
      declaredUnpackedSet.add(entry.relPath);
    } else {
      stats.packedEntries += 1;
    }

    const vLabel = entry.unpacked
      ? `app.asar.unpacked/${entry.relPath}`
      : `app.asar/${entry.relPath}`;

    if (!isAllowedAsarEntryPath(entry.relPath)) {
      findings.push({
        severity: 'error',
        category: 'package-forbidden-entry',
        file: vLabel,
        line: 0,
        rule: 'asar-allowlist-violation',
        detail: `Entry '${entry.relPath}' is outside the strict PUBLIC app.asar allowlist`,
      });
    }

    let contentBuf = entry.buf;
    if (entry.unpacked) {
      const diskUnpackedPath = path.join(resourcesDir, 'app.asar.unpacked', entry.relPath);
      if (!fs.existsSync(diskUnpackedPath) || !fs.statSync(diskUnpackedPath).isFile()) {
        findings.push({
          severity: 'error',
          category: 'package-missing-unpacked',
          file: vLabel,
          line: 0,
          rule: 'unpacked-file-missing',
          detail: `Entry declared unpacked in app.asar is missing on disk: ${entry.relPath}`,
        });
        continue;
      }
      contentBuf = fs.readFileSync(diskUnpackedPath);
    }

    const ext = path.extname(entry.relPath).toLowerCase();
    if (
      FORBIDDEN_BUILD_EXTENSIONS.has(ext) ||
      /(^|\/)(private|local|staging)(\/|$)/i.test(entry.relPath) ||
      LOCAL_SENSITIVE_PATH_PATTERNS.some((rx) => rx.test(entry.relPath)) ||
      /\bref0[1-9]_[a-z0-9_]+\.(jpg|png|webp)\b/i.test(entry.relPath)
    ) {
      findings.push({
        severity: 'error',
        category: 'package-forbidden-artifact',
        file: vLabel,
        line: 0,
        rule: 'package-asset-leak',
        detail: `Forbidden file type or private/local path inside package (${entry.relPath})`,
      });
    } else if (KNOWN_BINARY_EXTENSIONS.has(ext) && privateBinaryHashes.size > 0) {
      const digest = crypto.createHash('sha256').update(contentBuf).digest('hex');
      if (privateBinaryHashes.has(digest)) {
        findings.push({
          severity: 'error',
          category: 'private-binary-in-package',
          file: vLabel,
          line: 0,
          rule: 'sha256-match-private-asset',
          detail: `Packaged binary matches private asset ${privateBinaryHashes.get(digest)}`,
        });
      }
    }

    if (isTextBuffer(entry.relPath, contentBuf)) {
      findings.push(
        ...scanTextContent(vLabel, contentBuf.toString('utf-8'), dynamicKeywords, 'BUILD'),
      );
    }
  }

  // Required baseline entries inside app.asar / app.asar.unpacked
  const requiredEntries = [
    { rel: 'package.json', mustUnpack: false },
    { rel: 'dist/index.html', mustUnpack: false },
    { rel: 'config/launcher.public.json', mustUnpack: true },
    { rel: 'characters/aqua-demo/character.json', mustUnpack: true },
    { rel: 'characters/aqua-demo/assets/portrait.svg', mustUnpack: true },
    ...[...ALLOWED_PROD_ELECTRON_FILES].map((m) => ({ rel: `dist-electron/${m}`, mustUnpack: false })),
  ];

  for (const req of requiredEntries) {
    const found = entryMap.get(req.rel);
    if (!found) {
      findings.push({
        severity: 'error',
        category: 'package-missing-entry',
        file: `app.asar/${req.rel}`,
        line: 0,
        rule: `missing-package-entry:${req.rel}`,
        detail: `Required production entry '${req.rel}' is missing from app.asar`,
      });
    } else if (req.mustUnpack && !found.unpacked) {
      findings.push({
        severity: 'error',
        category: 'package-unpack-mismatch',
        file: `app.asar/${req.rel}`,
        line: 0,
        rule: `must-asar-unpack:${req.rel}`,
        detail: `Static PUBLIC runtime asset '${req.rel}' must be unpacked in app.asar.unpacked`,
      });
    }
  }

  // Verify no undeclared files exist inside resources/app.asar.unpacked
  const unpackedDir = path.join(resourcesDir, 'app.asar.unpacked');
  if (fs.existsSync(unpackedDir)) {
    for (const absFile of walkFiles(unpackedDir)) {
      const relUnpacked = path.relative(unpackedDir, absFile).replace(/\\/g, '/');
      if (!declaredUnpackedSet.has(relUnpacked)) {
        findings.push({
          severity: 'error',
          category: 'package-unlisted-unpacked-file',
          file: `app.asar.unpacked/${relUnpacked}`,
          line: 0,
          rule: 'unlisted-unpacked-file',
          detail: `File '${relUnpacked}' exists in app.asar.unpacked but is not declared in app.asar`,
        });
      }
    }
  }

  // Sweep rest of packDir outside resources/app.asar* for forbidden paths or private media collisions
  const mediaCheckExts = new Set([
    '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.bmp',
    '.mp4', '.webm', '.mp3', '.wav', '.ogg',
  ]);
  for (const absFile of walkFiles(packDir)) {
    const relToPack = path.relative(packDir, absFile).replace(/\\/g, '/');
    if (relToPack === 'resources/app.asar' || relToPack.startsWith('resources/app.asar.unpacked/')) {
      continue;
    }
    if (
      /(^|\/)(private|local|aqua-data|staging)(\/|$)/i.test(relToPack) ||
      LOCAL_SENSITIVE_PATH_PATTERNS.some((rx) => rx.test(relToPack)) ||
      /(^|\/)settings\.json$/i.test(relToPack)
    ) {
      findings.push({
        severity: 'error',
        category: 'package-forbidden-outer-file',
        file: relToPack,
        line: 0,
        rule: 'forbidden-outer-package-file',
        detail: `Sensitive PRIVATE/LOCAL file '${relToPack}' found in packaged application directory`,
      });
    }
    const ext = path.extname(relToPack).toLowerCase();
    if (mediaCheckExts.has(ext) && privateBinaryHashes.size > 0) {
      const digest = crypto.createHash('sha256').update(fs.readFileSync(absFile)).digest('hex');
      if (privateBinaryHashes.has(digest)) {
        findings.push({
          severity: 'error',
          category: 'private-binary-in-package',
          file: relToPack,
          line: 0,
          rule: 'sha256-match-private-asset',
          detail: `Outer package binary matches private asset ${privateBinaryHashes.get(digest)}`,
        });
      }
    }
  }

  return stats;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const rootDir = opts.root;
  const findings = [];
  const zoneCounts = { PUBLIC: 0, PRIVATE: 0, LOCAL: 0, BUILD: 0, AUDIT_DOC: 0 };

  const dynamicKeywords = deriveDynamicKeywords(rootDir, opts.keywords, findings);
  const privateBinaryHashes = collectPrivateBinaryHashes(rootDir);

  if (opts.mode === 'package-audit') {
    const targetPackDir = opts.packDir ?? path.join(rootDir, 'release', 'win-unpacked');
    const pkgStats = auditPackagedRelease(
      rootDir,
      targetPackDir,
      dynamicKeywords,
      privateBinaryHashes,
      findings,
    );
    const errors = findings.filter((f) => f.severity === 'error');
    const infos = findings.filter((f) => f.severity === 'info');
    const summary = {
      mode: opts.mode,
      packDir: pkgStats.packDir,
      asarTotalEntries: pkgStats.asarTotalEntries,
      packedEntries: pkgStats.packedEntries,
      unpackedEntries: pkgStats.unpackedEntries,
      derivedKeywordsCount: dynamicKeywords.size,
      errorCount: errors.length,
      infoCount: infos.length,
      passed: errors.length === 0,
      findings,
    };
    if (opts.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(
        `[check-privacy] mode=package-audit packDir=${pkgStats.packDir} asarEntries=${pkgStats.asarTotalEntries} (packed=${pkgStats.packedEntries}, unpacked=${pkgStats.unpackedEntries}) keywords=${dynamicKeywords.size}`,
      );
      for (const f of findings) {
        const loc = f.line > 0 ? `${f.file}:${f.line}` : f.file;
        console.log(`  [${f.severity.toUpperCase()}] (${f.category}) ${loc} — ${f.rule}: ${f.detail}`);
      }
      console.log(
        `[check-privacy] result=${summary.passed ? 'PASS' : 'FAIL'} errors=${errors.length} infos=${infos.length}`,
      );
    }
    process.exit(summary.passed ? 0 : 1);
  }

  if (opts.mode === 'build-audit' && opts.files.length === 0) {
    auditProductionBuildStructure(rootDir, findings);
    auditGitignoreAlignment(rootDir, findings);
  }

  let targets = [];
  if (opts.mode === 'pre-commit') {
    if (!opts.staged && opts.files.length === 0) {
      findings.push({
        severity: 'error',
        category: 'pre-commit-missing-target',
        file: '.',
        line: 0,
        rule: 'pre-commit-requires-target',
        detail: 'pre-commit mode requires --staged or explicit --file/--files (refusing full-disk fallback)',
      });
    } else if (opts.staged) {
      try {
        targets = getStagedTargets(rootDir);
      } catch (err) {
        findings.push({
          severity: 'error',
          category: 'git-not-initialized',
          file: '.',
          line: 0,
          rule: 'git-staged-unavailable',
          detail: `--staged failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    } else {
      try {
        targets = resolveExplicitTargets(rootDir, opts.files);
      } catch (err) {
        findings.push({
          severity: 'error',
          category: 'target-not-found',
          file: '.',
          line: 0,
          rule: 'explicit-file-missing',
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } else if (opts.files.length > 0) {
    try {
      targets = resolveExplicitTargets(rootDir, opts.files);
    } catch (err) {
      findings.push({
        severity: 'error',
        category: 'target-not-found',
        file: '.',
        line: 0,
        rule: 'explicit-file-missing',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    targets = walkFiles(rootDir, [], new Set(['release'])).map((abs) => ({
      rel: toPosixRel(rootDir, abs),
      readBuffer: () => fs.readFileSync(abs),
    }));
  }

  for (const target of targets) {
    const rel = target.rel;
    const zone = classifyZone(rel);
    zoneCounts[zone] = (zoneCounts[zone] || 0) + 1;

    if (zone === 'AUDIT_DOC' && opts.mode !== 'pre-commit' && !opts.includeDocs) {
      continue;
    }

    if (opts.mode === 'pre-commit') {
      const isForbiddenPath =
        FORBIDDEN_PUBLIC_PATH_PATTERNS.some((rx) => rx.test(rel)) ||
        zone === 'PRIVATE' ||
        zone === 'LOCAL' ||
        zone === 'BUILD';
      if (isForbiddenPath) {
        findings.push({
          severity: 'error',
          category: 'forbidden-staged-path',
          file: rel,
          line: 0,
          rule: `zone:${zone}`,
          detail: `File belongs to ${zone} or build output and must never be committed to PUBLIC git`,
        });
      }
      const buf = target.readBuffer();
      if (isTextBuffer(rel, buf)) {
        findings.push(...scanTextContent(rel, buf.toString('utf-8'), dynamicKeywords, zone));
      }
      continue;
    }

    if (opts.mode === 'build-audit') {
      if (zone !== 'BUILD') continue;
    } else {
      if (
        (zone === 'PRIVATE' || zone === 'LOCAL') &&
        /^(src|electron|characters|scripts)\//i.test(rel)
      ) {
        findings.push({
          severity: 'error',
          category: 'misplaced-sensitive-file',
          file: rel,
          line: 0,
          rule: `zone:${zone}`,
          detail: `Sensitive ${zone} file placed inside PUBLIC source directory`,
        });
      }
      if (zone === 'PRIVATE' || zone === 'LOCAL') continue;
      if (zone === 'BUILD' && !opts.scanBuild) continue;
    }

    const buf = target.readBuffer();
    if (zone === 'BUILD') {
      const ext = path.extname(rel).toLowerCase();
      if (
        FORBIDDEN_BUILD_EXTENSIONS.has(ext) ||
        /(^|\/)(private|local|staging)(\/|$)/i.test(rel) ||
        LOCAL_SENSITIVE_PATH_PATTERNS.some((rx) => rx.test(rel)) ||
        /\bref0[1-9]_[a-z0-9_]+\.(jpg|png|webp)\b/i.test(rel)
      ) {
        findings.push({
          severity: 'error',
          category: 'forbidden-build-artifact',
          file: rel,
          line: 0,
          rule: 'build-asset-leak',
          detail: `Forbidden file type or private/local sensitive path found in build output (${rel})`,
        });
      } else if (KNOWN_BINARY_EXTENSIONS.has(ext) && privateBinaryHashes.size > 0) {
        const digest = crypto.createHash('sha256').update(buf).digest('hex');
        if (privateBinaryHashes.has(digest)) {
          findings.push({
            severity: 'error',
            category: 'private-binary-in-build',
            file: rel,
            line: 0,
            rule: 'sha256-match-private-asset',
            detail: `Build binary matches private asset ${privateBinaryHashes.get(digest)}`,
          });
        }
      }
    }

    if (isTextBuffer(rel, buf)) {
      findings.push(...scanTextContent(rel, buf.toString('utf-8'), dynamicKeywords, zone));
    }
  }

  const errors = findings.filter((f) => f.severity === 'error');
  const infos = findings.filter((f) => f.severity === 'info');

  const summary = {
    mode: opts.mode,
    staged: opts.staged,
    scanBuild: opts.scanBuild,
    derivedKeywordsCount: dynamicKeywords.size,
    zoneCounts,
    errorCount: errors.length,
    infoCount: infos.length,
    passed: errors.length === 0,
    findings,
  };

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(
      `[check-privacy] mode=${opts.mode} staged=${opts.staged} scanBuild=${opts.scanBuild} keywords=${dynamicKeywords.size}`,
    );
    console.log(
      `[check-privacy] zones: PUBLIC=${zoneCounts.PUBLIC}, PRIVATE=${zoneCounts.PRIVATE}, LOCAL=${zoneCounts.LOCAL}, BUILD=${zoneCounts.BUILD}, AUDIT_DOC=${zoneCounts.AUDIT_DOC}`,
    );
    for (const f of findings) {
      const loc = f.line > 0 ? `${f.file}:${f.line}` : f.file;
      console.log(`  [${f.severity.toUpperCase()}] (${f.category}) ${loc} — ${f.rule}: ${f.detail}`);
    }
    console.log(`[check-privacy] result=${summary.passed ? 'PASS' : 'FAIL'} errors=${errors.length} infos=${infos.length}`);
  }

  process.exit(summary.passed ? 0 : 1);
}

main();
