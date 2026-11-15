import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

test('会话行右键菜单走宿主 contextMenus 服务注册原生 action', () => {
  // v1.11.8：与「置顶/重命名/归档」同一条渲染管线（primitives.Menu），样式天然原生；
  // v1.11.7 的 list 插槽自绘按钮已弃用——宿主菜单项是 CSS-module 哈希类，自绘永远复刻不了。
  assert.match(client, /const inject = \["slots", "sessions", "workspaces", "locale", "contextMenus"\];/)
  assert.match(client, /const contextMenus = ctx\.contextMenus;/)
  assert.match(client, /contextMenus\.register\(\{/)
  assert.match(client, /target: "session",\n\s*order: 400,/)
  assert.match(client, /observe: \(\) => \[flagObservable, ctx\.locale\]\.filter\(Boolean\),/)
  // 只在 IM 已接入的会话上出现；其余返回空数组（原生菜单隐藏空贡献）。
  assert.match(client, /const state = target \? channelSessionState\(target\.sessionId\) : undefined;\n\s*if \(!state\) return \[\];/)
  // 绝不能注册 contextMenu.content：宿主 SessionMenu 占着 key 'session'，keyed 同 key
  // 同 priority 会抛 already-has-an-entry，冷启动求值即挂死整个 web boot（v1.11.6 教训）。
  assert.doesNotMatch(client, /inject\("contextMenu\.content"/)
  assert.doesNotMatch(client, /inject\("sidebar\.workspaces\.session\.menu\.item"/)
  assert.doesNotMatch(client, /ima-context-menu-item/)
  assert.doesNotMatch(client, /data-ima-session-state-menu/)
  assert.doesNotMatch(client, /installSessionStateMenu/)
})

test('两个菜单项文案为「切换xx：当前[开/关]」，点击走管理 API', () => {
  assert.match(client, /"切换监听：当前" \+ \(on \? "开" : "关"\)/)
  assert.match(client, /"切换响应：当前" \+ \(on \? "开" : "关"\)/)
  assert.match(client, /Toggle listening: currently /)
  assert.match(client, /Toggle responding: currently /)
  assert.match(client, /api\("\/session-flags", \{ method: "POST"/)
  assert.match(client, /Object\.assign\(\{ sessionId: target\.sessionId \}, buildPatch\(on\)\)\)/)
  assert.match(client, /\(on\) => \(\{ listening: !on \}\)/)
  assert.match(client, /\(on\) => \(\{ responding: !on \}\)/)
  // 会话级监听/响应变化经 flagObservable 触发菜单 resolve 重算。
  assert.match(client, /channelMembershipListeners\.add\(listener\);/)
  // 图标走 keyed 插槽 contextMenu.icon，key 归 fork 所有、与宿主不冲突。
  assert.match(client, /ctx\.slots\.register\(\{ name: "contextMenu\.icon", key \}, function ImaSessionFlagIcon/)
  assert.match(client, /registerIcon\("imConnect\.sessionNotify", IconInfoOutline\)/)
  assert.match(client, /registerIcon\("imConnect\.sessionResponding", IconClockOutline\)/)
  // api() 在拿到 groups 时会刷新成员表，图标与菜单状态一起更新。
  assert.match(client, /Array\.isArray\(data\.groups\)\) updateChannelMembership\(data\.groups\)/)
})

test('会话图标三态：无单独监听且无单独响应时不渲染图标（DSH 默认外观）', () => {
  // 宿主会话行没有默认图标：leading 位置只有状态点或插槽内容，返回 null 即 DSH 默认。
  assert.match(client, /function sessionIconVariant\(state\) \{/)
  assert.match(client, /if \(!variant\) return null;/)
  assert.match(client, /"data-state": variant, "aria-hidden": "true"/)
  assert.doesNotMatch(client, /"data-state": variant \|\| undefined/)
  assert.match(client, /notify: session\.notify === true/)
  assert.match(client, /prev\.notify !== state\.notify/)
})
