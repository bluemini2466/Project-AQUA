#!/usr/bin/env node
/**
 * Project AQUA — Production Build with Physical DevHook Exclusion Verification
 *
 * Cleans `dist-electron/`, compiles with explicit allowlist `tsconfig.electron.prod.json`,
 * verifies exact output file allowlist (no devHooks.js / main.dev.js), and asserts zero
 * residual test-hook or probe symbols in `dist/` and `dist-electron/`.
 */

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const distElectronDir = path.join(rootDir, 'dist-electron');

const electronOnly = process.argv.includes('--electron-only');

const ALLOWED_ELECTRON_OUTPUTS = new Set([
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

const FORBIDDEN_SYMBOLS = [
  'devHooks',
  'main.dev',
  'AQUA_SECURITY_PROBE',
  'AQUA_EXTRA_SECURITY_PROBES',
  'AQUA_CAPTURE_DIR',
  'AQUA_RECORD_PHASE5_DIR',
  'AQUA_ENABLE_TEST_HOOKS',
  'AQUA_M33_PROBE',
  'setDisplayMediaRequestHandler',
];

function walkFiles(dirPath, out = []) {
  if (!fs.existsSync(dirPath)) return out;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function runCommand(cmd) {
  execSync(cmd, {
    cwd: rootDir,
    stdio: 'inherit',
  });
}

function verifyProductionOutputs() {
  if (!fs.existsSync(distElectronDir)) {
    throw new Error('dist-electron/ missing after build');
  }

  const electronFiles = walkFiles(distElectronDir).map((f) =>
    path.relative(distElectronDir, f).replace(/\\/g, '/'),
  );
  const unexpected = electronFiles.filter((f) => !ALLOWED_ELECTRON_OUTPUTS.has(f));
  const missing = [...ALLOWED_ELECTRON_OUTPUTS].filter((f) => !electronFiles.includes(f));

  if (unexpected.length > 0 || missing.length > 0) {
    throw new Error(
      `dist-electron allowlist mismatch: unexpected=[${unexpected.join(', ')}], missing=[${missing.join(', ')}]`,
    );
  }

  const dirsToScan = electronOnly ? [distElectronDir] : [distDir, distElectronDir];
  const hits = [];
  for (const dir of dirsToScan) {
    for (const file of walkFiles(dir)) {
      const ext = path.extname(file).toLowerCase();
      if (!['.js', '.mjs', '.cjs', '.html', '.css', '.json', '.map'].includes(ext)) continue;
      const content = fs.readFileSync(file, 'utf-8');
      for (const sym of FORBIDDEN_SYMBOLS) {
        if (content.includes(sym)) {
          hits.push({ file: path.relative(rootDir, file).replace(/\\/g, '/'), symbol: sym });
        }
      }
    }
  }

  if (hits.length > 0) {
    throw new Error(`Forbidden dev-hook symbols detected in production output: ${JSON.stringify(hits)}`);
  }

  console.log(
    JSON.stringify(
      {
        prodBuildVerified: true,
        electronOnly,
        distElectronFiles: electronFiles.sort(),
        forbiddenSymbolHits: 0,
      },
      null,
      2,
    ),
  );
}

function main() {
  fs.rmSync(distElectronDir, { recursive: true, force: true });

  if (!electronOnly) {
    runCommand('npm run build:renderer');
  }
  runCommand('npx tsc -p tsconfig.electron.prod.json');

  verifyProductionOutputs();
}

main();
