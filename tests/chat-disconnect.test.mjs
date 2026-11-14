import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatDisconnectStore } from '../lib/engine/chat-disconnect.js'

test('断开状态落盘：重启后仍然有效，重新接入后清除', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-disconnect-'))
  try {
    const file = join(dir, 'disconnected.json')
    const first = new ChatDisconnectStore(file)
    assert.equal(first.has('qq_1:dm:owner'), false)
    assert.equal(first.set('qq_1:dm:owner', true, 'D:/work/project'), true)
    assert.equal(first.has('qq_1:dm:owner'), true)
    assert.equal(first.set('qq_1:dm:owner', true, 'D:/work/project'), false, '重复写入不产生变化')

    // 新实例（模拟重启 DSH）读回同一份状态与工作区。
    const second = new ChatDisconnectStore(file)
    assert.equal(second.has('qq_1:dm:owner'), true)
    assert.equal(second.cwdFor('qq_1:dm:owner'), 'D:/work/project')

    assert.equal(second.set('qq_1:dm:owner', false), true)
    const third = new ChatDisconnectStore(file)
    assert.equal(third.has('qq_1:dm:owner'), false)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).chats, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('状态文件损坏时回退为空并保留备份，不让插件启动失败', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-disconnect-corrupt-'))
  try {
    const file = join(dir, 'disconnected.json')
    writeFileSync(file, '{ 不是 JSON', 'utf8')
    const store = new ChatDisconnectStore(file)
    assert.equal(store.has('a:dm:b'), false)
    assert.equal(store.set('a:dm:b', true), true)
    assert.equal(new ChatDisconnectStore(file).has('a:dm:b'), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
