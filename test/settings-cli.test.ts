import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildAgyCliArgs, LocalAgyCli } from '../src/agy-cli.ts'
import { isValidBotToken, parseBridgeConfig } from '../src/settings.ts'
import type { BotMapping } from '../src/types.ts'

test('parseBridgeConfig validates HTTPS, whitelist usernames, duplicate Bot IDs, and legacy orcaBot migration', () => {
  const parsed = parseBridgeConfig({
    serverUrl: 'https://chat.puresoft.dpdns.org/',
    allowedUsernames: '@Young, alice_1, YOUNG',
    allowAllGroupMembers: true,
    panelTitle: '  大力 Bot  ',
    botMappings: [
      { id: 'dali4', orcaBot: '大力 4 号', defaultMode: 'home', permissionMode: 'auto', effort: 'high' },
    ],
  })

  assert.equal(parsed.config.serverUrl, 'https://chat.puresoft.dpdns.org')
  assert.equal(parsed.config.panelTitle, '大力 Bot')
  assert.deepEqual(parsed.allowed, ['young', 'alice_1'])
  assert.equal(parsed.config.botMappings[0].name, '大力 4 号')
  assert.equal(parsed.config.botMappings[0].permissionMode, 'auto')

  assert.throws(
    () => parseBridgeConfig({ serverUrl: 'http://remote.example.com/chat', allowedUsernames: 'young' }),
    /HTTPS/,
  )
  assert.throws(
    () => parseBridgeConfig({ allowAllGroupMembers: true, allowedUsernames: '' }),
    /白名单管理员/,
  )
  assert.throws(
    () => parseBridgeConfig({
      allowedUsernames: 'young',
      botMappings: [
        { id: 'dup', name: 'A', defaultMode: 'home' },
        { id: 'dup', name: 'B', defaultMode: 'dedicated' },
      ],
    }),
    /重复/,
  )

  assert.equal(isValidBotToken('psb_valid_Token-123'), true)
  assert.equal(isValidBotToken('psc_personal_key'), false)
})

test('buildAgyCliArgs enforces --sandbox and strips elevated permissions for untrusted group members', () => {
  const bot: BotMapping = {
    id: 'coder',
    name: 'Coder',
    defaultMode: 'dedicated',
    workspace: 'D:\\Repo',
    agent: 'reviewer',
    model: 'pro',
    effort: 'high',
    permissionMode: 'skip-permissions',
  }

  const trustedArgs = buildAgyCliArgs({
    bot,
    conversationId: 'conv-123',
    questionDir: 'C:\\Temp\\q1',
    trusted: true,
  })
  assert.ok(trustedArgs.includes('--dangerously-skip-permissions'))
  assert.ok(trustedArgs.includes('--disable-slash-commands'))
  assert.ok(trustedArgs.includes('conv-123'))
  assert.ok(trustedArgs.includes('D:\\Repo'))

  const autoAdminArgs = buildAgyCliArgs({
    bot: { ...bot, permissionMode: 'auto', workspace: undefined },
    conversationId: 'conv-123',
    questionDir: 'C:\\Temp\\q1',
    trusted: true,
  })
  assert.ok(autoAdminArgs.includes('--mode') && autoAdminArgs.includes('auto'))
  assert.ok(!autoAdminArgs.includes('--sandbox'), 'Whitelisted admin in auto mode must not be forced into --sandbox')

  const untrustedArgs = buildAgyCliArgs({
    bot,
    conversationId: 'conv-123',
    questionDir: 'C:\\Temp\\q1',
    trusted: false,
  })
  assert.ok(untrustedArgs.includes('--sandbox'), 'Untrusted group member must always run in --sandbox')
  assert.ok(!untrustedArgs.includes('--dangerously-skip-permissions'), 'Untrusted member must never skip permissions')
  assert.ok(!untrustedArgs.includes('--mode'), 'Untrusted member must not inherit accept-edits/auto mode')
})

test('LocalAgyCli parses stream-json deltas and recovers automatically when a saved conversation was deleted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'puresoft-agy-cli-test-'))
  try {
    const scriptJs = join(dir, 'mock-agy.mjs')
    await writeFile(scriptJs, [
      "import { createInterface } from 'node:readline'",
      "const convIdx = process.argv.indexOf('--conversation')",
      "const conv = convIdx !== -1 ? process.argv[convIdx + 1] : ''",
      "const rl = createInterface({ input: process.stdin })",
      "for await (const line of rl) {",
      "  if (!line.trim()) continue",
      "  if (conv === 'deleted-conv-id') {",
      "    console.log(JSON.stringify({ event: 'result', result: { conversation_id: '', status: 'ERROR', error: 'conversation deleted-conv-id not found' } }))",
      "    process.exit(1)",
      "  }",
      "  const id = conv || 'fresh-conv-99'",
      "  console.log(JSON.stringify({ event: 'init', conversation_id: id, init: {} }))",
      "  console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: id, step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '第一段' } }))",
      "  console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: id, step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '第二段' } }))",
      "  console.log(JSON.stringify({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: '第一段第二段', duration_seconds: 0.4 } }))",
      "  process.exit(0)",
      "}",
    ].join('\n'), 'utf8')

    let wrapper = scriptJs
    if (process.platform === 'win32') {
      wrapper = join(dir, 'mock-agy.cmd')
      await writeFile(wrapper, `@echo off\r\n"${process.execPath}" "${scriptJs}" %*\r\n`, 'utf8')
    } else {
      wrapper = join(dir, 'mock-agy.sh')
      await writeFile(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${scriptJs}" "$@"\n`, { mode: 0o755 })
    }

    const cli = new LocalAgyCli(wrapper)
    const deltas: string[] = []
    const res = await cli.runTurn({
      bot: { id: 'b1', name: 'Bot', defaultMode: 'dedicated' },
      promptText: '测试问题',
      questionDir: dir,
      conversationId: 'deleted-conv-id',
      trusted: true,
      signal: new AbortController().signal,
      onTextDelta: delta => deltas.push(delta),
    })

    assert.equal(res.conversationId, 'fresh-conv-99')
    assert.equal(res.response, '第一段第二段')
    assert.deepEqual(deltas, ['第一段', '第二段'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
