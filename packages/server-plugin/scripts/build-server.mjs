import { build } from 'esbuild'
import { execSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'

mkdirSync('lib', { recursive: true })

await build({
  entryPoints: ['src/index.ts'],
  outfile: 'lib/index.js',
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  keepNames: true,
  external: [
    'koishi',
    '@koishijs/*',
    'koishi-plugin-*',
    '@cordisjs/*',
    '@satorijs/*',
    'undici',
  ],
})

execSync('npx tsc -p tsconfig.json', { stdio: 'inherit' })
console.log('[build-server] lib/index.js + declarations built successfully.')
