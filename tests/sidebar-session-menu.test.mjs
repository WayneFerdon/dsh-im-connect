import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

test('会话行右键菜单走官方 list 插槽 sidebar.workspaces.session.menu.item', () => {
  // 官方 list 插槽：每条一个唯一 id，与宿主 SessionMenu 共存（v1.11.7）。
  assert.match(client, /ctx\.slots\.inject\("sidebar\.workspaces\.session\.menu\.item"/)
  assert.match(client, /name: "sidebar\.workspaces\.session\.menu\.item",\n\s*id,/)
  assert.match(client, /"im-connect-session-notify"/)
  assert.match(client, /"im-connect-session-responding"/)
  // 会话 id 直接取宿主传进来的 ownerProps，不再从 DOM / data-row-key 猜。
  assert.match(client, /const sessionId = props \? props\.sessionId : undefined;/)
  // 不在成员表里的会话不显示这两项。
  assert.match(client, /const state = sessionId \? channelSessionState\(sessionId\) : undefined;\n\s*if \(!state\) return null;/)
  // 绝不能注册 contextMenu.content：宿主已占用 key 'session'，keyed 插槽同 key
  // 同 priority 会抛 already-has-an-entry，冷启动求值即挂死整个 web boot。
  assert.doesNotMatch(client, /inject\("contextMenu\.content"/)
  assert.doesNotMatch(client, /data-ima-session-state-menu/)
  assert.doesNotMatch(client, /installSessionStateMenu/)
})

test('两个菜单项：监听 / 响应，点击走管理 API 并经 useMenuOpenState 关闭菜单', () => {
  assert.match(client, /监听：/)
  assert.match(client, /响应：/)
  assert.match(client, /api\("\/session-flags", \{ method: "POST"/)
  assert.match(client, /Object\.assign\(\{ sessionId \}, buildPatch\(on\)\)\)/)
  assert.match(client, /\(on\) => \(\{ listening: !on \}\)/)
  assert.match(client, /\(on\) => \(\{ responding: !on \}\)/)
  // 官方收起菜单通道：useMenuOpenState()[1](false)。
  assert.match(client, /typeof menuState\[1\] === "function"\) menuState\[1\]\(false\)/)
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
