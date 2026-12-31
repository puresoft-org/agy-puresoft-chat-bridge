import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import {
  createMcpConfig,
  createPluginManifest,
  createSidecarManifest,
  validatePluginManifest,
  validateSidecarManifest,
} from '../src/manifest.ts'

const MAX_HTML_BYTES = 10 * 1024 * 1024
const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const bundleDir = join(rootDir, 'bundle')
const sidecarDir = join(rootDir, 'sidecars', 'bot-bridge')

function escapeInlineTag(source, tagName) {
  return source.replace(new RegExp(`</${tagName}`, 'gi'), `<\\/${tagName}`)
}

async function computeSourceBuildHash() {
  const hash = createHash('sha256')
  for (const dir of ['src', 'vendor/bridge-core', 'vendor/bridge-core/sdk']) {
    const names = (await readdir(join(rootDir, dir))).filter(name => /\.(ts|css|html)$/.test(name)).sort()
    for (const name of names) {
      hash.update(dir + '/' + name + '\0')
      hash.update(await readFile(join(rootDir, dir, name)))
    }
  }
  return hash.digest('hex').slice(0, 16)
}

async function buildBridgePlugin() {
  await Promise.all([
    mkdir(bundleDir, { recursive: true }),
    mkdir(sidecarDir, { recursive: true }),
  ])

  const buildHash = await computeSourceBuildHash()
  const bridgeOut = join(bundleDir, 'bridge.js')
  const serverOut = join(bundleDir, 'server.js')
  const previous = await readFile(bridgeOut, 'utf8').catch(() => '')
  const stamp = previous.match(/^\/\/ Puresoft Bot Bridge build ([a-f0-9]{16}) (\d+)$/m)
  const buildTime = stamp?.[1] === buildHash ? Number(stamp[2]) : Date.now()

  // 1. Validate & emit plugin.json, mcp_config.json, and sidecars/bot-bridge/{sidecar.json,main.mjs}
  const manifest = createPluginManifest()
  const manifestErrors = validatePluginManifest(manifest)
  if (manifestErrors.length) {
    throw new Error('Invalid plugin.json:\n- ' + manifestErrors.join('\n- '))
  }
  const sidecarManifest = createSidecarManifest()
  const sidecarErrors = validateSidecarManifest(sidecarManifest)
  if (sidecarErrors.length) {
    throw new Error('Invalid sidecar.json:\n- ' + sidecarErrors.join('\n- '))
  }
  const mcpConfig = createMcpConfig()

  const manifestPath = join(rootDir, 'plugin.json')
  const mcpConfigPath = join(rootDir, 'mcp_config.json')
  const sidecarJsonPath = join(sidecarDir, 'sidecar.json')
  const sidecarEntryPath = join(sidecarDir, 'main.mjs')

  await Promise.all([
    writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8'),
    writeFile(mcpConfigPath, JSON.stringify(mcpConfig, null, 2) + '\n', 'utf8'),
    writeFile(sidecarJsonPath, JSON.stringify(sidecarManifest, null, 2) + '\n', 'utf8'),
    writeFile(sidecarEntryPath, "process.env.PURESOFT_IS_SIDECAR = '1'\nawait import('../../bundle/bridge.js')\n", 'utf8'),
  ])

  const tsconfigPath = join(rootDir, 'tsconfig.json')
  const commonDefine = {
    __PURESOFT_BUILD_HASH__: JSON.stringify(buildHash),
    __PURESOFT_BUILD_TIME__: String(buildTime),
  }
  const banner = {
    js: `// Puresoft Bot Bridge build ${buildHash} ${buildTime}`,
  }

  // 2. Bundle background Sidecar / headless daemon (`bundle/bridge.js`) and stdio MCP server (`bundle/server.js`)
  await Promise.all([
    build({
      entryPoints: [join(rootDir, 'src', 'bridge-main.ts')],
      outfile: bridgeOut,
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'esm',
      tsconfig: tsconfigPath,
      minify: false,
      sourcemap: false,
      define: commonDefine,
      banner,
    }),
    build({
      entryPoints: [join(rootDir, 'src', 'server-main.ts')],
      outfile: serverOut,
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'esm',
      tsconfig: tsconfigPath,
      minify: false,
      sourcemap: false,
      define: commonDefine,
      banner,
    }),
  ])

  // 3. Bundle single-file MCP App control panel (`bundle/app.html`)
  const jsBundle = await build({
    entryPoints: [join(rootDir, 'src', 'panel-ui.ts')],
    bundle: true,
    write: false,
    platform: 'browser',
    target: 'es2022',
    format: 'esm',
    tsconfig: tsconfigPath,
    minify: true,
    sourcemap: false,
  })
  const jsCode = jsBundle.outputFiles[0]?.text ?? ''
  if (!jsCode.trim()) throw new Error('Panel JS bundle is empty')

  const [baseHtml, baseCss] = await Promise.all([
    readFile(join(rootDir, 'src', 'panel.html'), 'utf8'),
    readFile(join(rootDir, 'src', 'panel.css'), 'utf8'),
  ])

  const cssBundle = await build({
    stdin: {
      contents: baseCss,
      loader: 'css',
      resolveDir: join(rootDir, 'src'),
    },
    bundle: true,
    write: false,
    minify: true,
  })
  const cssCode = cssBundle.outputFiles[0]?.text ?? ''

  const cssLinkRe = /<link\s+rel=["']stylesheet["']\s+href=["']\.\/panel\.css["']\s*\/?>/i
  const scriptTagRe = /<script\s+type=["']module["']\s+src=["']\.\/panel-ui\.ts["']\s*><\/script>/i
  if (!cssLinkRe.test(baseHtml)) throw new Error('Expected stylesheet link in panel.html')
  if (!scriptTagRe.test(baseHtml)) throw new Error('Expected panel-ui.ts script tag in panel.html')

  const inlinedHtml = baseHtml
    .replace(cssLinkRe, () => `<style>${escapeInlineTag(cssCode, 'style')}</style>`)
    .replace(scriptTagRe, () => `<script type="module">${escapeInlineTag(jsCode, 'script')}</script>`)

  const htmlBytes = Buffer.byteLength(inlinedHtml, 'utf8')
  if (htmlBytes >= MAX_HTML_BYTES) {
    throw new Error(`app.html exceeds 10 MiB Antigravity MCP App limit (${htmlBytes} bytes)`)
  }

  const htmlOut = join(bundleDir, 'app.html')
  await writeFile(htmlOut, inlinedHtml, 'utf8')

  const [bridgeStat, serverStat, htmlStat] = await Promise.all([
    stat(bridgeOut),
    stat(serverOut),
    stat(htmlOut),
  ])

  console.log('Built Google Antigravity Bot Bridge plugin into:', rootDir)
  console.log(`  buildHash       : ${buildHash}`)
  console.log(`  bundle/bridge.js: ${(bridgeStat.size / 1024).toFixed(1)} KiB`)
  console.log(`  bundle/server.js: ${(serverStat.size / 1024).toFixed(1)} KiB`)
  console.log(`  bundle/app.html : ${(htmlStat.size / 1024).toFixed(1)} KiB (limit 10240 KiB)`)
}

await buildBridgePlugin()
