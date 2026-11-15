import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChannelManager } from '../lib/manager.js'

const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

/** 从构建产物里取出三态映射函数直接执行，避免只断言字符串。 */
function iconVariant() {
  const start = client.indexOf('    function sessionIconVariant')
  const end = client.indexOf('    // 新旧两代 IM 前缀都要认')
  assert.ok(start > 0 && end > start, '产物里应有 sessionIconVariant')
  return new Function(`${client.slice(start, end)}\nreturn sessionIconVariant;`)()
}

function makeManager(t, options) {
  const dir = mkdtempSync(join(tmpdir(), 'im-session-icon-'))
  writeFileSync(join(dir, 'sessions.json'), JSON.stringify(options.sessions))
  writeFileSync(join(dir, 'channels.json'), JSON.stringify({
    channels: options.channels ?? { qq_1: { config: {} } },
    allowlist: {},
    pending: {},
  }))
  const manager = new ChannelManager({
    ctx: {
      permissionPresets: { names: ['standard'], defaultPreset: 'standard', optionOf: (name) => ({ value: name, name }) },
      // /new 走 router.create → agents.create + 工作区挂载；给最小可用桩。
      agents: {
        create: async () => ({ agent: { session: { append() {} }, followup() {} }, dispose: async () => {} }),
        get: () => undefined,
      },
      workspaceRegistry: { list: () => [{ path: dir, async attachSession() {} }] },
      workspaceController: { async *follow() { yield { value: { items: [{ workspaceId: 'w', path: dir, sessionIds: [] }], archivedSessionIds: [] } } } },
    },
    stateDir: dir,
    log: () => undefined,
    engineConfig: { cwd: dir, provider: 'p', model: 'm', agentPreset: 'standard', mergeTimeoutSecs: 1, permissionPreset: 'standard' },
    ...(options.notifyNonIm !== undefined ? { notifyNonIm: options.notifyNonIm } : {}),
  })
  t.after(() => {
    manager.disposeApi()
    rmSync(dir, { recursive: true, force: true })
  })
  return manager
}

const record = (sessionId, overrides = {}) => ({
  sessionId,
  channel: 'qq_1',
  kind: 'dm',
  chatId: 'owner',
  title: sessionId,
  updatedAt: new Date().toISOString(),
  ...overrides,
})

function sessionsOf(manager) {
  return manager.channelSessions().flatMap((group) => group.sessions)
}

test('图标三态映射：both=蓝、listen=白边透明、reply=白、都没有=默认品牌图标', () => {
  const variant = iconVariant()
  assert.equal(variant({ listening: true, responding: true }), 'both')
  assert.equal(variant({ listening: true, responding: false }), 'listen')
  assert.equal(variant({ listening: false, responding: true }), 'reply')
  assert.equal(variant({ listening: false, responding: false }), '')
  assert.equal(variant(undefined), '', '旧服务端不带状态时不改图标')
})

test('图标样式：三态分别用蓝色 / 白边透明 / 白色', () => {
  assert.match(client, /\[data-state="listen"\] svg \*\{fill:none!important;stroke:#fff!important/)
  assert.match(client, /\[data-state="reply"\] svg \*\{fill:#fff!important;stroke:none!important\}/)
  assert.match(client, /\[data-state="both"\] svg \*\{fill:var\(--ima-accent,#4b7cff\)!important;stroke:none!important\}/)
})

test('默认监听全局：绑定会话只算「单独响应」，不算单独监听', (t) => {
  const manager = makeManager(t, { sessions: { 'qq_1:dm:owner': record('s1') } })
  const [session] = sessionsOf(manager)
  assert.equal(session.listening, false, '全局监听开着时视作没有单独监听')
  assert.equal(session.responding, true)
})

test('关闭全局监听后：显式开启的绑定会话同时算单独监听与单独响应（蓝色）', (t) => {
  // 新会话默认不监听；要显示「单独监听」得显式打开（/notify on 或右键菜单）。
  const manager = makeManager(t, {
    sessions: { 'qq_1:dm:owner': record('s1') },
    channels: { qq_1: { config: { notifyEnabled: '0', notifyDefault: '0' } } },
  })
  manager.notifySessions.set('qq_1', 's1', { enabled: true })
  const [session] = sessionsOf(manager)
  assert.equal(session.listening, true)
  assert.equal(session.responding, true)
})

test('/disconnect 暂停响应后：只剩单独监听（白边透明），/new 换成默认状态', async (t) => {
  const manager = makeManager(t, {
    sessions: { 'qq_1:dm:owner': record('s1') },
    channels: { qq_1: { config: { notifyEnabled: '0', notifyDefault: '0' } } },
  })
  manager.notifySessions.set('qq_1', 's1', { enabled: true })
  manager.engine.router.disconnectChat('qq_1', 'dm', 'owner')
  let [session] = sessionsOf(manager)
  assert.equal(session.listening, true, '暂停响应不影响监听')
  assert.equal(session.responding, false)

  const oldId = session.sessionId
  await manager.engine.router.rotate('qq_1', 'dm', 'owner', '新会话')
  const all = sessionsOf(manager)
  // 旧会话被 /new 解绑（转入历史、detached）→ 两个状态都不算；新会话取而代之。
  assert.equal(all.find((item) => item.sessionId === oldId && !item.detached), undefined, '旧会话不再是当前绑定')
  const oldRecord = all.find((item) => item.sessionId === oldId)
  assert.equal(oldRecord.listening, false)
  assert.equal(oldRecord.responding, false)
  const fresh = all.find((item) => item.sessionId !== oldId)
  assert.ok(fresh)
  // 新会话默认不单独监听，也不再算「单独响应」（响应按聊天状态，这里是接续中的聊天）。
  assert.equal(fresh.listening, false)
  assert.equal(fresh.responding, true)
})

test('已解绑的旧记录：两个状态都不算，保持默认图标', (t) => {
  const manager = makeManager(t, {
    sessions: {
      'qq_1:dm:owner': record('s1'),
      'history:s0': record('s0', { detached: true }),
    },
    notifyNonIm: false,
  })
  const old = sessionsOf(manager).find((item) => item.sessionId === 's0')
  assert.equal(old.listening, false)
  assert.equal(old.responding, false)
})

test('静音的会话不算单独监听', (t) => {
  const manager = makeManager(t, { sessions: { 'qq_1:dm:owner': record('s1', { muted: true }) }, notifyNonIm: false })
  const [session] = sessionsOf(manager)
  assert.equal(session.listening, false)
  assert.equal(session.responding, true)
})
