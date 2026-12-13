// 非 IM 会话通知：格式化、去重、限流、通路回退与网关接线。
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_NOTIFY_EVENTS,
  SessionNotifier,
  formatPendingNotice,
  formatTurnNotice,
  parseNotifyEvents,
  shortSessionId,
} from '../lib/engine/session-notify.js'
import { ImEngine } from '../lib/engine/gateway.js'
import { SessionMapStore } from '../lib/engine/session-store.js'
import { SeenStore } from '../lib/engine/seen-store.js'

const flush = () => new Promise(resolve => setImmediate(resolve))

function channel(sent, mode = 'active') {
  return {
    id: 'qq_1',
    label: 'QQ',
    maxMessageLength: 2000,
    start() {},
    stop() {},
    status: () => '已连接',
    setMessageHandler() {},
    async send() { assert.fail('非 IM 会话不应走被动回复的 send') },
    async sendNotification(chatId, text) {
      sent.push({ chatId, text })
      if (mode instanceof Error) throw mode
      return mode
    },
  }
}

function notifier(options = {}) {
  const sent = []
  const target = { channelId: 'qq_1', chatId: 'owner-1', kind: 'dm' }
  const instance = new SessionNotifier({
    resolveTarget: options.resolveTarget ?? (() => ({ target, channel: options.channel ?? channel(sent, options.mode) })),
    isImBound: options.isImBound ?? (() => false),
    ...(options.isSuppressed ? { isSuppressed: options.isSuppressed } : {}),
    ...(options.events ? { events: options.events } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.minIntervalMs !== undefined ? { minIntervalMs: options.minIntervalMs } : {}),
    // 静默期在用例里默认关掉：只有专门验证「开新轮作废」的用例才需要它。
    ...(options.settleMs !== undefined ? { settleMs: options.settleMs } : { settleMs: 0 }),
    ...(options.windowLimit !== undefined ? { windowLimit: options.windowLimit, windowMs: options.windowMs ?? 60_000 } : {}),
    ...(options.bodyChars !== undefined ? { bodyChars: options.bodyChars } : {}),
    ...(options.includeSubagent !== undefined ? { includeSubagent: options.includeSubagent } : {}),
    ...(options.sendInteractive ? { sendInteractive: options.sendInteractive } : {}),
    log: options.log ?? (() => {}),
  })
  return { notifier: instance, sent, target }
}

function turn(sessionId, turnNumber, { text = '结果正文', reason = { kind: 'completed' }, title } = {}) {
  const session = title ? { id: sessionId, title } : { id: sessionId }
  return [
    { session, event: { type: 'turn/start', data: { turn: turnNumber } } },
    { session, event: { type: 'tool/call', data: { turn: turnNumber, name: 'bash', callId: `c-${turnNumber}` } } },
    { session, event: { type: 'assistant/message', data: { turn: turnNumber, message: { content: [{ type: 'text', text }] } } } },
    { session, event: { type: 'turn/end', data: { turn: turnNumber, reason } } },
  ]
}

async function play(instance, events) {
  for (const item of events) instance.observe(item.session, item.event)
  await flush()
}

test('通知正文把结论、摘要与会话信息放在一眼能看完的位置', () => {
  const text = formatTurnNotice({ kind: 'end', sessionId: 'session-01234567-89ab', title: '修登录超时', durationMs: 62_000, tools: 3, summary: '已把超时改成指数退避。' })
  assert.match(text, /^\[完成\] 修登录超时$/m)
  assert.match(text, /已把超时改成指数退避。/)
  assert.match(text, /工具 3 次/)
  assert.match(text, /用时 1 分 2 秒/)
  assert.match(text, new RegExp(`会话 ${shortSessionId('session-01234567-89ab')}`))
})

test('失败通知带原因，停止通知不复述成功文案', () => {
  const failed = formatTurnNotice({ kind: 'error', sessionId: 's-1', title: '跑测试', error: '模型调用失败', summary: '' })
  assert.match(failed, /^\[失败\] 跑测试$/m)
  assert.match(failed, /原因：模型调用失败/)
  const stopped = formatTurnNotice({ kind: 'abort', sessionId: 's-1' })
  assert.match(stopped, /^\[已停止\] 会话 /m)
  assert.doesNotMatch(stopped, /\[完成\]/)
})

test('超长输出被收敛，不把整篇回答塞进一条通知', () => {
  const text = formatTurnNotice({ kind: 'end', sessionId: 's-1', summary: 'x'.repeat(2000) })
  const body = text.split('\n\n')[1] ?? ''
  assert.ok(Array.from(body).length <= 601, `摘要长度 ${Array.from(body).length}`)
  assert.ok(body.endsWith('…'))
})

test('等待审批只做提醒，并说明去网页处理', () => {
  const text = formatPendingNotice({ kind: 'approval', sessionId: 's-9', title: '部署', tool: 'bash', reason: '需要写权限' })
  assert.match(text, /^\[等待审批\] 部署$/m)
  assert.match(text, /工具：bash/)
  assert.match(text, /原因：需要写权限/)
  assert.match(text, /请在网页打开该会话处理/)
  assert.match(formatPendingNotice({ kind: 'question', sessionId: 's-9', prompt: '选哪个分支？' }), /^\[等待回答\] 会话 /m)
})

test('事件开关按配置解析，未知项忽略', () => {
  assert.deepEqual(parseNotifyEvents(undefined), DEFAULT_NOTIFY_EVENTS)
  assert.deepEqual(parseNotifyEvents('end, error ,aborted'), { end: true, error: true, abort: true, maxTokens: false, pending: false })
  assert.deepEqual(parseNotifyEvents('max-tokens,plan'), { end: false, error: false, abort: false, maxTokens: true, pending: true })
  assert.deepEqual(parseNotifyEvents(''), { end: false, error: false, abort: false, maxTokens: false, pending: false })
  assert.deepEqual(parseNotifyEvents('bogus'), { end: false, error: false, abort: false, maxTokens: false, pending: false })
})

test('非 IM 会话回合结束后主动推送一条，重放同一回合不重复', async () => {
  const { notifier: instance, sent } = notifier()
  const events = turn('session-a', 1, { title: '整理待办' })
  await play(instance, events)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].chatId, 'owner-1')
  assert.match(sent[0].text, /\[完成\] 整理待办/)
  // 事件重放（宿主补发历史）不应再推一次。
  await play(instance, events)
  assert.equal(sent.length, 1)
})

test('已有 IM 绑定的会话完全交给原被动回复', async () => {
  const { notifier: instance, sent } = notifier({ isImBound: () => true })
  await play(instance, turn('im:qq:dm:1700000000000:owner-1', 1))
  assert.equal(sent.length, 0)
})

test('回合进行中才建立绑定，也不再重复推送', async () => {
  let bound = false
  const { notifier: instance, sent } = notifier({ isImBound: () => bound })
  const events = turn('session-b', 2)
  for (const item of events.slice(0, -1)) instance.observe(item.session, item.event)
  bound = true
  instance.observe(events.at(-1).session, events.at(-1).event)
  await flush()
  assert.equal(sent.length, 0)
})

test('失败与停止按开关分别推送', async () => {
  const errors = notifier({ events: () => ({ end: false, error: true, abort: false, maxTokens: false, pending: false }) })
  await play(errors.notifier, turn('session-c', 1, { reason: { kind: 'error', error: { message: '超时' } } }))
  assert.equal(errors.sent.length, 1)
  assert.match(errors.sent[0].text, /原因：超时/)
  await play(errors.notifier, turn('session-c', 2, { reason: { kind: 'aborted', reason: { kind: 'user' } } }))
  assert.equal(errors.sent.length, 1)
})

test('同一会话连发通知受冷却限制，批量任务不刷屏', async () => {
  let clock = 1_000_000
  const { notifier: instance, sent } = notifier({ now: () => clock, minIntervalMs: 5_000, windowLimit: 10 })
  await play(instance, turn('session-d', 1))
  clock += 1_000
  await play(instance, turn('session-d', 2))
  assert.equal(sent.length, 1, '冷却期内的第二个回合应被丢弃')
  clock += 10_000
  await play(instance, turn('session-d', 3))
  assert.equal(sent.length, 2)
})

test('全局窗口上限挡住多会话同时收口', async () => {
  let clock = 1_000_000
  const { notifier: instance, sent } = notifier({ now: () => clock, minIntervalMs: 0, windowLimit: 2 })
  for (const id of ['s-1', 's-2', 's-3']) {
    await play(instance, turn(id, 1))
    clock += 10
  }
  assert.equal(sent.length, 2)
})

test('主动推送不可用时记下被动回复，两条通路都不通时保留失败原因', async () => {
  const passive = notifier({ mode: 'passive' })
  await play(passive.notifier, turn('session-e', 1))
  assert.equal(passive.notifier.status().mode, 'passive')

  const broken = notifier({ mode: new Error('QQ 主动推送被平台拒绝，且当前没有可借用的被动回复 msg_id') })
  await play(broken.notifier, turn('session-f', 1))
  assert.match(broken.notifier.status().failure?.reason ?? '', /没有可借用的被动回复/)
  assert.equal(broken.notifier.status().failure?.sessionId, 'session-f')
})

test('解除绑定或静音的会话不再推送', async () => {
  const { notifier: instance, sent } = notifier({ isSuppressed: () => true })
  await play(instance, turn('session-x', 1))
  assert.equal(sent.length, 0)
})

test('没有解析出目标时不发送，并记录原因', async () => {
  const { notifier: instance, sent } = notifier({ resolveTarget: () => undefined })
  await play(instance, turn('session-g', 1))
  assert.equal(sent.length, 0)
  assert.match(instance.status().failure?.reason ?? '', /没有可用的推送目标/)
})

test('等待类通知按请求去重，且受 pending 开关控制', async () => {
  const { notifier: instance, sent } = notifier()
  instance.pending('session-h', 'approval', { key: 'call-1', tool: 'bash' })
  instance.pending('session-h', 'approval', { key: 'call-1', tool: 'bash' })
  await flush()
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /\[等待审批\]/)

  const off = notifier({ events: () => ({ end: true, error: true, abort: true, maxTokens: true, pending: false }) })
  off.notifier.pending('session-i', 'approval', { key: 'call-2' })
  await flush()
  assert.equal(off.sent.length, 0)
})

test('网关把非 IM 会话的动态交给通知器，已绑定的会话不重复推送', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'im-notify-gateway-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new SessionMapStore(join(dir, 'sessions.json'))
  const sent = []
  const handlers = {}
  const ctx = {
    on(name, fn) { handlers[name] = fn; return () => {} },
    get(name) {
      if (name === 'settings') return { get: () => ({ preference: 'zh' }) }
      return undefined
    },
  }
  const engine = new ImEngine(
    ctx, store, new SeenStore(join(dir, 'seen.json')),
    { cwd: dir, provider: 'p', model: 'm', agentPreset: '', mergeTimeoutSecs: 1, permissionPreset: '' },
    () => {}, undefined, undefined, undefined, undefined, undefined, [0], undefined, undefined,
    { resolveTarget: () => ({ target: { channelId: 'qq_1', chatId: 'owner-1', kind: 'dm' }, channel: channel(sent) }), settleMs: 0 },
  )
  t.after(() => engine.dispose())

  for (const item of turn('session-web', 1, { title: '网页里的任务' })) engine.onSessionEvent(item.session, item.event)
  await flush()
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /\[完成\] 网页里的任务/)

  // 同一个会话被 /bind 到聊天后，回合事件走原被动回复，不再另推一条。
  store.upsert('qq_1:dm:owner-1', { sessionId: 'session-web', channel: 'qq_1', kind: 'dm', chatId: 'owner-1', title: '网页里的任务', updatedAt: new Date().toISOString() })
  for (const item of turn('session-web', 2)) engine.onSessionEvent(item.session, item.event)
  await flush()
  assert.equal(sent.length, 1)
})

test('审批落在非 IM 会话时只推提醒，不接管宿主决定', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'im-notify-approval-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new SessionMapStore(join(dir, 'sessions.json'))
  const sent = []
  const handlers = {}
  const ctx = { on(name, fn) { handlers[name] = fn; return () => {} }, get: () => undefined }
  const engine = new ImEngine(
    ctx, store, new SeenStore(join(dir, 'seen.json')),
    { cwd: dir, provider: 'p', model: 'm', agentPreset: '', mergeTimeoutSecs: 1, permissionPreset: '' },
    () => {}, undefined, undefined, undefined, undefined, undefined, [0], undefined, undefined,
    { resolveTarget: () => ({ target: { channelId: 'qq_1', chatId: 'owner-1', kind: 'dm' }, channel: channel(sent) }), settleMs: 0 },
  )
  t.after(() => engine.dispose())

  let handedOff = false
  const next = async () => { handedOff = true; return 'allowed-once' }
  const result = await handlers['approval/request']({ agent: { session: { id: 'session-web' } }, toolName: 'bash', callId: 'call-9' }, next)
  await flush()
  assert.equal(result, 'allowed-once')
  assert.equal(handedOff, true, '非 IM 会话必须交回宿主，由网页决定')
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /\[等待审批\]/)
})

test('/notify 展示目标与被监听范围，命令只改当前账号', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'im-notify-command-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new SessionMapStore(join(dir, 'sessions.json'))
  const calls = []
  let enabled = true
  let defaultListening = true
  let subagent = false
  let sessions = []
  const target = { channelId: 'qq_1', chatId: 'owner-1', kind: 'dm' }
  const ctx = { on() { return () => {} }, get: () => undefined }
  const engine = new ImEngine(
    ctx, store, new SeenStore(join(dir, 'seen.json')),
    { cwd: dir, provider: 'p', model: 'm', agentPreset: '', mergeTimeoutSecs: 1, permissionPreset: '' },
    () => {}, undefined, undefined, undefined, undefined, undefined, [0], undefined, undefined,
    {
      resolveTarget: () => ({ target, channel: channel([]) }),
      control: {
        status: () => ({ supported: true, enabled, defaultListening, includeSubagent: subagent, watching: sessions.filter(item => item.enabled === true).length, sessions, target }),
        set: (channelId, patch) => {
          calls.push(['set', channelId, patch])
          if (patch.subagent !== undefined) subagent = patch.subagent
          if (patch.enabled !== undefined) enabled = patch.enabled
          if (patch.defaultListening !== undefined) defaultListening = patch.defaultListening
          return { ok: true }
        },
        toggleAll: (channelId) => {
          calls.push(['all', channelId])
          enabled = !enabled
          defaultListening = enabled
          if (!enabled) sessions = []
          return { ok: true, listening: enabled }
        },
        setSession: (channelId, sessionId, patch, extra) => {
          calls.push(['session', channelId, sessionId, patch, extra])
          return { ok: true }
        },
      },
    },
  )
  t.after(() => engine.dispose())

  const channelStub = channel([])
  const dm = { chatId: 'owner-1', kind: 'dm' }
  const shown = engine.notifyCommand(channelStub, { ...dm, text: '/notify' })
  assert.match(shown, /监听：已开启（全部会话）/)
  assert.match(shown, /推送目标：单聊 owner-1/)
  assert.match(shown, /子 Agent：全局不监听/)
  assert.match(shown, /用法：\/notify/)

  const here = engine.notifyCommand(channelStub, { chatId: 'g:group-9', kind: 'group', text: '/notify here' })
  assert.match(here, /已把当前聊天设为非 IM 会话的推送目标/)
  assert.deepEqual(calls.at(-1), ['set', 'qq_1', { chatId: 'g:group-9', kind: 'group', enabled: true, defaultListening: true }])

  // /notify all：全开 → 全关；再执行一次回到全开。
  assert.match(engine.notifyCommand(channelStub, { ...dm, text: '/notify all' }), /已停止监听全部会话/)
  assert.deepEqual(calls.at(-1), ['all', 'qq_1'])
  assert.match(engine.notifyCommand(channelStub, { ...dm, text: '/notify all' }), /已监听全部会话/)
  assert.match(engine.notifyCommand(channelStub, { ...dm, text: '/notify' }), /监听：已开启（全部会话）/)

  // 指定会话：只监听它（exclusive），其余未单独开启的会话关闭。
  const only = engine.notifyCommand(channelStub, { ...dm, text: '/notify dsh-im-session-2f4a9c1e' })
  assert.match(only, /已只监听该会话/)
  assert.deepEqual(calls.at(-1), ['session', 'qq_1', 'dsh-im-session-2f4a9c1e', { enabled: true }, { exclusive: true }])

  // 状态页里列出的短 id 直接可用（不必先在事件里见过这个会话）。
  sessions = [{ sessionId: 'dsh-im-session-2f4a9c1e', title: '修登录', enabled: true }]
  assert.match(engine.notifyCommand(channelStub, { ...dm, text: '/notify 2f4a9c1e' }), /已只监听该会话/)
  assert.deepEqual(calls.at(-1), ['session', 'qq_1', 'dsh-im-session-2f4a9c1e', { enabled: true }, { title: '修登录', exclusive: true }])

  const unknown = engine.notifyCommand(channelStub, { ...dm, text: '/notify no-such' })
  assert.match(unknown, /没有找到会话 no-such/)
})

test('/notify on|off：改当前正在响应的会话，没有会话时给出用法', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'im-notify-current-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new SessionMapStore(join(dir, 'sessions.json'))
  const calls = []
  const target = { channelId: 'qq_1', chatId: 'owner-1', kind: 'dm' }
  const ctx = { on() { return () => {} }, get: () => undefined }
  const engine = new ImEngine(
    ctx, store, new SeenStore(join(dir, 'seen.json')),
    { cwd: dir, provider: 'p', model: 'm', agentPreset: '', mergeTimeoutSecs: 1, permissionPreset: '' },
    () => {}, undefined, undefined, undefined, undefined, undefined, [0], undefined, undefined,
    {
      resolveTarget: () => ({ target, channel: channel([]) }),
      control: {
        status: () => ({ supported: true, defaultListening: true, enabled: true, includeSubagent: false, watching: 0, sessions: [], target }),
        set: () => ({ ok: true }),
        toggleAll: () => ({ ok: true, listening: false }),
        setSession: (channelId, sessionId, patch, extra) => {
          calls.push([channelId, sessionId, patch, extra])
          return { ok: true }
        },
      },
    },
  )
  t.after(() => engine.dispose())
  const channelStub = channel([])
  const dm = { chatId: 'owner-1', kind: 'dm' }

  // 没有接入会话：不写配置，直接给出可行用法。
  assert.match(engine.notifyCommand(channelStub, { ...dm, text: '/notify off' }), /还没有接入会话/)
  assert.equal(calls.length, 0)

  store.upsert('qq_1:dm:owner-1', {
    sessionId: 'dsh-im-session-7c1d2b9a', channel: 'qq_1', kind: 'dm', chatId: 'owner-1',
    title: '修一下登录', updatedAt: new Date().toISOString(),
  })
  await engine.router.bind('qq_1', 'dm', 'owner-1', 'dsh-im-session-7c1d2b9a', '修一下登录', {})

  assert.match(engine.notifyCommand(channelStub, { ...dm, text: '/notify off' }), /已停止监听当前会话/)
  assert.deepEqual(calls.at(-1), ['qq_1', 'dsh-im-session-7c1d2b9a', { enabled: false }, { title: '修一下登录' }])
  assert.match(engine.notifyCommand(channelStub, { ...dm, text: '/notify on' }), /已监听当前会话/)
  assert.deepEqual(calls.at(-1), ['qq_1', 'dsh-im-session-7c1d2b9a', { enabled: true }, { title: '修一下登录' }])
  assert.match(engine.notifyCommand(channelStub, { ...dm, text: '/notify off subagent' }), /已关闭当前会话的子 Agent 监听/)
  assert.deepEqual(calls.at(-1), ['qq_1', 'dsh-im-session-7c1d2b9a', { subagent: false }, { title: '修一下登录' }])
  assert.match(engine.notifyCommand(channelStub, { ...dm, text: '/notify on subagent' }), /已开启当前会话的子 Agent 监听/)
  assert.deepEqual(calls.at(-1), ['qq_1', 'dsh-im-session-7c1d2b9a', { subagent: true }, { title: '修一下登录' }])
})

test('/notify subagent：全局子 Agent 开关，只改当前账号配置', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'im-notify-subagent-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new SessionMapStore(join(dir, 'sessions.json'))
  const calls = []
  let includeSubagent = false
  const target = { channelId: 'qq_1', chatId: 'owner-1', kind: 'dm' }
  const ctx = { on() { return () => {} }, get: () => undefined }
  const engine = new ImEngine(
    ctx, store, new SeenStore(join(dir, 'seen.json')),
    { cwd: dir, provider: 'p', model: 'm', agentPreset: '', mergeTimeoutSecs: 1, permissionPreset: '' },
    () => {}, undefined, undefined, undefined, undefined, undefined, [0], undefined, undefined,
    {
      resolveTarget: () => ({ target, channel: channel([]) }),
      control: {
        status: () => ({ supported: true, defaultListening: true, enabled: true, includeSubagent, watching: 0, sessions: [], target }),
        set: (channelId, patch) => {
          calls.push([channelId, patch])
          if (patch.subagent !== undefined) includeSubagent = patch.subagent
          return { ok: true }
        },
        toggleAll: () => ({ ok: true, listening: true }),
        setSession: () => ({ ok: true }),
      },
    },
  )
  t.after(() => engine.dispose())
  const channelStub = channel([])
  const text = body => engine.notifyCommand(channelStub, { chatId: 'owner-1', kind: 'dm', text: body })

  // 不带参数是切换（不是只看状态）：关着就打开。
  assert.match(text('/notify subagent'), /已监听子 Agent/)
  assert.deepEqual(calls.at(-1), ['qq_1', { subagent: true }])
  assert.match(text('/notify'), /子 Agent：全局已监听/)

  // 显式 on/off 仍然接受，配置里留 '0' 而不是删掉——显式关与「没选过」是两件事。
  assert.match(text('/notify subagent off'), /已停止监听子 Agent/)
  assert.deepEqual(calls.at(-1), ['qq_1', { subagent: false }])
  assert.match(text('/notify'), /子 Agent：全局不监听/)

  // all subagent 与不带前缀等价。
  assert.match(text('/notify all subagent'), /已监听子 Agent/)
  assert.deepEqual(calls.at(-1), ['qq_1', { subagent: true }])
})

test('/notify 在渠道不支持时直接说明，不假装可配置', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'im-notify-unsupported-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new SessionMapStore(join(dir, 'sessions.json'))
  const ctx = { on() { return () => {} }, get: () => undefined }
  const engine = new ImEngine(
    ctx, store, new SeenStore(join(dir, 'seen.json')),
    { cwd: dir, provider: 'p', model: 'm', agentPreset: '', mergeTimeoutSecs: 1, permissionPreset: '' },
    () => {}, undefined, undefined, undefined, undefined, undefined, [0], undefined, undefined,
    { resolveTarget: () => undefined, control: { status: () => ({ supported: false, enabled: false }), set: () => ({ ok: true }) } },
  )
  t.after(() => engine.dispose())
  assert.match(engine.notifyCommand(channel([]), { chatId: 'c', kind: 'dm', text: '/notify' }), /当前账号不支持非 IM 会话推送。/)
})

test('九类事件各自有可分辨的标题，forked 与未知原因不打扰', async () => {
  const cases = [
    ['completed', '完成'],
    ['error', '失败'],
    ['blocked', '已阻塞'],
    ['max-tokens', '达到上限'],
    ['interrupted', '异常中断'],
  ]
  for (const [reason, label] of cases) {
    const { notifier: instance, sent } = notifier()
    await play(instance, turn(`session-${reason}`, 1, { reason: { kind: reason } }))
    assert.equal(sent.length, 1, `${reason} 应推送`)
    assert.match(sent[0].text, new RegExp(`^\\[${label}\\] `), `${reason} 的标题`)
  }
  const forked = notifier()
  await play(forked.notifier, turn('session-fork', 1, { reason: { kind: 'forked' } }))
  assert.equal(forked.sent.length, 0, 'fork 不是一次结束')

  const unknown = notifier()
  await play(unknown.notifier, turn('session-unknown', 1, { reason: { kind: 'something-new' } }))
  assert.equal(unknown.sent.length, 0)
})

test('中止只在原因是用户手动停止时才推', async () => {
  const manual = notifier()
  await play(manual.notifier, turn('session-a1', 1, { reason: { kind: 'aborted', reason: { kind: 'user' } } }))
  assert.equal(manual.sent.length, 1)
  assert.match(manual.sent[0].text, /^\[已停止\] /m)

  const host = notifier()
  await play(host.notifier, turn('session-a2', 1, { reason: { kind: 'aborted', reason: { kind: 'shutdown' } } }))
  assert.equal(host.sent.length, 0, '宿主关闭不该冒充用户操作')
})

test('Token 上限单独一档开关', async () => {
  const { notifier: instance, sent } = notifier({ events: () => ({ end: true, error: true, abort: true, maxTokens: false, pending: true }) })
  await play(instance, turn('session-t', 1, { reason: { kind: 'max-tokens' } }))
  assert.equal(sent.length, 0)
})

test('子 Agent 的回合默认不推，开了开关才推', async () => {
  const events = turn('sub-1', 1)
  const off = notifier()
  for (const item of events) off.notifier.observe({ ...item.session, origin: 'subagent' }, item.event)
  await flush()
  assert.equal(off.sent.length, 0)

  const on = notifier({ includeSubagent: true })
  for (const item of events) on.notifier.observe({ ...item.session, origin: 'subagent' }, item.event)
  await flush()
  assert.equal(on.sent.length, 1)
})

test('主会话收口时报出还有几个子任务在跑（子 Agent 默认不单独通知）', async () => {
  const { notifier: instance, sent } = notifier()
  const main = { id: 'session-main-1', title: '重构缓存', header: { cwd: '/work/app' } }
  const sub = { id: 'session-sub-1', origin: 'subagent', header: { cwd: '/work/app' } }
  instance.observe(sub, { type: 'turn/start', data: { turn: 1 } })
  instance.observe(main, { type: 'turn/start', data: { turn: 1 } })
  instance.observe(main, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await flush()
  assert.equal(sent.length, 1, '子 Agent 自己不推通知')
  assert.match(sent[0].text, /子任务 1 个进行中/, '主会话这一轮结束不等于全部结束')
})

test('子任务收口后就不再计入', async () => {
  const { notifier: instance, sent } = notifier()
  const main = { id: 'session-main-2' }
  const sub = { id: 'session-sub-2', origin: 'subagent' }
  instance.observe(sub, { type: 'turn/start', data: { turn: 1 } })
  instance.observe(sub, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  instance.observe(main, { type: 'turn/start', data: { turn: 1 } })
  instance.observe(main, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await flush()
  assert.equal(sent.length, 1)
  assert.doesNotMatch(sent[0].text, /子任务/)
})

test('子任务按项目归口：别的项目的并行子任务不算到这个任务头上', async () => {
  const { notifier: instance, sent } = notifier()
  const main = { id: 'session-main-3', header: { cwd: '/work/app' } }
  const other = { id: 'session-sub-3', origin: 'subagent', header: { cwd: '/work/other' } }
  instance.observe(other, { type: 'turn/start', data: { turn: 1 } })
  instance.observe(main, { type: 'turn/start', data: { turn: 1 } })
  instance.observe(main, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await flush()
  assert.equal(sent.length, 1)
  assert.doesNotMatch(sent[0].text, /子任务/, '并行跑两个项目时不应串数')
})

test('等待审批的通知也报出子任务数量', async () => {
  const { notifier: instance, sent } = notifier()
  const main = { id: 'session-main-4' }
  const sub = { id: 'session-sub-4', origin: 'subagent' }
  instance.observe(sub, { type: 'turn/start', data: { turn: 1 } })
  instance.observe(main, { type: 'turn/start', data: { turn: 1 } })
  await instance.pending('session-main-4', 'approval', { tool: 'bash', reason: '需要提权' })
  await flush()
  assert.ok(sent.some(item => /子任务 1 个进行中/.test(item.text)), '等待期间子任务仍在跑')
})

test('开了子 Agent 监听：子任务收口时报的是剩下的其他子任务', async () => {
  const { notifier: instance, sent } = notifier({ includeSubagent: true })
  const first = { id: 'session-sub-a', origin: 'subagent' }
  const second = { id: 'session-sub-b', origin: 'subagent' }
  instance.observe(first, { type: 'turn/start', data: { turn: 1 } })
  instance.observe(second, { type: 'turn/start', data: { turn: 1 } })
  instance.observe(first, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await flush()
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /子任务 1 个进行中/, '不该把自己数进去')
})

test('子任务长期没有动静就不再计入', async () => {
  let clock = 1_000_000
  const { notifier: instance, sent } = notifier({ now: () => clock })
  const main = { id: 'session-main-6' }
  const sub = { id: 'session-sub-6', origin: 'subagent' }
  instance.observe(sub, { type: 'turn/start', data: { turn: 1 } })
  clock += 31 * 60_000
  instance.observe(main, { type: 'turn/start', data: { turn: 1 } })
  instance.observe(main, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await flush()
  assert.equal(sent.length, 1)
  assert.doesNotMatch(sent[0].text, /子任务/, '事件丢失后只靠空闲时间兜底，宁可少报')
})

test('标题带项目目录名，和 tlnotify 的三段式同一个用途', async () => {
  const { notifier: instance, sent } = notifier()
  const session = { id: 'session-web-1', title: '修登录超时', header: { cwd: 'D://work//my-app' } }
  instance.observe(session, { type: 'turn/start', data: { turn: 1 } })
  instance.observe(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await flush()
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /^\[完成\] my-app · 修登录超时$/m)
})

test('静默期内开新轮：待发的完成通知作废，只留最后一轮', async () => {
  const { notifier: instance, sent } = notifier({ settleMs: 25 })
  await play(instance, turn('session-q', 1))
  assert.equal(sent.length, 0, '静默期内还没发')
  await play(instance, turn('session-q', 2))
  assert.equal(sent.length, 0, '第二轮开始，第一轮作废')
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(sent.length, 1, '只有最后一轮推一条')
  assert.match(sent[0].text, /\[完成\]/)
})

test('失败通知不参与静默期作废，下一轮不能把它吃掉', async () => {
  const { notifier: instance, sent } = notifier({ settleMs: 25, minIntervalMs: 0 })
  await play(instance, turn('session-r', 1, { reason: { kind: 'error', error: { message: '模型挂了' } } }))
  assert.equal(sent.length, 1, '失败立刻发')
  await play(instance, turn('session-r', 2))
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(sent.length, 2)
  assert.match(sent[0].text, /\[失败\]/)
})

test('计划确认与普通提问分开标注', async () => {
  const { notifier: instance, sent } = notifier()
  instance.pending('session-p', 'plan', { key: 'plan-1', prompt: '执行这个计划吗？' })
  await flush()
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /^\[等待计划确认\] /m)
})

test('正文上限可调，超长摘要按配置截断', async () => {
  const { notifier: instance, sent } = notifier({ bodyChars: 100 })
  await play(instance, turn('session-l', 1, { text: 'y'.repeat(400) }))
  assert.equal(sent.length, 1)
  const body = sent[0].text.split('\n\n')[1] ?? ''
  assert.equal(Array.from(body).length, 101)
  assert.ok(body.endsWith('…'))
})

test('被丢掉的回合结束不再无声：未知原因 / 非用户中止 / 缺开始记录 / IM 绑定 / 开关关闭都留一行日志', async () => {
  const seen = []
  const { notifier: instance } = notifier({ log: line => seen.push(line) })
  const session = { id: 'session-aaaa1111' }
  const end = (reason) => ({ session, event: { type: 'turn/end', data: { turn: 1, reason } } })

  instance.observe(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'forked' } } })
  instance.observe(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'disposed' } } } })
  instance.observe(session, { type: 'turn/end', data: { turn: 1, reason: { kind: '什么新原因' } } })
  assert.equal(seen.length, 3, '三种情况各留一行')
  assert.match(seen[0], /forked/)
  assert.match(seen[1], /aborted\/disposed/)
  assert.match(seen[2], /什么新原因/)

  // 有开始记录、但这一轮被认成新原因：同样记下来，而不是静默。
  seen.length = 0
  instance.observe(session, { type: 'turn/start', data: { turn: 2 } })
  instance.observe(session, end({ kind: 'error' }))
  await flush()
  assert.ok(!seen.some(line => line.includes('忽略')), '运行失败（error）照常推送，不写忽略日志')

  // 没有 turn/start 的收口：以前静默返回，现在说明原因。
  seen.length = 0
  instance.observe({ id: 'session-bbbb2222' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } })
  assert.match(seen[0], /没有这一轮的开始记录/)

  // IM 会话出事时留痕：助手没输出的情况下对话里也是空的。
  seen.length = 0
  const bound = notifier({ isImBound: () => true, log: line => seen.push(line) })
  bound.notifier.observe({ id: 'session-cccc3333' }, { type: 'turn/start', data: { turn: 1 } })
  bound.notifier.observe({ id: 'session-cccc3333' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } })
  assert.equal(bound.sent.length, 0, 'IM 会话不推通知')
  assert.match(seen[0], /已绑定 IM/)

  // 事件开关关掉这一类也说明原因。
  seen.length = 0
  const off = notifier({ events: () => ({ end: true, error: false, abort: true, maxTokens: true, pending: true }), log: line => seen.push(line) })
  off.notifier.observe({ id: 'session-dddd4444' }, { type: 'turn/start', data: { turn: 1 } })
  off.notifier.observe({ id: 'session-dddd4444' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'blocked' } } })
  assert.equal(off.sent.length, 0)
  assert.match(seen[0], /notifyEvents 未开启/)
})

test('子 Agent 默认不监听：跳过时留一行日志，且不刷屏', async (t) => {
  const seen = []
  const { notifier: instance, sent } = notifier({ log: line => seen.push(line) })
  for (const item of turn('session-sub1111', 1, { text: '子 Agent 的产出' })) {
    instance.observe({ ...item.session, origin: 'subagent' }, item.event)
  }
  await flush()
  assert.equal(sent.length, 0, '默认只听主会话')
  assert.match(seen[0], /忽略子 Agent 会话 session-sub1111/)
  assert.equal(seen.filter(line => line.includes('忽略子 Agent')).length, 1, '同一个会话只记一次')

  // 主会话照常推送，不受这个开关影响。
  const main = notifier()
  await play(main.notifier, turn('session-main2222', 1))
  assert.equal(main.sent.length, 1)
})

test('子 Agent 监听是运行时开关：打开后同一子 Agent 也会推', async (t) => {
  let watch = false
  const { notifier: instance, sent } = notifier({ includeSubagent: () => watch })
  assert.equal(instance.subagentEnabled, false)
  await play(instance, turn('session-sub3333', 1).map(item => ({ session: { ...item.session, origin: 'subagent' }, event: item.event })))
  assert.equal(sent.length, 0, '开关关着时跳过')

  watch = true
  assert.equal(instance.subagentEnabled, true)
  await play(instance, turn('session-sub4444', 1).map(item => ({ session: { ...item.session, origin: 'subagent' }, event: item.event })))
  assert.equal(sent.length, 1, '打开后子 Agent 的收口通知照常推送')
  assert.match(sent[0].text, /\[完成\]/)
})

test('运行失败（error）确实会推一条 [失败] 通知', async () => {
  const { notifier: instance, sent } = notifier()
  const session = { id: 'session-eeee5555', title: '重构登录流程' }
  instance.observe(session, { type: 'turn/start', data: { turn: 1 } })
  instance.observe(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: '工具执行超时' } } } })
  await flush()
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /\[失败\]/)
  assert.match(sent[0].text, /工具执行超时/)
})

test('等待审批挂上按钮时说明可以点，不再只让去网页', () => {
  const plain = formatPendingNotice({ kind: 'approval', sessionId: 's-9', title: '部署', tool: 'bash' })
  assert.match(plain, /请在网页打开该会话处理/)
  const withButtons = formatPendingNotice({ kind: 'approval', sessionId: 's-9', title: '部署', tool: 'bash' }, true)
  assert.match(withButtons, /点击下方按钮即可处理，无需回复文字/)
  assert.doesNotMatch(withButtons, /请在网页打开该会话处理/)
})

test('pending 优先走按钮；挂上就不再发纯文字，挂不上才退回提醒', async () => {
  const calls = []
  const interactive = { choices: [{ label: '批准一次', value: 'allow' }], valid: () => true }
  const ok = notifier({ sendInteractive: async (sessionId, text, choices, valid) => { calls.push({ sessionId, text, choices, valid }); return true } })
  assert.equal(await ok.notifier.pending('session-btn1', 'approval', { key: 'call-1', tool: 'bash', interactive }), true)
  await flush()
  assert.equal(calls.length, 1)
  assert.match(calls[0].text, /点击下方按钮即可处理/)
  assert.deepEqual(calls[0].choices, interactive.choices)
  assert.equal(calls[0].valid, interactive.valid)
  assert.equal(ok.sent.length, 0, '按钮挂上了就不再重复发一条纯文字提醒')

  // 没配 sendInteractive（群聊目标、渠道不支持）：退回纯文字。
  const plain = notifier()
  assert.equal(await plain.notifier.pending('session-btn2', 'approval', { key: 'call-2', tool: 'bash', interactive }), false)
  await flush()
  assert.equal(plain.sent.length, 1)
  assert.match(plain.sent[0].text, /请在网页打开该会话处理/)

  // 按钮发送失败也退回纯文字，不能让这条等待凭空消失。
  const failed = notifier({ sendInteractive: async () => { throw new Error('keyboard rejected') }, log: () => {} })
  assert.equal(await failed.notifier.pending('session-btn3', 'approval', { key: 'call-3', interactive }), false)
  await flush()
  assert.equal(failed.sent.length, 1)
})

test('非 IM 会话的审批：通知挂按钮，点一下就在 IM 里结算', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'im-notify-approval-btn-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new SessionMapStore(join(dir, 'sessions.json'))
  const pushed = []
  const cards = []
  const replies = []
  let inbound
  const handlers = {}
  const ctx = { on(name, fn) { handlers[name] = fn; return () => {} }, get: () => undefined }
  const notifyChannel = {
    id: 'qq_1', label: 'QQ', maxMessageLength: 2000,
    start() {}, stop() {}, status: () => '已连接',
    setMessageHandler(handler) { inbound = handler },
    async send(chatId, text) { replies.push(text) },
    async sendNotification(chatId, text) { pushed.push({ chatId, text }); return 'active' },
    async sendChoices(message, text, buttons) { cards.push({ chatId: message.chatId, text, buttons }); return { close: async () => {} } },
  }
  const engine = new ImEngine(
    ctx, store, new SeenStore(join(dir, 'seen.json')),
    { cwd: dir, provider: 'p', model: 'm', agentPreset: '', mergeTimeoutSecs: 1, permissionPreset: '' },
    () => {}, undefined, undefined, undefined, undefined, undefined, [0], undefined, undefined,
    { resolveTarget: () => ({ target: { channelId: 'qq_1', chatId: 'owner-1', kind: 'dm' }, channel: notifyChannel }), settleMs: 0 },
  )
  t.after(() => engine.dispose())
  engine.register(notifyChannel)
  engine.addAllowed('qq_1', 'owner-1')

  // 网页那边不作答：native 提示一直挂着，看 IM 能不能独立结算。
  const verdict = handlers['approval/request'](
    { agent: { session: { id: 'session-web' } }, toolName: 'bash', callId: 'call-btn', reason: '需要提权才能执行' },
    () => new Promise(() => {}),
  )
  await flush()
  assert.equal(cards.length, 1, '按钮卡片发到推送目标上')
  assert.equal(pushed.length, 0, '挂上按钮就不再重复一条纯文字提醒')
  assert.match(cards[0].text, /\[等待审批\]/)
  assert.match(cards[0].text, /需要提权/)
  assert.match(cards[0].text, /点击下方按钮即可处理/)
  assert.deepEqual(cards[0].buttons.map(button => button.label), ['批准一次', '拒绝'])

  // 点第一颗按钮＝批准。
  const allow = cards[0].buttons[0].token
  inbound({ chatId: 'owner-1', userId: 'owner-1', kind: 'dm', text: '', messageId: 'tap-1', actionToken: allow })
  assert.equal(await verdict, 'allowed-once', '点按钮直接结算宿主审批，不必回文字也不必开网页')
  await flush()
  assert.ok(replies.some(text => text.includes('已批准')), '点完给出回执')
})

test('推送聊天另有绑定时，审批卡片仍按卡片登记的会话结算', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'im-notify-approval-bound-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new SessionMapStore(join(dir, 'sessions.json'))
  // 推送目标这个聊天自己绑着 IM 会话，卡片却来自网页会话：归属只认卡片登记的会话。
  store.upsert('qq_1:dm:owner-1', { sessionId: 'session-im', channel: 'qq_1', kind: 'dm', chatId: 'owner-1', title: 'QQ 会话', cwd: dir, updatedAt: new Date().toISOString() })
  const replies = []
  const cards = []
  let inbound
  const handlers = {}
  const ctx = { on(name, fn) { handlers[name] = fn; return () => {} }, get: () => undefined }
  const notifyChannel = {
    id: 'qq_1', label: 'QQ', maxMessageLength: 2000,
    start() {}, stop() {}, status: () => '已连接',
    setMessageHandler(handler) { inbound = handler },
    async send(chatId, text) { replies.push(text) },
    async sendNotification() { return 'active' },
    async sendChoices(message, text, buttons) { cards.push({ chatId: message.chatId, text, buttons }); return { close: async () => {} } },
  }
  const engine = new ImEngine(
    ctx, store, new SeenStore(join(dir, 'seen.json')),
    { cwd: dir, provider: 'p', model: 'm', agentPreset: '', mergeTimeoutSecs: 1, permissionPreset: '' },
    () => {}, undefined, undefined, undefined, undefined, undefined, [0], undefined, undefined,
    { resolveTarget: () => ({ target: { channelId: 'qq_1', chatId: 'owner-1', kind: 'dm' }, channel: notifyChannel }), settleMs: 0 },
  )
  t.after(() => engine.dispose())
  engine.register(notifyChannel)
  engine.addAllowed('qq_1', 'owner-1')

  const verdict = handlers['approval/request'](
    { agent: { session: { id: 'session-web' } }, toolName: 'bash', callId: 'call-bound', reason: '需要提权' },
    () => new Promise(() => {}),
  )
  await flush()
  assert.equal(cards.length, 1, '按钮卡片照常发到推送目标上')
  const allow = cards[0].buttons[0].token
  inbound({ chatId: 'owner-1', userId: 'owner-1', kind: 'dm', text: '', messageId: 'tap-bound', actionToken: allow })
  assert.equal(await verdict, 'allowed-once', '卡片登记的会话优先于聊天自身的绑定')
  await flush()
  assert.ok(replies.some(text => text.includes('已批准')), '点完给出回执')
  assert.ok(!replies.some(text => text.includes('失效')), '不能因为聊天另有绑定就把点击判成卡片失效')
})

test('子 Agent 监听关着时，等待审批与提问也一并忽略；打开后照常推送', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'im-notify-subagent-pending-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new SessionMapStore(join(dir, 'sessions.json'))
  const pushed = []
  const cards = []
  const replies = []
  let inbound
  let watch = false
  const handlers = {}
  const ctx = { on(name, fn) { handlers[name] = fn; return () => {} }, get: () => undefined }
  const notifyChannel = {
    id: 'qq_1', label: 'QQ', maxMessageLength: 2000,
    start() {}, stop() {}, status: () => '已连接',
    setMessageHandler(handler) { inbound = handler },
    async send(chatId, text) { replies.push(text) },
    async sendNotification(chatId, text) { pushed.push({ chatId, text }); return 'active' },
    async sendChoices(message, text, buttons) { cards.push({ chatId: message.chatId, text, buttons }); return { close: async () => {} } },
  }
  const engine = new ImEngine(
    ctx, store, new SeenStore(join(dir, 'seen.json')),
    { cwd: dir, provider: 'p', model: 'm', agentPreset: '', mergeTimeoutSecs: 1, permissionPreset: '' },
    () => {}, undefined, undefined, undefined, undefined, undefined, [0], undefined, undefined,
    {
      resolveTarget: () => ({ target: { channelId: 'qq_1', chatId: 'owner-1', kind: 'dm' }, channel: notifyChannel }),
      settleMs: 0,
      includeSubagent: () => watch,
    },
  )
  t.after(() => engine.dispose())
  engine.register(notifyChannel)
  engine.addAllowed('qq_1', 'owner-1')
  const subagent = id => ({ session: { id, origin: 'subagent' } })

  // 关着时：等待审批原样交回宿主，不推卡片也不推文字。
  const verdict = handlers['approval/request'](
    { agent: subagent('session-sub-1'), toolName: 'bash', callId: 'call-sub', reason: '需要提权' },
    () => Promise.resolve('allowed-once'),
  )
  assert.equal(await verdict, 'allowed-once', '子 Agent 的等待交回网页决定')
  await flush()
  assert.equal(cards.length, 0)
  assert.equal(pushed.length, 0)

  // 提问同理。
  await handlers['user-questions/request'](
    { agent: subagent('session-sub-2'), questions: [{ question: '选哪个？', options: [{ label: 'A' }] }] },
    async () => ({ answers: [] }),
  )
  await flush()
  assert.equal(pushed.length, 0, '子 Agent 的提问也不推')

  // 打开开关：两边都恢复正常。
  watch = true
  const allowed = handlers['approval/request'](
    { agent: subagent('session-sub-3'), toolName: 'bash', callId: 'call-sub-2', reason: '需要提权' },
    () => new Promise(() => {}),
  )
  await flush()
  assert.equal(cards.length, 1, '打开后子 Agent 的审批也挂按钮')
  const allow = cards[0].buttons[0].token
  inbound({ chatId: 'owner-1', userId: 'owner-1', kind: 'dm', text: '', messageId: 'tap-sub', actionToken: allow })
  assert.equal(await allowed, 'allowed-once')
  await flush()
  assert.ok(replies.some(text => text.includes('已批准')))

  // 提问同样恢复：开关不只是管审批。
  await handlers['user-questions/request'](
    { agent: subagent('session-sub-4'), questions: [{ question: '选哪个？', options: [{ label: 'A' }] }] },
    async () => ({ answers: [] }),
  )
  await flush()
  assert.equal(pushed.length, 1, '打开后子 Agent 的提问也会推送')
  assert.match(pushed[0].text, /选哪个/)
})

test('群聊推送目标不挂审批按钮：拿不到点击者，退回纯文字提醒', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'im-notify-approval-group-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new SessionMapStore(join(dir, 'sessions.json'))
  const pushed = []
  const cards = []
  const handlers = {}
  const ctx = { on(name, fn) { handlers[name] = fn; return () => {} }, get: () => undefined }
  const groupChannel = {
    id: 'qq_1', label: 'QQ', maxMessageLength: 2000,
    start() {}, stop() {}, status: () => '已连接', setMessageHandler() {},
    async send(chatId, text) { pushed.push(text) },
    async sendNotification(chatId, text) { pushed.push(text); return 'active' },
    async sendChoices(_message, _text, buttons) { cards.push(buttons); return { close: async () => {} } },
  }
  const engine = new ImEngine(
    ctx, store, new SeenStore(join(dir, 'seen.json')),
    { cwd: dir, provider: 'p', model: 'm', agentPreset: '', mergeTimeoutSecs: 1, permissionPreset: '' },
    () => {}, undefined, undefined, undefined, undefined, undefined, [0], undefined, undefined,
    { resolveTarget: () => ({ target: { channelId: 'qq_1', chatId: 'g:group-1', kind: 'group' }, channel: groupChannel }), settleMs: 0 },
  )
  t.after(() => engine.dispose())
  const result = handlers['approval/request'](
    { agent: { session: { id: 'session-web' } }, toolName: 'bash', callId: 'call-group' },
    async () => 'allowed-once',
  )
  await flush()
  assert.equal(await result, 'allowed-once')
  assert.equal(cards.length, 0, '群聊不能挂审批按钮')
  assert.equal(pushed.length, 1)
  assert.match(pushed[0], /请在网页打开该会话处理/)
})

test('会话级名单：不在监听范围的会话不推，白名单里的照推', async () => {
  const allowed = new Set(['session-listed'])
  const sent = []
  const target = { channelId: 'qq_1', chatId: 'owner-1', kind: 'dm' }
  const instance = new SessionNotifier({
    // 不带 sessionId 是账号级查询；带的时候按名单判定。
    resolveTarget: (sessionId) => sessionId === undefined || allowed.has(sessionId)
      ? { target, channel: channel(sent) }
      : undefined,
    isImBound: () => false,
    settleMs: 0,
    log: () => {},
  })
  await play(instance, turn('session-muted', 1))
  assert.equal(sent.length, 0, '不在名单里的会话不推')
  await play(instance, turn('session-listed', 1))
  assert.equal(sent.length, 1, '白名单里的会话照推')
  assert.match(sent[0].text, /\[完成\]/)
})

test('白名单模式下子 Agent 跟着父会话一起推', async () => {
  const allowed = new Set(['session-parent'])
  const sent = []
  const target = { channelId: 'qq_1', chatId: 'owner-1', kind: 'dm' }
  const instance = new SessionNotifier({
    resolveTarget: (sessionId) => sessionId === undefined || allowed.has(sessionId)
      ? { target, channel: channel(sent) }
      : undefined,
    isImBound: () => false,
    includeSubagent: () => true,
    settleMs: 0,
    log: () => {},
  })
  for (const item of turn('session-child', 1)) {
    instance.observe({ ...item.session, origin: 'subagent', header: { parentSession: 'session-parent' } }, item.event)
  }
  await flush()
  assert.equal(sent.length, 1, '子会话自己的 id 不在名单里，但父会话在监听范围内')
  assert.match(sent[0].text, /\[完成\]/)
})

test('显式 /notify 开启的已接入会话也推一份摘要，其余已接入的照旧静默', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'im-notify-watched-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new SessionMapStore(join(dir, 'sessions.json'))
  const sent = []
  const target = { channelId: 'qq_1', chatId: 'owner-1', kind: 'dm' }
  const stub = {
    id: 'qq_1', label: 'QQ', maxMessageLength: 2000,
    start() {}, stop() {}, status: () => '已连接', setMessageHandler() {},
    async send(chatId, text) { sent.push({ chatId, text, passive: true }) },
    async sendNotification(chatId, text) { sent.push({ chatId, text }); return 'active' },
  }
  const ctx = { on() { return () => {} }, get: () => undefined }
  const engine = new ImEngine(
    ctx, store, new SeenStore(join(dir, 'seen.json')),
    { cwd: dir, provider: 'p', model: 'm', agentPreset: '', mergeTimeoutSecs: 1, permissionPreset: '' },
    () => {}, undefined, undefined, undefined, undefined, undefined, [0], undefined, undefined,
    {
      resolveTarget: () => ({ target, channel: stub }),
      isExplicitlyWatched: (sessionId) => sessionId === 'session-watched',
      settleMs: 0,
    },
  )
  t.after(() => engine.dispose())
  engine.register(stub)
  await engine.router.bind('qq_1', 'dm', 'owner-1', 'session-watched', '要看进度', {})
  await engine.router.bind('qq_1', 'dm', 'owner-2', 'session-plain', '不用', {})

  engine.onSessionEvent({ id: 'session-watched' }, { type: 'turn/start', data: { turn: 1 } })
  engine.onSessionEvent({ id: 'session-watched' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  engine.onSessionEvent({ id: 'session-plain' }, { type: 'turn/start', data: { turn: 1 } })
  engine.onSessionEvent({ id: 'session-plain' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await flush()

  const notices = sent.filter(item => item.text.includes('[完成]'))
  assert.equal(notices.length, 1, '只有显式开启的已接入会话额外推摘要')
  assert.match(notices[0].text, /要看进度|会话 /)
})
