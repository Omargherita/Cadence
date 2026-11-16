import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, copyFile, rename, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(root, 'package.json'));
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const electronVersion = require('electron/package.json').version;
if (manifest.devDependencies.electron !== electronVersion) {
  throw new Error('Install the exact pinned Electron version before building native addons.');
}
const source = dirname(require.resolve('better-sqlite3/package.json'));
const sqliteVersion = require('better-sqlite3/package.json').version;
// Only these inputs are consumed by binding.gyp; never copy the host's build/.
const inputs = ['binding.gyp', 'package.json', 'src', 'deps'];
// Electron 45's V8 15 removed the transitional *V2 methods still used by
// better-sqlite3 12.11.1. Apply the compatibility shim ONLY to staged sources.
const compatibility = electronVersion === '45.3.3' && sqliteVersion === '12.11.1'
  ? [
    ['#define GET_PROTOTYPE(obj) ((obj)->GetPrototypeV2())', '#define GET_PROTOTYPE(obj) ((obj)->GetPrototype())'],
    ['#define PROPERTY_HOLDER(info) (info).HolderV2()', '#define PROPERTY_HOLDER(info) (info).Holder()'],
  ]
  : [];
const hash = createHash('sha256').update(JSON.stringify(compatibility));
async function hashInput(relative) {
  const path = join(source, relative);
  const info = await stat(path);
  if (info.isDirectory()) {
    for (const name of (await readdir(path)).sort()) {
      await hashInput(`${relative}/${name}`);
    }
  } else {
    const contents = await readFile(path);
    hash.update(`${relative}\0${contents.length}\0`);
    hash.update(contents);
  }
}
for (const input of inputs) await hashInput(input);
const key = `electron-${electronVersion}_sqlite-${sqliteVersion}_${process.platform}-${process.arch}_${hash.digest('hex')}`;
const cacheRoot = join(root, 'node_modules/.cache/cadence-electron-native');
const cacheDir = join(cacheRoot, key);
const cachedBinding = join(cacheDir, 'better_sqlite3.node');
const output = join(root, 'dist-electron/native/better_sqlite3.node');

async function isFile(path) {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

if (await isFile(cachedBinding)) {
  console.log(`[electron-native] Cache hit: ${key}`);
} else {
  await mkdir(cacheRoot, { recursive: true });
  // Keep staging and header downloads in this worktree, including on failure.
  const staging = await mkdtemp(join(cacheRoot, 'staging-'));
  try {
    for (const input of inputs) {
      await cp(join(source, input), join(staging, input), { recursive: true });
    }
    if (compatibility.length) {
      const macrosPath = join(staging, 'src/util/macros.cpp');
      let macros = await readFile(macrosPath, 'utf8');
      for (const [before, after] of compatibility) {
        if (!macros.includes(before)) throw new Error('Unexpected better-sqlite3 compatibility source.');
        macros = macros.replace(before, after);
      }
      await writeFile(macrosPath, macros);
    }
    console.log(`[electron-native] Building better-sqlite3 ${sqliteVersion} for Electron ${electronVersion}`);
    const result = spawnSync(process.execPath, [
      require.resolve('node-gyp/bin/node-gyp.js'), 'rebuild',
      `--target=${electronVersion}`, '--dist-url=https://www.electronjs.org/headers',
      `--arch=${process.arch}`, `--devdir=${join(cacheRoot, 'headers')}`,
      '--release', '--jobs=2',
    ], { cwd: staging, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(`Electron native build failed (${result.signal ?? result.status}).`);
    }
    // Publish only a completed addon. Staging is on the same filesystem.
    await mkdir(cacheDir, { recursive: true });
    await rename(join(staging, 'build/Release/better_sqlite3.node'), cachedBinding);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
await mkdir(dirname(output), { recursive: true });
await copyFile(cachedBinding, output);
console.log(`[electron-native] Wrote ${output}`);
