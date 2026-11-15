import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

test('会话行右键菜单注入「监听 / 响应」两项，并只认本插件接入过的会话', () => {
  assert.match(client, /function installSessionStateMenu\(options\)/)
  assert.match(client, /data-ima-session-state-menu/)
  // 从右键命中的会话行取 sessionId（宿主用 data-row-key="session:<id>"）。
  assert.match(client, /closest\('\[data-row-key\^="session:"\]'\)/)
  // 只给频道会话加项目：不在成员表里的会话直接返回。
  assert.match(client, /const state = channelSessionState\(sessionId\);\n\s*if \(!state\) return;/)
  // 菜单里出现「监听」和「响应」两种切换。
  assert.match(client, /监听：/)
  assert.match(client, /响应：/)
})

test('菜单点击走管理 API，并带回最新分组刷新图标', () => {
  assert.match(client, /installSessionStateMenu\(\{/)
  assert.match(client, /api\("\/session-flags", \{/)
  assert.match(client, /method: "POST"/)
  assert.match(client, /body: JSON\.stringify\(Object\.assign\(\{ sessionId \}, patch\)\)/)
  // api() 在拿到 groups 时会刷新成员表，图标与菜单状态一起更新。
  assert.match(client, /Array\.isArray\(data\.groups\)\) updateChannelMembership\(data\.groups\)/)
})

test('成员状态缓存里带上有效监听开关，供菜单显示开/关', () => {
  assert.match(client, /notify: session\.notify === true/)
  assert.match(client, /prev\.notify !== state\.notify/)
})
