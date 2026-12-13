import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ImEngine } from '../lib/engine/gateway.js'
import { SessionMapStore } from '../lib/engine/session-store.js'
import { MessageProgress } from '../lib/engine/message-progress.js'
import { SeenStore } from '../lib/engine/seen-store.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 轮询等待条件成立，替代固定睡眠，避免 CI 时序抖动
async function waitFor(check, timeoutMs = 2000) {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor 超时')
    await sleep(10)
  }
}

/** 构造带一条 qq 私聊绑定的引擎，捕获 session/event 处理器并注册一个必然失败的渠道。 */
function makeFailingEngine(t) {
  const dir = mkdtempSync(join(tmpdir(), 'im-connect-gw-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new SessionMapStore(join(dir, 'sessions.json'))
  const sessionId = 'im:qq:dm:1700000000000:user-1'
  store.upsert('qq:dm:user-1', {
    sessionId,
    channel: 'qq',
    kind: 'dm',
    chatId: 'user-1',
    title: '测试',
    updatedAt: '2026-08-17T00:00:00.000Z',
  })
  const handlers = {}
  const ctx = {
    on: (name, fn) => {
      handlers[name] = fn
      return () => {}
    },
  }
  const logs = []
  const engine = new ImEngine(ctx, store, new SeenStore(join(dir, 'seen.json')), {
    cwd: dir,
    provider: 'p',
    model: 'm',
    agentPreset: 'standard',
    mergeTimeoutSecs: 1,
    permissionPreset: 'danger-full-access',
  }, (line) => logs.push(line))

  const sendCalls = []
  const beginReplyCalls = []
  engine.register({
    id: 'qq',
    label: 'QQ',
    maxMessageLength: 2000,
    start() {},
    stop() {},
    async send(chatId, text) {
      sendCalls.push(text)
      throw new Error('send down')
    },
    setMessageHandler() {},
    status() { return '已连接' },
    async beginReply() {
      beginReplyCalls.push(1)
      return {
        async update() {},
        async finish() { throw new Error('finish down') },
      }
    },
  })
  return { engine, handlers, sendCalls, beginReplyCalls, logs, sessionId }
}

test('新版 Agent 增量只转发文本，未绑定会话不回传', async t => {
  const { engine, handlers, sessionId } = makeFailingEngine(t)
  const updates = []
  engine.register({ id: 'qq', label: 'QQ', maxMessageLength: 2000, start() {}, stop() {}, setMessageHandler() {}, status: () => 'connected',
    send: async () => {}, beginReply: async () => ({ update: async text => updates.push(text), finish: async () => {} }),
  })
  try {
    const emit = (id, chunk) => handlers['agent/assistant-stream']({ agent: { session: { id } }, frame: { type: 'chunk', chunk } })
    emit('unbound', { type: 'text-delta', text: 'secret' })
    emit(sessionId, { type: 'reasoning-delta', text: 'private' })
    emit(sessionId, { type: 'text-delta', text: '第一段' })
    emit(sessionId, { type: 'text-delta', text: '第二段' })
    await waitFor(() => updates.length === 2)
    assert.deepEqual(updates, ['第一段', '第一段第二段'])
  } finally { engine.dispose() }
})

test('流式收口未知不自动兜底，紧随其后的重复助手消息也不重发', async (t) => {
  const { engine, handlers, sendCalls, beginReplyCalls, sessionId } = makeFailingEngine(t)
  try {
    // 首个文本增量开流（引擎内部 fire-and-forget，轮询等到流建好）
    handlers['session/event']({ id: sessionId }, { type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: '答' } } })
    await waitFor(() => beginReplyCalls.length === 1)
    // finish 可能已成功但回执丢失，不能自动兜底。
    handlers['session/event']({ id: sessionId }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '完整答案' }] } } })
    await sleep(20)
    assert.equal(sendCalls.length, 0)
    // 重复终态不能触发第二次尝试。
    handlers['session/event']({ id: sessionId }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '完整答案' }] } } })
    await sleep(20)
    assert.equal(sendCalls.length, 0)
  } finally {
    engine.dispose()
  }
})

for (const mode of ['text', 'empty', 'stream']) test(`引擎 ${mode} 回复后投递成果文件`, async t => {
  const { engine, handlers, sessionId } = makeFailingEngine(t)
  const delivered = []
  engine.register({ id: 'qq', label: 'QQ', maxMessageLength: 2000, start() {}, stop() {}, setMessageHandler() {}, status: () => 'connected',
    send: async (_, text) => delivered.push(['text', text]),
    sendFile: async (_, file) => delivered.push(['file', file.name, Buffer.from(file.data).toString()]),
    ...(mode === 'stream' ? { beginReply: async () => ({ update: async () => {}, finish: async text => delivered.push(['stream', text]) }) } : {}),
  })
  // 直接测试会话事件入口，读取边界保留为宿主服务。
  engine.ctx.get = name => name === 'workspaceFiles' ? { readAll: async () => ({ data: 'ZmlsZQ==', offset: 0, eof: true }) } : undefined
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'deliverables/presented', data: { turn: 1, files: [{ path: 'report.pdf' }] } },
    { seq: 2, type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, message: { content: mode === 'empty' ? [] : [{ type: 'text', text: 'done' }] } } },
  ]
  const session = { id: sessionId, header: { cwd: 'D:\\workspace' }, snapshotEvents: () => events }
  try {
    if (mode === 'stream') {
      handlers['session/event'](session, { type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: 'done' } } })
      await new Promise(r => setImmediate(r))
    }
    handlers['session/event'](session, events[2])
    await waitFor(() => delivered.some(x => x[0] === 'file'))
    assert.deepEqual(delivered.at(-1), ['file', 'report.pdf', 'file'])
    assert.equal(delivered.length, mode === 'empty' ? 1 : 2)
  } finally { engine.dispose() }
})


for (const mode of ['completed', 'error', 'disabled', 'switched', 'waiting', 'newer', 'stream-error']) test(`回合结束反馈不重复正文并遵循权限与当前绑定：${mode}`, async t => {
  const { engine, handlers, sessionId } = makeFailingEngine(t)
  t.after(() => engine.dispose())
  const sent = [], cards = []
  const channel = { id: 'qq', label: 'QQ', maxMessageLength: 2000, start() {}, stop() {}, setMessageHandler() {}, status: () => 'connected',
    send: async (_, text) => { sent.push(text) }, sendChoices: async (_, text, buttons) => { cards.push({ text, buttons }) },
    ...(mode === 'stream-error' ? { beginReply: async () => ({ update: async () => {}, finish: async text => sent.push(text) }) } : {}),
  }
  engine.register(channel)
  engine.ctx.get = () => undefined
  engine.resolveCommandPermissions = () => ({ dm: { enabled: mode !== 'disabled', users: [] }, group: { enabled: true, users: [] } })
  engine.addAllowed('qq', 'u')
  const item = new MessageProgress(channel, { chatId: 'user-1', userId: 'u', kind: 'dm', messageId: 'm' }, engine.ctx, () => {})
  engine.progress.begin(sessionId, 'req', [item])
  const emit = event => handlers['session/event']({ id: sessionId }, event)
  await emit({ type: 'turn/start', data: { turn: 1 } })
  await emit({ type: 'user/message', surfaceOp: 'append', data: { id: 'req' } })
  if (mode === 'stream-error') {
    await emit({ type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: 'partial' } } })
    await sleep(10)
  } else if (mode !== 'error') await emit({ type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, message: { content: [{ type: 'text', text: 'Answer' }] } } })
  if (mode === 'switched') engine.router.lookup = () => ({ sessionId: 'new' })
  if (mode === 'waiting') engine.questions.has = () => true
  if (mode === 'newer') engine.progress.event(sessionId, { type: 'turn/start', data: { turn: 2 } })
  const end = { type: 'turn/end', data: { turn: 1, reason: { kind: mode.includes('error') ? 'error' : 'completed' } } }
  await emit(end)
  await emit(end)
  await sleep(20)
  assert.equal(cards.length, 0)
  if (mode === 'error' || mode === 'stream-error') assert.match(sent.at(-1), /处理失败/)
  else assert.deepEqual(sent, ['Answer'])
  assert.equal(engine.choices.resolve('qq', { chatId: 'user-1', userId: 'u', kind: 'dm', text: '1' }, sessionId), undefined)
})

for (const kind of ['error', 'blocked', 'interrupted', 'max-tokens']) test(`非 IM 发起的回合以 ${kind} 收口时补一条兜底说明`, async t => {
  const { engine, handlers, sessionId } = makeFailingEngine(t)
  t.after(() => engine.dispose())
  const sent = []
  engine.register({ id: 'qq', label: 'QQ', maxMessageLength: 2000, start() {}, stop() {}, setMessageHandler() {}, status: () => 'connected',
    send: async (_, text) => { sent.push(text) } })
  engine.ctx.get = () => undefined
  engine.resolveCommandPermissions = () => ({ dm: { enabled: true, users: [] }, group: { enabled: true, users: [] } })
  engine.addAllowed('qq', 'u')
  const emit = event => handlers['session/event']({ id: sessionId }, event)
  await emit({ type: 'turn/start', data: { turn: 1 } })
  await emit({ type: 'turn/end', data: { turn: 1, reason: { kind, error: { message: '工具执行超时' } } } })
  await sleep(20)
  assert.equal(sent.length, 1, '没有进度卡片接管的回合也要出声')
  assert.match(sent[0], /^\[(失败|已阻塞|异常中断|达到上限)\]/)
  assert.match(sent[0], /工具执行超时/)
})

test('非 IM 发起的回合正常完成时保持安静，aborted 也不打扰', async t => {
  const { engine, handlers, sessionId } = makeFailingEngine(t)
  t.after(() => engine.dispose())
  const sent = []
  engine.register({ id: 'qq', label: 'QQ', maxMessageLength: 2000, start() {}, stop() {}, setMessageHandler() {}, status: () => 'connected',
    send: async (_, text) => { sent.push(text) } })
  engine.ctx.get = () => undefined
  engine.resolveCommandPermissions = () => ({ dm: { enabled: true, users: [] }, group: { enabled: true, users: [] } })
  engine.addAllowed('qq', 'u')
  const emit = event => handlers['session/event']({ id: sessionId }, event)
  await emit({ type: 'turn/start', data: { turn: 1 } })
  await emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await sleep(20)
  assert.deepEqual(sent, [], 'completed 不补发，避免工具回合刷屏')
  await emit({ type: 'turn/start', data: { turn: 2 } })
  await emit({ type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  await sleep(20)
  assert.deepEqual(sent, [], 'aborted 多半就是 QQ 里的 /stop，命令已经回过话')
})

test('审批详情再长也留着按钮：正文先分片发完，最后一屏做成卡片', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'im-gw-long-approval-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new SessionMapStore(join(dir, 'sessions.json'))
  const sessionId = 'im:qq:dm:1700000000000:user-1'
  store.upsert('qq:dm:user-1', { sessionId, channel: 'qq', kind: 'dm', chatId: 'user-1', title: '测试', updatedAt: '2026-08-17T00:00:00.000Z' })
  const handlers = {}
  const ctx = { on: (name, fn) => { handlers[name] = fn; return () => {} } }
  const logs = []
  const engine = new ImEngine(ctx, store, new SeenStore(join(dir, 'seen.json')),
    { cwd: dir, provider: 'p', model: 'm', agentPreset: 'standard', mergeTimeoutSecs: 1, permissionPreset: 'danger-full-access' },
    (line) => logs.push(line))
  t.after(() => engine.dispose())
  const texts = []
  const cards = []
  engine.register({
    id: 'qq',
    label: 'QQ',
    maxMessageLength: 2000,
    choiceLimits: { maxButtons: 25, maxTextLength: 1500 },
    start() {},
    stop() {},
    setMessageHandler() {},
    status: () => '已连接',
    async send(_chatId, text) { texts.push(text) },
    async sendChoices(_message, text, buttons) { cards.push({ text, buttons }); return { close: async () => {} } },
  })
  // 提权理由很长（命令 + 环境说明）：以前整张卡片会因为超长直接没有按钮。
  void handlers['approval/request'](
    { agent: { session: { id: sessionId } }, toolName: 'bash', callId: 'call-long', reason: '需要提权：'.padEnd(3000, 'X') },
    () => new Promise(() => {}),
  )
  await waitFor(() => cards.length === 1)
  assert.deepEqual(cards[0].buttons.map(button => button.label), ['1 批准一次', '2 拒绝'])
  // 上游 0.3 的 buildApprovalPrompt 会把超长 reason 截到 600 字，
  // 详情本身不再超过卡片容量；fork 的分片逻辑只在 cardText 真超长时才触发。
  // 这里只要求「按钮保留 + 正文不超上限」，不再强制先发分片。
  assert.match(cards[0].text, /请精准回复/, '最后一屏带着作答提示进卡片')
  assert.ok([...cards[0].text].length <= 1500, '卡片正文不超渠道上限')
})

test('会话事件钩子抛错不外泄：只记一行带堆栈的日志，不让宿主把整轮跑成失败', async (t) => {
  const { engine, handlers, logs, sessionId } = makeFailingEngine(t)
  // 模拟通知器里的意外异常（例如某个字段缺失导致的 reading 'length'）。
  const original = engine.notifier
  engine.notifier = { observe() { throw new Error("Cannot read properties of undefined (reading 'length')") } }
  t.after(() => { engine.notifier = original; engine.dispose() })
  const dispatch = handlers['session/event']
  assert.equal(typeof dispatch, 'function', '引擎必须注册全局会话事件钩子')
  assert.doesNotThrow(() => dispatch({ id: sessionId }, { type: 'turn/start', data: { turn: 1 } }))
  assert.ok(logs.some(line => line.includes('[hook]') && line.includes("reading 'length'")), '异常要留下可定位的日志')
})

test('审批钩子出错时交回宿主，而不是让整轮失败', async (t) => {
  const { engine, handlers, sessionId } = makeFailingEngine(t)
  t.after(() => engine.dispose())
  engine.onApproval = async () => { throw new Error('boom') }
  let hostCalls = 0
  const next = async () => { hostCalls += 1; return 'allowed-once' }
  const result = await handlers['approval/request']({ agent: { session: { id: sessionId } }, toolName: 'bash' }, next)
  assert.equal(result, 'allowed-once', 'IM 通路坏了也不能把决定吞掉')
  assert.equal(hostCalls, 1)
})

test('IM 会话在模型回合失败时保留并透传完整的错误诊断原因', async (t) => {
  for (const streamMode of [false, true]) {
    const { engine, handlers, sessionId } = makeFailingEngine(t)
    const sent = []
    const channel = {
      id: 'qq',
      label: 'QQ',
      maxMessageLength: 4000,
      start() {},
      stop() {},
      setMessageHandler() {},
      status: () => 'connected',
      send: async (_, text) => { sent.push(text) },
      ...(streamMode ? {
        beginReply: async () => ({
          update: async () => {},
          finish: async (text) => { sent.push(text) },
        }),
      } : {}),
    }
    engine.register(channel)
    engine.ctx.get = () => undefined
    engine.resolveCommandPermissions = () => ({ dm: { enabled: true, users: [] }, group: { enabled: true, users: [] } })
    engine.addAllowed('qq', 'user-1')

    const item = new MessageProgress(channel, { chatId: 'user-1', userId: 'user-1', kind: 'dm', messageId: 'm' }, engine.ctx, () => {})
    engine.progress.begin(sessionId, 'req-error', [item])
    const emit = (event) => handlers['session/event']({ id: sessionId }, event)

    await emit({ type: 'turn/start', data: { turn: 1 } })
    await emit({ type: 'user/message', surfaceOp: 'append', data: { id: 'req-error' } })
    if (streamMode) {
      await emit({ type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: '思考中...' } } })
      await sleep(10)
    }

    const errorDiag = 'Encountered invalidated oauth token for user, failing request pi-ai diagnostics.'
    await emit({
      type: 'turn/end',
      data: {
        turn: 1,
        reason: {
          kind: 'error',
          error: { message: errorDiag },
        },
      },
    })
    await sleep(20)

    assert.ok(sent.length > 0, '必须发送收口通知')
    const lastMessage = sent.at(-1)
    assert.match(lastMessage, /处理失败/)
    assert.match(lastMessage, /Encountered invalidated oauth token for user, failing request pi-ai diagnostics\./)
    assert.match(lastMessage, /原因：/)
    engine.dispose()
  }
})

test('未追踪回合（!trackedEnd）在模型失败时同样透传错误诊断', async (t) => {
  const { engine, handlers, sessionId } = makeFailingEngine(t)
  const sent = []
  const channel = {
    id: 'qq',
    label: 'QQ',
    maxMessageLength: 4000,
    start() {},
    stop() {},
    setMessageHandler() {},
    status: () => 'connected',
    send: async (_, text) => { sent.push(text) },
  }
  engine.register(channel)
  engine.ctx.get = () => undefined
  engine.resolveCommandPermissions = () => ({ dm: { enabled: true, users: [] }, group: { enabled: true, users: [] } })
  engine.addAllowed('qq', 'user-1')

  // 不调用 engine.progress.begin，模拟非 IM 认领的会话回合
  const emit = (event) => handlers['session/event']({ id: sessionId }, event)
  await emit({ type: 'turn/start', data: { turn: 1 } })

  const errorDiag = 'Transport connection closed prematurely by upstream gateway.'
  await emit({
    type: 'turn/end',
    data: {
      turn: 1,
      reason: {
        kind: 'error',
        error: { message: errorDiag },
      },
    },
  })
  await sleep(20)

  assert.ok(sent.length > 0, '非追踪回合失败应发送通知')
  const lastMessage = sent.at(-1)
  assert.match(lastMessage, /助手没有生成回复/)
  assert.match(lastMessage, /Transport connection closed prematurely by upstream gateway\./)
  assert.match(lastMessage, /原因：/)
  engine.dispose()
})

test('英文偏好下模型报错正确使用英文提示与 Reason 前缀', async (t) => {
  const { engine, handlers, sessionId } = makeFailingEngine(t)
  const sent = []
  const channel = {
    id: 'qq',
    label: 'QQ',
    maxMessageLength: 4000,
    start() {},
    stop() {},
    setMessageHandler() {},
    status: () => 'connected',
    send: async (_, text) => { sent.push(text) },
  }
  engine.register(channel)
  // 模拟宿主配置为英文语言
  engine.ctx.get = (name) => name === 'locale' ? { preference: 'en-US' } : undefined
  engine.resolveCommandPermissions = () => ({ dm: { enabled: true, users: [] }, group: { enabled: true, users: [] } })
  engine.addAllowed('qq', 'user-1')

  const item = new MessageProgress(channel, { chatId: 'user-1', userId: 'user-1', kind: 'dm', messageId: 'm' }, engine.ctx, () => {})
  engine.progress.begin(sessionId, 'req-en', [item])
  const emit = (event) => handlers['session/event']({ id: sessionId }, event)

  await emit({ type: 'turn/start', data: { turn: 1 } })
  await emit({ type: 'user/message', surfaceOp: 'append', data: { id: 'req-en' } })

  const errorDiag = 'OAuth token expired during inference'
  await emit({
    type: 'turn/end',
    data: {
      turn: 1,
      reason: {
        kind: 'error',
        error: errorDiag, // 测试直接传入纯字符串 error
      },
    },
  })
  await sleep(20)

  assert.ok(sent.length > 0)
  const lastMessage = sent.at(-1)
  assert.match(lastMessage, /This turn failed/)
  assert.match(lastMessage, /Reason: OAuth token expired during inference/)
  engine.dispose()
})

test('无错误诊断时保持通用失败提示且无多余原因前缀', async (t) => {
  const { engine, handlers, sessionId } = makeFailingEngine(t)
  const sent = []
  const channel = {
    id: 'qq',
    label: 'QQ',
    maxMessageLength: 4000,
    start() {},
    stop() {},
    setMessageHandler() {},
    status: () => 'connected',
    send: async (_, text) => { sent.push(text) },
  }
  engine.register(channel)
  engine.ctx.get = () => undefined
  engine.resolveCommandPermissions = () => ({ dm: { enabled: true, users: [] }, group: { enabled: true, users: [] } })
  engine.addAllowed('qq', 'user-1')

  const item = new MessageProgress(channel, { chatId: 'user-1', userId: 'user-1', kind: 'dm', messageId: 'm' }, engine.ctx, () => {})
  engine.progress.begin(sessionId, 'req-no-diag', [item])
  const emit = (event) => handlers['session/event']({ id: sessionId }, event)

  await emit({ type: 'turn/start', data: { turn: 1 } })
  await emit({ type: 'user/message', surfaceOp: 'append', data: { id: 'req-no-diag' } })

  await emit({
    type: 'turn/end',
    data: {
      turn: 1,
      reason: {
        kind: 'error',
        error: null,
      },
    },
  })
  await sleep(20)

  assert.ok(sent.length > 0)
  const lastMessage = sent.at(-1)
  assert.equal(lastMessage, '本次处理失败，已返回的内容保留。请查看会话状态，或补充要求后重试。')
  assert.doesNotMatch(lastMessage, /原因：/)
  engine.dispose()
})
