import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

test('会话行右键菜单走官方 contextMenu.content 插槽，用 target 里的 sessionId', () => {
  // 官方 keyed 插槽：key 就是 target.kind（会话菜单是 'session'）。
  assert.match(client, /ctx\.slots\.inject\("contextMenu\.content"/)
  assert.match(client, /name: "contextMenu\.content",\n\s*key: "session"/)
  // 会话 id 直接取宿主传进来的 target，不再从 DOM / data-row-key 猜。
  assert.match(client, /const raw = target && target\.kind === "session" && target\.value \? target\.value\.sessionId : undefined;/)
  assert.match(client, /const sessionId = typeof raw === "string" \? raw : "";/)
  // 不在成员表里的会话不显示这两项。
  assert.match(client, /const state = sessionId \? channelSessionState\(sessionId\) : undefined;\n\s*if \(!state\) return null;/)
  // 旧的 DOM 注入实现已经移除，避免和官方插槽重复。
  assert.doesNotMatch(client, /data-ima-session-state-menu/)
  assert.doesNotMatch(client, /installSessionStateMenu/)
})

test('两个菜单项：监听 / 响应，点击走管理 API 并关闭菜单', () => {
  assert.match(client, /监听：/)
  assert.match(client, /响应：/)
  assert.match(client, /api\("\/session-flags", \{ method: "POST"/)
  assert.match(client, /Object\.assign\(\{ sessionId \}, patch\)/)
  assert.match(client, /typeof ownerProps\.dismiss === "function"\) ownerProps\.dismiss\(\)/)
  // 菜单项用原生 button[role=menuitem]，键盘与读屏都能识别。
  assert.match(client, /role: "menuitem"/)
  // api() 在拿到 groups 时会刷新成员表，图标与菜单状态一起更新。
  assert.match(client, /Array\.isArray\(data\.groups\)\) updateChannelMembership\(data\.groups\)/)
})

test('菜单项样式跟随宿主主题；成员状态带有效监听开关', () => {
  assert.match(client, /\.ima-context-menu-item\{/)
  assert.match(client, /var\(--dsw-alias-label-primary/)
  assert.match(client, /var\(--dsw-alias-interactive-bg-hover/)
  assert.match(client, /notify: session\.notify === true/)
  assert.match(client, /prev\.notify !== state\.notify/)
})
