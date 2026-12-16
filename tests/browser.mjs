import { copyFile, mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'

import { runTests } from '@vscode/test-web'
import { build } from 'esbuild'

import { browserPlatform } from '../scripts/platform.mjs'

const folderPath = resolve('output/browser/workspace')
await mkdir(folderPath, { recursive: true })
for (const file of ['IEEE39.case.json', 'IEEE39.state.json'])
  await copyFile(resolve('cases', 'IEEE39', file), resolve(folderPath, file))
const watchdog = setTimeout(() => {
  console.error('Browser tests timed out.')
  process.exit(1)
}, 120_000)
const root = resolve('.')
const tests = resolve('output/browser/index.cjs')
await build({
  entryPoints: ['tests/browser/index.ts'],
  outfile: tests,
  bundle: true,
  platform: 'browser',
  format: 'cjs',
  target: 'es2022',
  external: ['vscode'],
  plugins: [browserPlatform],
})
await runTests({
  browserType: 'chromium',
  quality: 'stable',
  headless: true,
  extensionDevelopmentPath: root,
  extensionTestsPath: tests,
  folderPath,
  testRunnerDataDir: resolve('.vscode-test/web'),
  verbose: true,
})

clearTimeout(watchdog)
