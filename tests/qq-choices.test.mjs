// QQ 按钮：keyboard 载荷、INTERACTION_CREATE 回调与 event_id 被动回复。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createQqChannel } from '../lib/channels/qq.js'

const waitFor = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms))

/** 只替换平台网络；网关、发消息、交互回执都走内存桩。 */
async function harness(t) {
  const originalFetch = globalThis.fetch
  const originalWebSocket = globalThis.WebSocket
  const requests = []
  let socket

  class MockWebSocket {
    constructor() {
      socket = this
      setTimeout(() => {
        this.onopen?.()
        this.onmessage?.({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 } }) })
      }, 0)
    }
    send() {}
    close() {}
  }

  globalThis.fetch = async (input, init) => {
    const url = String(input)
    const path = new URL(url).pathname
    const body = init?.body ? JSON.parse(init.body) : undefined
    requests.push({ path, method: String(init?.method ?? 'GET').toUpperCase(), body })
    if (url.endsWith('/app/getAppAccessToken')) return Response.json({ access_token: 'test-token', expires_in: 7200 })
    if (url.endsWith('/gateway')) return Response.json({ url: 'ws://qq.test' })
    if (path === '/v2/users/user-1/messages' || path === '/v2/groups/G1/messages') return Response.json({ id: 'out-1' })
    return Response.json({})
  }
  globalThis.WebSocket = MockWebSocket
  t.after(() => {
    globalThis.fetch = originalFetch
    globalThis.WebSocket = originalWebSocket
  })

  const channel = createQqChannel({ appId: 'app', appSecret: 'secret' }, () => {})
  let received
  channel.setMessageHandler((msg) => { received = msg })
  await channel.start()
  t.after(async () => { await channel.stop() })

  return {
    channel,
    requests,
    get received() { return received },
    /** 模拟网关推送一帧。 */
    async push(payload) {
      socket.onmessage({ data: JSON.stringify(payload) })
      await waitFor()
    },
    posts: () => requests.filter(item => item.path.endsWith('/messages')),
    acks: () => requests.filter(item => item.method === 'PUT' && item.path.startsWith('/interactions/')),
  }
}

test('sendChoices 发原生键盘：回调按钮、行宽按文本自适应、label 截到 20 字符', async (t) => {
  const f = await harness(t)
  await f.channel.sendChoices(
    { chatId: 'user-1', userId: 'user-1', kind: 'dm', text: '/menu', messageId: 'm-1' },
    '请选择操作',
    [
      { label: '新建会话', token: 'tok:0' },
      { label: '这个标题特别特别特别长', token: 'tok:1' },
      { label: '会话列表', token: 'tok:2' },
      { label: '模型设置', token: 'tok:3' },
    ],
  )

  const body = f.posts().at(-1)?.body
  assert.equal(body.msg_id, 'm-1', '卡片必须挂在这条命令的消息上')
  assert.equal(body.msg_type, 2)
  const rows = body.keyboard?.content?.rows
  assert.equal(rows.length, 2, '最宽 11 字符 → 每行 3 个，4 个按钮排成 2 行')
  assert.equal(rows[0].buttons.length, 3)
  assert.equal(rows[1].buttons.length, 1)
  const first = rows[0].buttons[0]
  assert.equal(first.action.type, 1, '必须是回调按钮；type=2 不会推 INTERACTION_CREATE')
  assert.equal(first.action.data, 'tok:0')
  assert.deepEqual(first.action.permission, { type: 2 })
  assert.ok(first.action.unsupport_tips.length > 0)
  assert.equal(first.group_id, 'choice')
  assert.ok([...rows[0].buttons[1].render_data.label].length <= 20, 'label 超过 20 字符平台会拒绝')
})

test('短标签排到 5 列：一屏尽可能多地显示按钮', async (t) => {
  const f = await harness(t)
  const buttons = Array.from({ length: 12 }, (_, index) => ({ label: `${index + 1} 选项`, token: `tok:${index}` }))
  await f.channel.sendChoices({ chatId: 'user-1', userId: 'user-1', kind: 'dm', text: '/menu', messageId: 'm-1' }, '菜单', buttons)
  const rows = f.posts().at(-1)?.body.keyboard?.content?.rows
  assert.equal(rows.length, 3, '12 个按钮按每行 5 个排 3 行')
  assert.deepEqual(rows.map(row => row.buttons.length), [5, 5, 2])
})

test('排不下的整卡降级，不先截掉几个按钮再发半份菜单', async (t) => {
  const f = await harness(t)
  const buttons = Array.from({ length: 26 }, (_, index) => ({ label: `第 ${index + 1} 个很长的选项`, token: `tok:${index}` }))
  await assert.rejects(() => f.channel.sendChoices({ chatId: 'user-1', userId: 'user-1', kind: 'dm', text: '/menu', messageId: 'm-1' }, '菜单', buttons),
    error => error?.reason === 'rejected')
  assert.deepEqual(f.posts(), [])
})

test('单聊按钮回调：回执 + actionToken 交给引擎', async (t) => {
  const f = await harness(t)
  await f.push({
    op: 0,
    t: 'INTERACTION_CREATE',
    d: {
      id: 'i-1',
      type: 11,
      scene: 'c2c',
      chat_type: 2,
      user_openid: 'user-1',
      data: { type: 11, resolved: { button_data: 'tok:0', button_id: 'choice-0' } },
    },
  })

  // 回执延后：同一个 interaction_id 只能回应一次，先 PUT 就把 event_id 用掉了。
  assert.equal(f.acks().length, 0, '还没回话时不抢回执，留给 event_id 发消息')
  assert.equal(f.received?.chatId, 'user-1')
  assert.equal(f.received?.userId, 'user-1')
  assert.equal(f.received?.kind, 'dm')
  assert.equal(f.received?.text, '')
  assert.equal(f.received?.actionToken, 'tok:0')
  assert.equal(f.received?.addressed, true)
  assert.equal(f.received?.context?.buttonId, 'choice-0')
})

test('群聊按钮回调：群 openid 前缀与群成员 openid 都要对上', async (t) => {
  const f = await harness(t)
  await f.push({
    op: 0,
    t: 'INTERACTION_CREATE',
    d: {
      id: 'i-2',
      type: 11,
      scene: 'group',
      chat_type: 1,
      group_openid: 'G1',
      group_member_openid: 'M1',
      data: { type: 11, resolved: { button_data: 'tok:1' } },
    },
  })
  assert.equal(f.received?.chatId, 'g:G1')
  assert.equal(f.received?.userId, 'M1')
  assert.equal(f.received?.kind, 'group')
  assert.equal(f.received?.actionToken, 'tok:1')
})

test('没有入站消息时，点按钮后的回复走 event_id', async (t) => {
  const f = await harness(t)
  await f.push({
    op: 0,
    t: 'INTERACTION_CREATE',
    d: {
      id: 'i-3',
      type: 11,
      scene: 'c2c',
      user_openid: 'user-1',
      data: { type: 11, resolved: { button_data: 'tok:0' } },
    },
  })
  await f.channel.send('user-1', '已处理')

  const body = f.posts().at(-1)?.body
  assert.equal(body.event_id, 'i-3', '卡片回调可以作为被动回复的 event_id')
  assert.equal(body.msg_id, undefined)
  assert.equal(body.msg_seq, undefined, 'msg_seq 只跟 msg_id 联合使用')
  assert.equal(f.acks().length, 0, '消息本身就是对事件的回应，不用再 PUT 回执')
})

test('非消息按钮事件（type=12）不点灯：不回执也不交给引擎', async (t) => {
  const f = await harness(t)
  await f.push({
    op: 0,
    t: 'INTERACTION_CREATE',
    d: { id: 'i-4', type: 12, scene: 'c2c', user_openid: 'user-1', data: { type: 12 } },
  })
  assert.equal(f.received, undefined)
  assert.equal(f.requests.some(item => item.path === '/interactions/i-4'), false)
})

test('声明按钮容量：上限 25，并按实际文本宽度决定每页数量', async (t) => {
  const f = await harness(t)
  assert.equal(f.channel.choiceLimits?.maxButtons, 25)
  assert.equal(f.channel.choiceLimits?.maxTextLength, 1500)
  assert.equal(f.channel.choiceLimits?.maxButtonText, 20)
  assert.equal(typeof f.channel.sendChoices, 'function')
  const short = Array.from({ length: 25 }, (_, index) => `${index + 1} 选项`)
  const long = Array.from({ length: 25 }, (_, index) => `选项${index + 1}`.padEnd(16, '长'))
  assert.equal(f.channel.choiceLimits.maxButtonsFor(short), 25)
  assert.equal(f.channel.choiceLimits.maxButtonsFor(long), 10, '长标签只能排 2 列 × 5 行')
})

test('卡片要求单列时一行只放一个按钮，最多 5 行', async (t) => {
  const f = await harness(t)
  const message = { chatId: 'user-1', userId: 'user-1', kind: 'dm', text: '/menu sessions', messageId: 'm-1' }
  const buttons = Array.from({ length: 4 }, (_, index) => ({ label: `${index + 1} D://very//long//workspace//path-${index}`, token: `tok:${index}` }))
  await f.channel.sendChoices(message, '选择工作区', buttons, { columns: 1 })
  const rows = f.posts().at(-1)?.body.keyboard?.content?.rows
  assert.deepEqual(rows.map(row => row.buttons.length), [1, 1, 1, 1], '单列：整行给一个按钮，长路径才放得下')
  assert.equal(f.channel.choiceLimits.maxButtonsFor(buttons.map(button => button.label), 1), 5, '单列容量 = 5 行')
  const six = [...buttons, { label: '5 D://other', token: 'tok:4' }, { label: '6 D://other', token: 'tok:5' }]
  await assert.rejects(() => f.channel.sendChoices(message, '选择工作区', six, { columns: 1 }), error => error?.reason === 'rejected')
})

test('主菜单指定 3 列时按 3 列排，而不是挤成 5 列', async (t) => {
  const f = await harness(t)
  const buttons = Array.from({ length: 9 }, (_, index) => ({ label: `${index + 1} 操作`, token: `tok:${index}` }))
  await f.channel.sendChoices({ chatId: 'user-1', userId: 'user-1', kind: 'dm', text: '/menu', messageId: 'm-1' }, '助手操作菜单', buttons, { columns: 3 })
  const rows = f.posts().at(-1)?.body.keyboard?.content?.rows
  assert.deepEqual(rows.map(row => row.buttons.length), [3, 3, 3])
})

test('单列卡片拿到更宽的按钮文本预算，多列保持窄预算', async (t) => {
  const f = await harness(t)
  assert.equal(f.channel.choiceLimits.maxButtonTextFor(1), 40, '整行按钮可以放下「名称 + 路径」')
  assert.equal(f.channel.choiceLimits.maxButtonTextFor(3), 20)
  assert.equal(f.channel.choiceLimits.maxButtonTextFor(), 20, '未指定列数时按普通预算')
})
