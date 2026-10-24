// QQ 通知投递：主动推送优先，平台拒绝时回退被动回复窗口。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createQqChannel, isQqProactiveRejection } from '../lib/channels/qq.js'
import { NotificationUnavailable } from '../lib/engine/types.js'

const waitFor = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms))

/** 只替换平台网络：token、网关地址与 /messages 都走内存桩。 */
async function harness(t, answer) {
  const originalFetch = globalThis.fetch
  const originalWebSocket = globalThis.WebSocket
  const posts = []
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
    if (url.endsWith('/app/getAppAccessToken')) return Response.json({ access_token: 'test-token', expires_in: 7200 })
    if (url.endsWith('/gateway')) return Response.json({ url: 'ws://qq.test' })
    if (url.includes('/messages')) {
      const body = JSON.parse(init?.body ?? '{}')
      posts.push(body)
      return answer(body, posts.length)
    }
    return Response.json({})
  }
  globalThis.WebSocket = MockWebSocket
  t.after(() => {
    globalThis.fetch = originalFetch
    globalThis.WebSocket = originalWebSocket
  })

  const channel = createQqChannel({ appId: 'app', appSecret: 'secret' }, () => {})
  channel.setMessageHandler(() => {})
  await channel.start()
  // 心跳与重连定时器会吊住事件循环，测试结束必须真的停掉渠道。
  t.after(async () => { await channel.stop() })
  return {
    channel,
    posts,
    /** 模拟用户在单聊里说过一句话：之后的被动回复都挂在它上面。 */
    async inbound(id, openid = 'user-1') {
      socket.onmessage({ data: JSON.stringify({ op: 0, t: 'C2C_MESSAGE_CREATE', d: { id, content: '在么', author: { user_openid: openid } } }) })
      await waitFor()
    },
  }
}

test('主动消息拒绝只看官方错误码或措辞', () => {
  assert.equal(isQqProactiveRejection(Object.assign(new Error('qq request rejected: err_code=11244'), { errCode: 11244 })), true)
  assert.equal(isQqProactiveRejection(Object.assign(new Error('nope'), { errCode: 22009 })), true)
  assert.equal(isQqProactiveRejection(new Error('机器人未开启主动消息权限')), true)
  assert.equal(isQqProactiveRejection(new Error('qq /v2/users/u/messages: HTTP 500 boom')), false)
  assert.equal(isQqProactiveRejection(Object.assign(new Error('forbidden'), { errCode: 50001 })), false)
  assert.equal(isQqProactiveRejection(new Error('socket hang up')), false)
  assert.equal(isQqProactiveRejection(undefined), false)
})

test('主动推送成功时只发一条，且不携带 msg_id', async (t) => {
  const { channel, posts, inbound } = await harness(t, () => Response.json({ id: 'out-1' }))
  await inbound('m-1')
  const mode = await channel.sendNotification('user-1', '任务完成')
  assert.equal(mode, 'active')
  assert.equal(posts.length, 1)
  assert.equal(posts[0].msg_id, undefined)
  assert.equal(posts[0].msg_type, 2)
})

test('平台拒绝主动消息时回退到最近入站消息的被动回复', async (t) => {
  const { channel, posts, inbound } = await harness(t, (body) => body.msg_id
    ? Response.json({ id: 'out-passive' })
    : Response.json({ code: 11244, message: 'robot has no proactive permission' }, { status: 403 }))
  await inbound('m-7')
  const mode = await channel.sendNotification('user-1', '任务完成')
  assert.equal(mode, 'passive')
  assert.equal(posts.length, 2)
  assert.equal(posts[0].msg_id, undefined, '第一次必须是主动推送')
  assert.equal(posts[1].msg_id, 'm-7', '回退必须挂在最近一条入站消息上')
  assert.ok(posts[1].msg_seq > 0)
})

test('从未收到过入站消息时，主动推送被拒即明确报不可用', async (t) => {
  const { channel, posts } = await harness(t, () => Response.json({ code: 11244, message: 'no proactive' }, { status: 403 }))
  await assert.rejects(() => channel.sendNotification('user-9', '任务完成'), (error) => {
    assert.ok(error instanceof NotificationUnavailable, `实际错误：${error}`)
    assert.match(error.message, /没有可借用的被动回复 msg_id/)
    return true
  })
  assert.equal(posts.length, 1)
})

test('非主动消息类的失败不触发回退，避免把网络故障当成权限问题', async (t) => {
  const { channel, posts, inbound } = await harness(t, () => Response.json({ message: 'boom' }, { status: 500 }))
  await inbound('m-2')
  await assert.rejects(() => channel.sendNotification('user-1', '任务完成'))
  assert.equal(posts.length, 1, '只尝试主动推送一次')
})

test('被动回复配额用尽后不再回退，按不可用收口', async (t) => {
  const { channel, posts, inbound } = await harness(t, (body) => body.msg_id
    ? Response.json({ id: 'out-passive' })
    : Response.json({ code: 22009, message: 'proactive quota exhausted' }, { status: 403 }))
  await inbound('m-3')
  for (let index = 0; index < 4; index += 1) {
    assert.equal(await channel.sendNotification('user-1', `第 ${index} 条`), 'passive')
  }
  await assert.rejects(() => channel.sendNotification('user-1', '第 5 条'), (error) => error instanceof NotificationUnavailable)
  assert.equal(posts.filter(body => body.msg_id).length, 4, '同一条入站消息最多用 4 次被动回复')
})

test('IM 会话的原被动回复路径保持不变：有 msg_id 就继续挂载', async (t) => {
  const { channel, posts, inbound } = await harness(t, () => Response.json({ id: 'out' }))
  await inbound('m-4')
  await channel.send('user-1', '普通回复')
  assert.equal(posts.length, 1)
  assert.equal(posts[0].msg_id, 'm-4')
})
