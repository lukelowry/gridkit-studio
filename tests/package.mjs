/** Installs the packaged VSIX into a fresh VS Code, checks its contents, and runs the host suites
 *  against it. */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { downloadAndUnzipVSCode } from '@vscode/test-electron'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const vsix = join(root, 'dist', manifest.name + '-' + manifest.version + '.vsix')
await mkdir(join(root, 'output'), { recursive: true })
const scratch = await mkdtemp(join(root, 'output', 'packaged-'))
const extensions = join(scratch, 'extensions')
const profile = join(scratch, 'profile')
await mkdir(extensions)
const executable =
  process.env.VSCODE_EXECUTABLE_PATH ??
  (await downloadAndUnzipVSCode({
    version: process.env.VSCODE_VERSION ?? manifest.engines.vscode.replace(/^\^/, ''),
    reporter: { report() {}, error: (error) => console.error(error) },
  }))
// Run VS Code's cli.js with its own executable; test-electron's CLI path is a .cmd on Windows,
// which needs a shell.
const app = join('resources', 'app', 'out', 'cli.js')
const cli = [
  join(dirname(executable), app),
  join(dirname(executable), '..', 'Resources', 'app', 'out', 'cli.js'),
  // On Windows it is in a folder named after the commit.
  ...(await readdir(dirname(executable))).map((name) => join(dirname(executable), name, app)),
].find((candidate) => existsSync(candidate))
assert.ok(cli, 'No VS Code CLI beside ' + executable)

const run = (executable, args, env) =>
  new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: root,
      env: { ...process.env, ...env },
      stdio: 'inherit',
      windowsHide: true,
    })
    child.once('error', reject)
    child.once('close', (code) =>
      code === 0 ? resolve() : reject(new Error('Process exited ' + code)),
    )
  })
/** Fails if the VSIX ships node_modules (the bundles include dependencies) or a schema file. */
async function verify(directory) {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, item.name)
    if (item.isDirectory()) {
      assert.notEqual(item.name, 'node_modules')
      await verify(path)
    } else assert.ok(!item.name.endsWith('.schema.json'), 'Unexpected authored schema in VSIX')
  }
}

try {
  await run(
    executable,
    [
      cli,
      '--install-extension',
      vsix,
      '--force',
      '--extensions-dir',
      extensions,
      '--user-data-dir',
      profile,
    ],
    // VS Code's CLI warns about its own url.parse() on every install.
    { ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--no-deprecation' },
  )
  const installed = (await readdir(extensions)).find((name) =>
    name.startsWith(manifest.publisher + '.' + manifest.name + '-'),
  )
  assert.ok(installed, 'VSIX was not installed')
  const target = resolve(extensions, installed)
  const packaged = JSON.parse(await readFile(join(target, 'package.json'), 'utf8'))
  assert.deepEqual(packaged.dependencies, manifest.dependencies)
  assert.equal(packaged.version, manifest.version)
  assert.equal(packaged.engines.vscode, manifest.engines.vscode)
  await verify(target)
  for (const icon of ['mapping', 'scale'])
    for (const theme of ['light', 'dark'])
      assert.ok(
        (await readFile(join(target, 'assets', 'icons', icon + '-' + theme + '.svg'))).length,
      )
  assert.deepEqual(
    (await readdir(join(target, 'dist'))).filter((name) => /\.(cjs|mjs)$/.test(name)).sort(),
    ['extension.cjs', 'solver.mjs', 'worker.mjs'],
    'Ship the extension, results worker, and isolated WASM solver worker',
  )
  for (const asset of [
    'browser/extension.cjs',
    'browser/worker.mjs',
    'browser/solver.mjs',
    'solver/DynamicSimulation.mjs',
    'solver/DynamicSimulation.wasm',
    'solver/build.json',
    'solver/component-manifest.json',
    'licenses/zod.md',
    'webview/latkit.wasm',
    'webview/latkit_jobs_bg.wasm',
    'webview/download.js',
    'webview/latkit-worker.js',
    'licenses/latkit-NOTICES.md',
    'licenses/latkit-THIRD_PARTY.md',
    'webview/maps/natural-earth.geojson.gz',
  ]) {
    assert.ok(
      (await readFile(join(target, 'dist', asset))).byteLength > 0,
      'Missing packaged asset: ' + asset,
    )
  }
  // Flags such as --untrusted are passed through to launch.mjs.
  const flags = process.argv.slice(2).filter((arg) => arg.startsWith('--'))
  const entries = process.argv.slice(2).filter((arg) => !arg.startsWith('--'))
  if (!entries.length) entries.push('tests/host/wasm.ts', 'tests/host/index.ts')
  for (const entry of entries)
    await run(process.execPath, [join(root, 'tests/launch.mjs'), ...flags, entry], {
      ELECTRON_RUN_AS_NODE: undefined,
      VSCODE_EXECUTABLE_PATH: executable,
      GRIDKIT_TEST_EXTENSION_PATH: target,
      GRIDKIT_TEST_OUTPUT: scratch,
    })
  console.log('Installed VSIX verified:', vsix)
} finally {
  for (const directory of [extensions, profile])
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(
      (error) => console.warn('Kept ' + directory + ': ' + error.message),
    )
}
