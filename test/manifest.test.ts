import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  createMcpConfig,
  createPluginManifest,
  createSidecarManifest,
  validatePluginManifest,
  validateSidecarManifest,
} from '../src/manifest.ts'
import { PLUGIN_DISPLAY_NAME, PLUGIN_NAME, PLUGIN_SCHEMA_URL, SERVER_NAME } from '../src/types.ts'

test('Plugin, MCP, and Sidecar manifests match emitted files and conform to Antigravity schemas', () => {
  const manifest = createPluginManifest()
  const onDiskPlugin = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'))
  assert.deepEqual(onDiskPlugin, manifest)
  assert.deepEqual(validatePluginManifest(manifest), [])
  assert.equal(manifest.$schema, PLUGIN_SCHEMA_URL)
  assert.equal(manifest.name, PLUGIN_NAME)
  assert.equal(manifest.displayName, PLUGIN_DISPLAY_NAME)

  const mcp = createMcpConfig()
  const onDiskMcp = JSON.parse(readFileSync(new URL('../mcp_config.json', import.meta.url), 'utf8'))
  assert.deepEqual(onDiskMcp, mcp)
  assert.equal(mcp.mcpServers[SERVER_NAME].command, 'node')
  assert.deepEqual(mcp.mcpServers[SERVER_NAME].args, ['${PLUGIN_ROOT}/bundle/server.js'])

  const sidecar = createSidecarManifest()
  const onDiskSidecar = JSON.parse(readFileSync(new URL('../sidecars/bot-bridge/sidecar.json', import.meta.url), 'utf8'))
  assert.deepEqual(onDiskSidecar, sidecar)
  assert.deepEqual(validateSidecarManifest(sidecar), [])
  assert.equal(sidecar.command, 'node')
  assert.deepEqual(sidecar.args, ['main.mjs'])
  assert.equal(sidecar.restart_policy, 'always')
})

test('Manifest validators reject invalid brand prefixes and unknown sidecar keys', () => {
  const badPlugin = {
    ...createPluginManifest(),
    name: 'antigravity-bot-bridge',
    extraUnknown: 123,
  }
  const pluginErrs = validatePluginManifest(badPlugin)
  assert.ok(pluginErrs.some(e => e.includes('unknown top-level field')))
  assert.ok(pluginErrs.some(e => e.includes('must not start with Antigravity')))

  const badSidecar = {
    ...createSidecarManifest(),
    restart_policy: 'invalid',
    unknownKey: true,
  }
  const sidecarErrs = validateSidecarManifest(badSidecar)
  assert.ok(sidecarErrs.some(e => e.includes('unknown field')))
  assert.ok(sidecarErrs.some(e => e.includes('restart_policy')))
})
