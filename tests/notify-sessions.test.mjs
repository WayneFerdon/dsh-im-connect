import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChannelManager } from '../lib/manager.js'
import { NotifySessionStore } from '../lib/engine/notify-sessions.js'

test('监听名单落盘：开关、子 Agent 与标题都能读回；清开关不动子 Agent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'notify-sessions-'))
  try {
    const file = join(dir, 'notify-sessions.json')
    const store = new NotifySessionStore(file)
    assert.equal(store.get('qq_1', 's1'), undefined)
    assert.equal(store.set('qq_1', 's1', { enabled: true, subagent: false, title: '修登录' }), true)
    assert.equal(store.set('qq_1', 's1', { enabled: true }), false, '重复写入不产生变化')
    assert.equal(store.anyEnabled('s1'), true)

    const reloaded = new NotifySessionStore(file)
    assert.deepEqual(reloaded.get('qq_1', 's1'), { enabled: true, subagent: false, title: '修登录' })

    // /notify all 只清开关，子 Agent 与标题保留。
    assert.equal(reloaded.clearEnabled('qq_1'), 1)
    assert.deepEqual(reloaded.get('qq_1', 's1'), { subagent: false, title: '修登录' })
    assert.equal(reloaded.anyEnabled('s1'), false)

    reloaded.set('qq_1', 's2', { enabled: false })
    assert.equal(reloaded.anyEnabled('s1'), false)
    assert.equal(reloaded.clear('qq_1'), 2)
    assert.deepEqual(reloaded.list('qq_1'), [])
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).accounts, {})
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('名单文件损坏时回退为空，不让插件启动失败', () => {
  const dir = mkdtempSync(join(tmpdir(), 'notify-sessions-corrupt-'))
  try {
    const file = join(dir, 'notify-sessions.json')
    writeFileSync(file, '{ 不是 JSON', 'utf8')
    const store = new NotifySessionStore(file)
    assert.deepEqual(store.list('qq_1'), [])
    assert.equal(store.set('qq_1', 's1', { enabled: true }), true)
    assert.equal(new NotifySessionStore(file).anyEnabled('s1'), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeManager(t) {
  const dir = mkdtempSync(join(tmpdir(), 'notify-manager-'))
  writeFileSync(join(dir, 'sessions.json'), JSON.stringify({
    'qq_1:dm:owner': {
      sessionId: 's1', channel: 'qq_1', kind: 'dm', chatId: 'owner', title: '本聊天',
      updatedAt: new Date().toISOString(),
    },
  }))
  writeFileSync(join(dir, 'channels.json'), JSON.stringify({
    channels: { qq_1: { config: {} } },
    allowlist: {},
    pending: {},
  }))
  const manager = new ChannelManager({
    ctx: {
      permissionPresets: { names: ['standard'], defaultPreset: 'standard', optionOf: (name) => ({ value: name, name }) },
      agents: { create: async () => ({ agent: { session: { append() {} }, followup() {} }, dispose: async () => {} }), get: () => undefined },
      workspaceRegistry: { list: () => [] },
    },
    stateDir: dir,
    log: () => undefined,
    engineConfig: { cwd: dir, provider: 'p', model: 'm', agentPreset: 'standard', mergeTimeoutSecs: 1, permissionPreset: 'standard' },
  })
  manager.running.set('qq_1', { sendNotification: async () => 'active', stop: async () => {} })
  t.after(() => {
    manager.disposeApi()
    rmSync(dir, { recursive: true, force: true })
  })
  return { manager, dir }
}

test('/notify <id> 只监听该会话：全局关掉，已单独开启的兄弟会话保持', (t) => {
  const { manager, dir } = makeManager(t)
  // 新会话默认不监听：没有任何显式开关时谁都不推。
  assert.equal(manager.notifyTarget('s1'), undefined, '默认不监听')
  manager.toggleNotifyAll('qq_1')
  assert.ok(manager.notifyTarget('s1'), '全部开启后才会推')

  assert.deepEqual(manager.setNotifySession('qq_1', 's1', { enabled: true }, { exclusive: true }), { ok: true })
  assert.equal(manager.notifyStatus('qq_1').enabled, false, '只监听某个会话时账号全局开关关闭')
  assert.ok(manager.notifyTarget('s1'), '白名单里的会话照推')
  assert.equal(manager.notifyTarget('s2'), undefined, '其余未单独开启的会话不再推')

  // 再单独开一个：已开启的 s1 不受影响。
  manager.setNotifySession('qq_1', 's2', { enabled: true }, { exclusive: true })
  assert.equal(manager.notifyStatus('qq_1').watching, 2)
  assert.ok(manager.notifyTarget('s1'))
  assert.ok(manager.notifyTarget('s2'))
  assert.equal(manager.notifyTarget('s3'), undefined)

  // 落盘：重启后名单还在。
  const saved = JSON.parse(readFileSync(join(dir, 'notify-sessions.json'), 'utf8'))
  assert.deepEqual(Object.keys(saved.accounts.qq_1).sort(), ['s1', 's2'])
})

test('/notify all：全关或部分关时变全开，全开时变全关；子 Agent 设置不受影响', (t) => {
  const { manager } = makeManager(t)
  manager.setNotifySession('qq_1', 's1', { enabled: true, subagent: false }, { exclusive: true })

  // 部分关（全局关 + 一个白名单）→ 全开。
  assert.deepEqual(manager.toggleNotifyAll('qq_1'), { ok: true, listening: true })
  assert.equal(manager.notifyStatus('qq_1').enabled, true)
  assert.equal(manager.notifyStatus('qq_1').watching, 0, '全开时名单清空（跟随全局即可）')
  assert.ok(manager.notifyTarget('s1'))
  assert.ok(manager.notifyTarget('s2'))
  assert.deepEqual(manager.notifyStatus('qq_1').sessions, [{ sessionId: 's1', subagent: false }], '子 Agent 设置保留')

  // 全开 → 全关。
  assert.deepEqual(manager.toggleNotifyAll('qq_1'), { ok: true, listening: false })
  assert.equal(manager.notifyTarget('s1'), undefined)
  assert.equal(manager.notifyTarget('s2'), undefined)
})

test('子 Agent：全局与该会话两个开关都开着才监听', (t) => {
  const { manager } = makeManager(t)
  assert.equal(manager.subagentWatched('s1'), false, '全局默认不监听')

  manager.setNotify('qq_1', { subagent: true })
  assert.equal(manager.subagentWatched('s1'), true)
  assert.equal(manager.subagentWatched('s2'), true, '没写过单独开关的会话跟随全局')
  assert.equal(manager.subagentWatched(), true, '带不了父会话时按全局')

  manager.setNotifySession('qq_1', 's1', { subagent: false })
  assert.equal(manager.subagentWatched('s1'), false, '单独关掉后不推')
  assert.equal(manager.subagentWatched('s2'), true)

  // 全局关掉：单独开着也不推。
  manager.setNotifySession('qq_1', 's1', { subagent: true })
  manager.setNotify('qq_1', { subagent: false })
  assert.equal(manager.subagentWatched('s1'), false)
})

test('/notify reset 连会话级名单一起清空', (t) => {
  const { manager } = makeManager(t)
  manager.setNotifySession('qq_1', 's1', { enabled: true, subagent: false }, { exclusive: true, title: '标题' })
  manager.setNotify('qq_1', { reset: true })
  assert.equal(manager.notifyStatus('qq_1').enabled, true)
  assert.deepEqual(manager.notifyStatus('qq_1').sessions, [])
})

test('侧栏切换：监听写会话级开关，响应按聊天暂停/恢复', (t) => {
  const { manager } = makeManager(t)

  // 监听：显式开启后该会话立刻可推，关闭后不再推。
  assert.equal(manager.setSessionFlags('s1', { listening: true }).ok, true)
  assert.equal(manager.notifySessions.get('qq_1', 's1')?.enabled, true)
  assert.equal(manager.notifyTarget('s1')?.target.chatId, 'owner')
  assert.equal(manager.setSessionFlags('s1', { listening: false }).ok, true)
  assert.equal(manager.notifyTarget('s1'), undefined)

  // 响应：按聊天暂停，图标状态随之变化；恢复后回到可响应。
  assert.equal(manager.setSessionFlags('s1', { responding: false }).ok, true)
  assert.equal(manager.engine.router.isDisconnected('qq_1', 'dm', 'owner'), true)
  assert.equal(manager.channelSessions()[0]?.sessions[0]?.responding, false)
  assert.equal(manager.setSessionFlags('s1', { responding: true }).ok, true)
  assert.equal(manager.engine.router.isDisconnected('qq_1', 'dm', 'owner'), false)
  assert.equal(manager.channelSessions()[0]?.sessions[0]?.responding, true)

  // 没有接入聊天的会话不给改。
  assert.equal(manager.setSessionFlags('session-unknown', { listening: true }).ok, false)
})
