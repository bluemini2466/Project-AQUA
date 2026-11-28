const { spawn, execSync } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');

const rootDir = path.resolve(__dirname, '..');
const devServerUrl = 'http://127.0.0.1:5173';
const isWin = process.platform === 'win32';

function buildElectron() {
  execSync('npx tsc -p tsconfig.electron.json', {
    cwd: rootDir,
    stdio: 'inherit',
  });
}

function waitForServer(url, timeoutMs = 20000) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const probe = () => {
      const req = http.get(url, (res) => {
        res.resume();
        resolve();
      });
      req.on('error', () => {
        if (Date.now() - startedAt > timeoutMs) {
          reject(new Error(`Timed out waiting for Vite server at ${url}`));
          return;
        }
        setTimeout(probe, 250);
      });
    };
    probe();
  });
}

async function main() {
  buildElectron();

  const viteBin = isWin ? 'npx.cmd' : 'npx';
  const viteProc = spawn(viteBin, ['vite', '--host', '127.0.0.1', '--port', '5173'], {
    cwd: rootDir,
    stdio: 'inherit',
    shell: isWin,
  });

  const cleanup = () => {
    if (!viteProc.killed) {
      viteProc.kill();
    }
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  await waitForServer(devServerUrl);

  const electronBin = isWin ? 'npx.cmd' : 'npx';
  const electronProc = spawn(electronBin, ['electron', '.'], {
    cwd: rootDir,
    stdio: 'inherit',
    shell: isWin,
    env: {
      ...process.env,
      VITE_DEV_SERVER_URL: devServerUrl,
    },
  });

  electronProc.on('exit', (code) => {
    cleanup();
    process.exit(code ?? 0);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
