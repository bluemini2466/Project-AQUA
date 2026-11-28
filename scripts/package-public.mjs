#!/usr/bin/env node
/**
 * Project AQUA V0.2 — PUBLIC Release Packager & Post-Package Auditor
 *
 * Stages `electron-builder` output in an isolated OS temp directory so workspace
 * `.asar` file watchers never lock intermediate `default_app.asar` / `app.asar` handles,
 * runs mandatory `check-privacy.mjs --mode=package-audit` on `win-unpacked`, and copies
 * verified Windows NSIS installer artifacts into `release/`.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const releaseDir = path.join(rootDir, 'release');

const args = process.argv.slice(2);
const dirOnly = args.includes('--dir');
const stageArg = args.find((a) => a.startsWith('--stage-dir='));
const explicitStageDir = stageArg ? path.resolve(stageArg.slice('--stage-dir='.length)) : null;

const stageDir =
  explicitStageDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'aqua-pkg-stage-'));

if (explicitStageDir) {
  fs.rmSync(explicitStageDir, { recursive: true, force: true });
  fs.mkdirSync(explicitStageDir, { recursive: true });
}

try {
  const ebCli = path.join(rootDir, 'node_modules', 'electron-builder', 'cli.js');
  const ebArgs = [
    ebCli,
    '--config',
    'build/electron-builder.public.yml',
    `--config.directories.output=${stageDir}`,
  ];
  if (dirOnly) {
    ebArgs.push('--dir');
  }

  console.log(`[package-public] Staging electron-builder into ${stageDir} (dirOnly=${dirOnly})...`);
  execFileSync(process.execPath, ebArgs, {
    cwd: rootDir,
    stdio: 'inherit',
    env: {
      ...process.env,
      CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    },
  });

  const unpackedDir = path.join(stageDir, 'win-unpacked');
  const checkPrivacy = path.join(rootDir, 'scripts', 'check-privacy.mjs');
  console.log(`[package-public] Running mandatory package-audit on ${unpackedDir}...`);
  execFileSync(
    process.execPath,
    [checkPrivacy, '--mode=package-audit', `--pack-dir=${unpackedDir}`],
    {
      cwd: rootDir,
      stdio: 'inherit',
    },
  );

  if (!dirOnly) {
    fs.mkdirSync(releaseDir, { recursive: true });
    const copied = [];
    for (const entry of fs.readdirSync(stageDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      if (lower.endsWith('.exe') || lower.endsWith('.blockmap')) {
        const src = path.join(stageDir, entry.name);
        const dst = path.join(releaseDir, entry.name);
        fs.copyFileSync(src, dst);
        copied.push(entry.name);
      }
    }
    if (copied.length === 0) {
      throw new Error(`No installer .exe produced in ${stageDir}`);
    }
    console.log(`[package-public] Copied verified release artifacts to release/: ${copied.join(', ')}`);
  }
} finally {
  if (!explicitStageDir) {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}
