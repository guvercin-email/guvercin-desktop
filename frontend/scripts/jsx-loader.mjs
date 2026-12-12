import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { transformAsync } from '@babel/core'

export async function load(url, context, nextLoad) {
  // Stylesheets have no meaning under node; components still import them.
  if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true }
  if (!url.startsWith('file:') || !url.endsWith('.jsx')) return nextLoad(url, context)
  const source = await readFile(new URL(url), 'utf8')
  const { code } = await transformAsync(source, {
    filename: fileURLToPath(url),
    babelrc: false,
    configFile: false,
    presets: [['@babel/preset-react', { runtime: 'automatic' }]],
  })
  return { format: 'module', source: code, shortCircuit: true }
}
