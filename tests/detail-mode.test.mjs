// 详细模式：名单持久化、正文渲染、历史采集与 /detail 命令。
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DetailModeStore } from '../lib/engine/detail-mode.js'
import { formatPendingNotice, formatTurnNotice, SessionNotifier, shortSessionId } from '../lib/engine/session-notify.js'
import { ImEngine } from '../lib/engine/gateway.js'
import { SessionMapStore } from '../lib/engine/session-store.js'
import { SeenStore } from '../lib/engine/seen-store.js'

const flush = () => new Promise(resolve => setImmediate(resolve))

function channel(sent = []) {
  return {
    id: 'qq_1',
    label: 'QQ',
    maxMessageLength: 2000,
    start() {},
    stop() {},
    status: () => '已连接',
    setMessageHandler() {},
    async send() { assert.fail('非 IM 会话不应走被动回复的 send') },
    async sendNotification(_chatId, text) { sent.push(text) },
  }
}

function makeNotifier(options = {}) {
  const sent = []
  const instance = new SessionNotifier({
    resolveTarget: () => ({ target: { channelId: 'qq_1', chatId: 'owner-1', kind: 'dm' }, channel: channel(sent) }),
    isImBound: () => false,
    settleMs: 0,
    minIntervalMs: 0,
    ...(options.detailFile ? { detailFile: options.detailFile } : {}),
    ...(options.defaultDetailed !== undefined ? { defaultDetailed: options.defaultDetailed } : {}),
    ...(options.historyTurns !== undefined ? { historyTurns: options.historyTurns } : {}),
    log: () => {},
  })
  return { notifier: instance, sent }
}

function turnEvents(sessionId, turnNumber, { prompt, text = '结果正文', tools = [], reason = { kind: 'completed' }, title } = {}) {
  const session = { id: sessionId, ...(title ? { title } : {}) }
  const events = [{ session, event: { type: 'turn/start', data: { turn: turnNumber } } }]
  if (prompt) {
    events.push({
      session,
      event: { type: 'user/message', data: { turn: turnNumber, source: { kind: 'user' }, message: { content: [{ type: 'text', text: prompt }] } } },
    })
  }
  for (const tool of tools) {
    events.push({ session, event: { type: 'tool/call', data: { turn: turnNumber, name: tool.name, callId: tool.callId } } })
    if (tool.ok !== undefined) {
      events.push({
        session,
        event: {
          type: 'tool/result',
          data: {
            turn: turnNumber,
            message: {
              source: { callId: tool.callId },
              isError: !tool.ok,
              content: tool.ok ? [] : [{ type: 'text', text: tool.error ?? '失败了' }],
            },
          },
        },
      })
    }
  }
  events.push({ session, event: { type: 'assistant/message', data: { turn: turnNumber, message: { content: [{ type: 'text', text }] } } } })
  events.push({ session, event: { type: 'turn/end', data: { turn: turnNumber, reason } } })
  return events
}

async function play(notifier, events) {
  for (const item of events) notifier.observe(item.session, item.event)
  await flush()
}

test('详细模式名单落盘：重启仍在，重复升级不写盘，超出上限先丢最早的', () => {
  const dir = mkdtempSync(join(tmpdir(), 'im-detail-store-'))
  try {
    const file = join(dir, 'notify-detail.json')
    const first = new DetailModeStore(file)
    assert.equal(first.setDetailed('session-a', true), true)
    assert.equal(first.setDetailed('session-a', true), false, '重复升级不该算变化')
    assert.equal(new DetailModeStore(file).isDetailed('session-a'), true, '换实例后仍生效')

    assert.equal(first.setDetailed('session-a', false), true)
    assert.deepEqual(new DetailModeStore(file).list(), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  const limited = new DetailModeStore(undefined, { limit: 2 })
  limited.setDetailed('a', true)
  limited.setDetailed('b', true)
  limited.setDetailed('c', true)
  assert.deepEqual(limited.list(), ['b', 'c'], '超出上限时先丢最早升级的会话')
})

test('详细正文带提问、最近轮次、工具构成与失败项；精简正文只留入口', () => {
  const detailed = formatTurnNotice({
    kind: 'end',
    sessionId: 'session-aaaa1111',
    title: '修登录超时',
    durationMs: 62_000,
    tools: 3,
    summary: '已把超时改成指数退避。',
    detailed: true,
    prompt: '帮我把登录超时修一下',
    toolTraces: [
      { name: 'bash', ok: true },
      { name: 'bash', ok: false, error: 'exit 1' },
      { name: 'read', ok: true },
    ],
    previous: [{ prompt: '先看日志', tools: ['bash'] }],
  })
  assert.match(detailed, /^\[完成\] 修登录超时$/m)
  assert.match(detailed, /你刚才问：帮我把登录超时修一下/)
  assert.match(detailed, /最近 1 轮：/)
  assert.match(detailed, /· 先看日志 \[bash\]/)
  assert.match(detailed, /失败的工具：/)
  assert.match(detailed, /· bash: exit 1/)
  assert.match(detailed, /工具：bash×2、read×1/)
  assert.match(detailed, /工具 3 次/)
  assert.doesNotMatch(detailed, /看细节 \/detail/)

  const brief = formatTurnNotice({ kind: 'end', sessionId: 'session-aaaa1111', summary: '结果', prompt: '问题' })
  assert.doesNotMatch(brief, /你刚才问/)
  assert.doesNotMatch(brief, /最近 \d+ 轮/)
  assert.match(brief, /看细节 \/detail aaaa1111/, '精简模式要给出升级入口')
})

test('详细模式放宽摘要上限，等待类通知也带历史', () => {
  const long = formatTurnNotice({ kind: 'end', sessionId: 's-1', summary: 'x'.repeat(1_200), detailed: true })
  const body = long.split('\n\n')[1] ?? ''
  assert.equal(Array.from(body).length, 1_200, '详细模式不该还按 600 字截断')

  const pending = formatPendingNotice({
    kind: 'approval',
    sessionId: 's-2',
    title: '部署',
    tool: 'bash',
    detailed: true,
    previous: [{ prompt: '把服务发上去', tools: ['bash', 'read'] }],
  })
  assert.match(pending, /最近 1 轮：/)
  assert.match(pending, /· 把服务发上去 \[bash、read\]/)
  assert.match(pending, /请在网页打开该会话处理/)
})

test('通知器采集提问与工具结果：插件消息不算提问，历史只喂给下一轮', async () => {
  const { notifier, sent } = makeNotifier()
  const id = 'session-detail-1'

  const events = turnEvents(id, 1, {
    prompt: '看看日志',
    tools: [{ name: 'bash', callId: 'c1', ok: true }, { name: 'read', callId: 'c2', ok: false, error: 'ENOENT' }],
  })
  // 插件注入的系统消息排在用户提问之前，不能被当成「你刚才问」。
  events.splice(1, 0, {
    session: { id },
    event: { type: 'user/message', data: { turn: 1, source: { kind: 'plugin' }, message: { content: [{ type: 'text', text: '系统提示：注意权限' }] } } },
  })
  await play(notifier, events)

  assert.equal(sent.length, 1)
  assert.doesNotMatch(sent[0], /你刚才问/, '精简模式不该带提问')
  assert.match(sent[0], /工具 2 次/)
  assert.match(sent[0], new RegExp(`看细节 /detail ${shortSessionId(id)}`))

  notifier.setDetail(id, true)
  await play(notifier, turnEvents(id, 2, { prompt: '改掉它', tools: [{ name: 'bash', callId: 'c3', ok: true }] }))

  const second = sent[1] ?? ''
  assert.match(second, /你刚才问：改掉它/)
  assert.match(second, /最近 1 轮：/)
  assert.match(second, /· 看看日志 \[bash、read\]/, '上一轮的工具名要一起带上')
  assert.match(second, /工具：bash×1/)
  assert.doesNotMatch(second, /系统提示：注意权限/)
  assert.doesNotMatch(second, /失败的工具：/, '这一轮没有失败工具')
})

test('历史轮数可配：0 不带历史，超出上限只留最近几轮', async () => {
  const off = makeNotifier({ historyTurns: 0 })
  const id = 'session-detail-2'
  await play(off.notifier, turnEvents(id, 1, { prompt: '第一轮' }))
  off.notifier.setDetail(id, true)
  await play(off.notifier, turnEvents(id, 2, { prompt: '第二轮' }))
  assert.doesNotMatch(off.sent[1] ?? '', /最近 \d+ 轮/)

  const limited = makeNotifier({ historyTurns: 1 })
  const other = 'session-detail-3'
  await play(limited.notifier, turnEvents(other, 1, { prompt: '第一轮' }))
  await play(limited.notifier, turnEvents(other, 2, { prompt: '第二轮' }))
  limited.notifier.setDetail(other, true)
  await play(limited.notifier, turnEvents(other, 3, { prompt: '第三轮' }))
  const latest = limited.sent[2] ?? ''
  assert.match(latest, /最近 1 轮：/)
  assert.match(latest, /· 第二轮/)
  assert.doesNotMatch(latest, /第一轮/, '只保留最近 1 轮')
})

test('账号默认详细：所有会话都按详细渲染，且不再提示升级入口', async () => {
  const { notifier, sent } = makeNotifier({ defaultDetailed: true })
  await play(notifier, turnEvents('session-default-1', 1, { prompt: '直接跑' }))
  assert.match(sent[0] ?? '', /你刚才问：直接跑/)
  assert.doesNotMatch(sent[0] ?? '', /看细节 \/detail/)
  assert.equal(notifier.detailDefault, true)
  assert.deepEqual(notifier.listDetailed(), [], '账号默认不算「被升级的会话」')
})

function makeEngine(t, notify = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'im-detail-engine-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new SessionMapStore(join(dir, 'sessions.json'))
  const ctx = { on() { return () => {} }, get: () => undefined }
  const engine = new ImEngine(
    ctx, store, new SeenStore(join(dir, 'seen.json')),
    { cwd: dir, provider: 'p', model: 'm', agentPreset: '', mergeTimeoutSecs: 1, permissionPreset: '' },
    () => {}, undefined, undefined, undefined, undefined, undefined, [0], undefined, undefined,
    {
      resolveTarget: () => ({ target: { channelId: 'qq_1', chatId: 'owner-1', kind: 'dm' }, channel: channel() }),
      detailFile: join(dir, 'notify-detail.json'),
      ...notify,
    },
  )
  t.after(() => engine.dispose())
  return { engine, dir, store }
}

test('/detail 查看状态、按短 id 升级、/brief 恢复', async (t) => {
  const { engine } = makeEngine(t)
  const qq = channel()
  const id = 'session-c0ffee11-2233'
  const short = shortSessionId(id)

  const empty = engine.detailCommand(qq, { chatId: 'chat-1', kind: 'dm', text: '/detail' })
  assert.match(empty, /账号默认：精简/)
  assert.match(empty, /当前没有会话处于详细模式。/)
  assert.match(empty, /用法：\/detail/)

  // 让通知器记住这个会话（标题 + 短 id）。
  engine.onSessionEvent({ id, title: '修登录超时' }, { type: 'turn/start', data: { turn: 1 } })
  await flush()

  const upgraded = engine.detailCommand(qq, { chatId: 'chat-1', kind: 'dm', text: `/detail on ${short}` })
  assert.match(upgraded, new RegExp(`已把会话 修登录超时（${short}）\\s*升级为详细模式`))
  assert.match(engine.detailCommand(qq, { chatId: 'chat-1', kind: 'dm', text: '/detail' }), /详细模式的会话：/)

  const again = engine.detailCommand(qq, { chatId: 'chat-1', kind: 'dm', text: `/detail ${short}` })
  assert.match(again, /已经是详细模式/)

  assert.match(engine.detailCommand(qq, { chatId: 'chat-1', kind: 'dm', text: `/brief ${short}` }), /已把会话 .* 恢复精简/)
  assert.match(engine.detailCommand(qq, { chatId: 'chat-1', kind: 'dm', text: '/detail' }), /当前没有会话处于详细模式。/)
})

test('/detail 接受完整 id，短 id 找不到时不猜', async (t) => {
  const { engine } = makeEngine(t)
  const qq = channel()
  const full = 'session-9f8e7d6c-5b4a-3210'
  assert.match(engine.detailCommand(qq, { chatId: 'chat-1', kind: 'dm', text: `/detail on ${full}` }), /升级为详细模式/)
  assert.match(engine.detailCommand(qq, { chatId: 'chat-1', kind: 'dm', text: '/detail off nowhere' }), /没有找到会话 nowhere/)

  const unbound = engine.detailCommand(qq, { chatId: 'chat-1', kind: 'dm', text: '/detail on' })
  assert.match(unbound, /这条聊天还没有接续会话/)
})

test('账号默认详细时，/detail off 说明单会话降级无效', async (t) => {
  const { engine } = makeEngine(t, { defaultDetailed: true })
  const qq = channel()
  const id = 'session-default-abcd'
  engine.onSessionEvent({ id, title: '默认详细' }, { type: 'turn/start', data: { turn: 1 } })
  await flush()
  assert.match(engine.detailCommand(qq, { chatId: 'c', kind: 'dm', text: '/detail' }), /账号默认：详细/)
  assert.match(engine.detailCommand(qq, { chatId: 'c', kind: 'dm', text: `/detail off ${shortSessionId(id)}` }), /账号默认已按详细渲染/)
})

test('/detail 不带 id 时不会对已接续的聊天假装生效', async (t) => {
  const { engine, store } = makeEngine(t)
  store.upsert('qq_1:dm:chat-1', {
    sessionId: 'im:qq_1:dm:1234567890123:chat-1',
    channel: 'qq_1',
    kind: 'dm',
    chatId: 'chat-1',
    title: '已接续会话',
    updatedAt: new Date().toISOString(),
  })
  const reply = engine.detailCommand(channel(), { chatId: 'chat-1', kind: 'dm', text: '/detail on' })
  assert.match(reply, /回复本来就是完整的/)
  assert.match(reply, /详细模式只作用于网页会话/)
})

test('没有接通知器时 /detail 明确说不可用', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'im-detail-off-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ctx = { on() { return () => {} }, get: () => undefined }
  const engine = new ImEngine(
    ctx, new SessionMapStore(join(dir, 'sessions.json')), new SeenStore(join(dir, 'seen.json')),
    { cwd: dir, provider: 'p', model: 'm', agentPreset: '', mergeTimeoutSecs: 1, permissionPreset: '' },
    () => {}, undefined, undefined, undefined, undefined, undefined, [0], undefined, undefined,
  )
  t.after(() => engine.dispose())
  assert.match(engine.detailCommand(channel(), { chatId: 'c', kind: 'dm', text: '/detail' }), /当前账号没有接入非 IM 会话推送/)
})
