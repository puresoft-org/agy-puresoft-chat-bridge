import assert from 'node:assert/strict'
import { test } from 'node:test'
import { botReplyParts, prepareBotOutgoingMessage } from '../vendor/bridge-core/bot-outgoing.ts'

const content = '  **进度** ' + '🌊海'.repeat(65)

test('extracts only the first summary line with a nonempty body and keeps Markdown indentation', () => {
  for (const header of ['摘要：  已   完成', '摘要: 已  完成', '[摘要：已  完成]', '【摘要】已 完成']) {
    assert.deepEqual(prepareBotOutgoingMessage(header + '\r\n  \r\n\r\n' + content), {
      content, summary: '已 完成',
    })
  }
  for (const text of ['摘要：' + content, '摘要：' + content + '\n \n', '摘要： \n' + content, '开头\n摘要：继续\n' + content]) {
    assert.equal(prepareBotOutgoingMessage(text).content, text)
  }
})

test('explicit summary takes precedence and both supplied and extracted summaries cap at 120 code points', () => {
  const body = '摘要：保留此行\n' + content
  const summary = '🌊'.repeat(120)
  assert.deepEqual(prepareBotOutgoingMessage(body, '  ' + summary + '超长'), { content: body, summary })
  assert.deepEqual(prepareBotOutgoingMessage('摘要：' + summary + '超长\n' + content), { content, summary })
  assert.deepEqual(prepareBotOutgoingMessage('短', ' 明确\n  指定 '), { content: '短', summary: '明确 指定' })
  assert.deepEqual(prepareBotOutgoingMessage(body, ' \t  '), { content, summary: '保留此行' })
})

test('short messages pass through exactly at the trimmed Chinese and emoji limit', () => {
  for (const text of ['摘要：不要剥离\n短消息', ' \t中文 \n', '  ' + '🌊'.repeat(120) + '  ', ' 字'.repeat(60), '文'.repeat(120) + ' \n']) {
    assert.deepEqual(prepareBotOutgoingMessage(text), { content: text })
  }
  for (const char of ['🌊', '文']) {
    const long = '  ' + char.repeat(121) + '  '
    assert.deepEqual(prepareBotOutgoingMessage(long), { content: long, summary: char.repeat(99) + '…' })
  }
})

test('fallback uses the first readable sentence without fences, list markers, formatting, URLs or excess space', () => {
  const prefix = ['```ts', 'const code = true', '```', '~~~', 'more code', '~~~', ''].join('\n')
  for (const line of [
    '## **完成**   [登录](https://example.com/login_(v2))  验证。详情如下',
    '- [x] 完成   登录 `验证`！详情如下',
    '1. 完成 登录 https://example.com/ 验证',
  ]) {
    const text = prefix + line + '\n\n' + content
    assert.deepEqual(prepareBotOutgoingMessage(text), { content: text, summary: '完成 登录 验证…' })
  }
  for (const text of ['```ts\n' + content + '\n```', 'https://example.org/' + 'a'.repeat(130)]) {
    assert.equal(prepareBotOutgoingMessage(text).summary, '查看完整消息…')
  }
})

test('splits after header extraction and summarizes every long continuation without stripping literal headers', () => {
  const first = '猫'.repeat(32767) + '🍏'
  const second = '摘要：保留\n' + '云'.repeat(32762)
  const parts = [...botReplyParts('摘要：总体进度\n\n' + first + second + '完成')]
  assert.deepEqual(parts, [
    { content: first, summary: '总体进度' },
    { content: second, summary: '摘要：保留…' },
    { content: '完成' },
  ])
})
