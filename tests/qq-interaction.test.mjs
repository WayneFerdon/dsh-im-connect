// QQ 按钮回调：回执与被动回复共用同一个 interaction_id，只能二选一。
// 只替换平台网络与 WebSocket，不连接真实账号。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createQqChannel } from '../lib/channels/qq.js'

const INVALID_EVENT_ID = { message: '请求参数event_id无效', code: 40034025, err_code: 40034025 }

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('QQ 按钮回调测试等待超时')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/** 起一个只走假网络、假网关的 QQ 渠道；`onPost` 可以按第几次发送返回平台错误。 */
async function boot(onPost) {
  const puts = []
  const posts = []
  const received = []
  let socket
  const originalFetch = globalThis.fetch
  const originalWebSocket = globalThis.WebSocket
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input)
    if (url.endsWith('/app/getAppAccessToken')) return Response.json({ access_token: 'test-token', expires_in: 7200 })
    if (url.endsWith('/gateway')) return Response.json({ url: 'ws://qq.test' })
    if (init.method === 'PUT') { puts.push(url); return Response.json({}) }
    const body = JSON.parse(String(init.body ?? '{}'))
    posts.push({ url, body })
    const rejection = onPost?.(posts.length - 1, body)
    if (rejection) return new Response(JSON.stringify(rejection), { status: 400, headers: { 'content-type': 'application/json' } })
    return Response.json({ id: 'msg-1' })
  }
  globalThis.WebSocket = class {
    constructor() {
      socket = this
      setTimeout(() => {
        this.onopen?.()
        this.onmessage?.({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 45000 } }) })
      }, 0)
    }
    send() {}
    close() {}
  }
  const channel = createQqChannel({ appId: 'app', appSecret: 'secret' }, () => {})
  channel.setMessageHandler(message => { received.push(message) })
  await channel.start()
  await waitFor(() => socket !== undefined)
  const tap = () => socket.onmessage?.({
    data: JSON.stringify({
      op: 0,
      t: 'INTERACTION_CREATE',
      d: { id: 'evt-1', type: 11, scene: 'c2c', chat_type: 2, user_openid: 'user-1', data: { type: 11, resolved: { button_data: 'token:0' } } },
    }),
  })
  return {
    puts, posts, received, tap, channel,
    restore: async () => { await channel.stop(); globalThis.fetch = originalFetch; globalThis.WebSocket = originalWebSocket },
  }
}

test('点按钮后回话：借 event_id 发出，不再占用回执', async (t) => {
  const env = await boot()
  t.after(() => env.restore())
  env.tap()
  await waitFor(() => env.received.length === 1)
  assert.equal(env.received[0]?.actionToken, 'token:0')
  assert.equal(env.puts.length, 0, '回执延后：先给引擎机会用 event_id 回话')

  await env.channel.send('user-1', '已批准。')
  assert.equal(env.posts.length, 1)
  assert.equal(env.posts[0].body.event_id, 'evt-1', '这次回复借按钮回调的 event_id 发出')
  await waitFor(() => env.puts.length > 0, 600).catch(() => undefined)
  assert.equal(env.puts.length, 0, '消息本身就是对事件的回应，不需要再 PUT 回执')
})

test('event_id 已被平台判无效：改用主动推送，并补上回执', async (t) => {
  const env = await boot(index => (index === 0 ? INVALID_EVENT_ID : undefined))
  t.after(() => env.restore())
  env.tap()
  await waitFor(() => env.received.length === 1)

  await env.channel.send('user-1', '已批准。')
  assert.equal(env.posts.length, 2, '第一次带 event_id 被拒，换主动推送再发一次')
  assert.equal(env.posts[0].body.event_id, 'evt-1')
  assert.equal(env.posts[1].body.event_id, undefined)
  assert.ok(env.puts.some(url => url.includes('/interactions/evt-1')), 'event_id 用不掉了就补回执，客户端不会一直转圈')
})

test('一直没回话：延时后兜底回执', async (t) => {
  const env = await boot()
  t.after(() => env.restore())
  env.tap()
  await waitFor(() => env.received.length === 1)
  await waitFor(() => env.puts.length > 0)
  assert.ok(env.puts[0].includes('/interactions/evt-1'))
})
