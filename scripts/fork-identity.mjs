/**
 * fork 身份的单一来源（客户端构建期）。
 *
 * 客户端 `client.js` 是上游提交的构建产物，没有源码可改。这里在 `npm run build`
 * 时按固定表改写标识，让两个 im-connect 能在同一个宿主里并存：
 * 加载器 id、API 前缀、语言命名空间、设置页/侧栏/页签的插槽 id、localStorage 键、
 * 样式去重属性，任何一项重名都会导致「第二个面板覆盖第一个」或「点 A 跳到 B」。
 *
 * **上游升级时**：直接替换根目录的 `client.js` 再构建。若上游改了这里的任何锚点，
 * `renameClientBundle()` 会带着明确清单抛错，而不是悄悄产出一个仍叫上游名字的包。
 * 锚点都写成完整语句而不是裸词，避免误伤 `github.com/MichengAI/dsh-im-connect` 这类链接；
 * 仓库与 issues 链接是有意改写为 fork 的，设置页点「GitHub」应落到本仓库。
 */

/** 与服务端 `src/identity.ts` 必须逐字段一致（tests/identity.test.mjs 会校验）。 */
export const IDENTITY = {
  packageName: 'dsh-im-connect-fork',
  pluginName: 'dsh-im-connect-fork',
  stateDir: 'dsh-im-connect-fork',
  apiBase: '/api/michengai/dsh-im-connect-fork',
  apiPrefix: 'dsh-im-connect-fork',
  effectPrefix: 'im-connect-fork',
}

/**
 * 改写表。`required: true` 的条目一条都没命中就构建失败——那说明上游客户端变了。
 * 顺序有意义：先处理带 `@michengai` 的包名，再处理裸前缀。
 */
const RENAMES = [
  { from: '"@michengai/dsh-im-connect"', to: '"dsh-im-connect-fork"', required: true, what: '包名 / 加载器 id' },
  { from: '"/api/michengai/dsh-im-connect"', to: '"/api/michengai/dsh-im-connect-fork"', required: true, what: 'API 前缀' },
  { from: 'const IM_LOCALE_NS = "im-connect";', to: 'const IM_LOCALE_NS = "im-connect-fork";', required: true, what: '语言命名空间' },
  { from: '"dsh-im-connect:', to: '"dsh-im-connect-fork:', required: true, what: '自定义事件名' },
  { from: '"dsh-im-connect.', to: '"dsh-im-connect-fork.', required: true, what: 'localStorage 键' },
  { from: 'id: "im-assistant",', to: 'id: "im-assistant-fork",', required: true, what: '设置页插槽 id' },
  { from: 'id: "im-connect-channels",', to: 'id: "im-connect-channels-fork",', required: true, what: '侧栏频道插槽 id' },
  { from: 'id: "im-connect-session-channel",', to: 'id: "im-connect-session-channel-fork",', required: true, what: '会话行品牌标插槽 id' },
  { from: 'item.id === "im-connect"', to: 'item.id === "im-connect-fork"', required: true, what: '会话打开器查重' },
  { from: 'id: "im-connect",\n            order: 20,', to: 'id: "im-connect-fork",\n            order: 20,', required: true, what: '会话打开器 id' },
  // 频道页签有两种 id：宿主原生的 "channels" 与 fork 自己插入的 "channels-fork"。
  // 判定处必须同时认两种——只认一种会让 fork 的页签被当成「普通自定义页签」，
  // 点会话行时把侧栏从「任务」切到「频道」（v1.11.1 修复）。
  { from: 'matched.id !== "schedule" && matched.id !== "channels"', to: 'matched.id !== "schedule" && matched.id !== "channels" && matched.id !== "channels-fork"', required: true, what: '频道会话不自动切页签' },
  { from: 'const hasChannelTab = extraTabs.some((item) => item.id === "channels");', to: 'const hasChannelTab = extraTabs.some((item) => item.id === "channels" || item.id === "channels-fork");', required: true, what: '页签栏频道项查重' },
  { from: 'const itemLabel = item.id === "channels"', to: 'const itemLabel = item.id === "channels" || item.id === "channels-fork"', required: true, what: '频道页签图标' },
  { from: 'registry.getTabs().some((item) => item.id === "channels")', to: 'registry.getTabs().some((item) => item.id === "channels-fork")', required: true, what: '插入页签幂等查重' },
  { from: 'id: "channels",\n              label: t("rail.channels"),', to: 'id: "channels-fork",\n              label: t("rail.channels"),', required: true, what: '原生页签 id' },
  { from: 'https://github.com/MichengAI/dsh-im-connect/issues', to: 'https://github.com/WayneFerdon/dsh-im-connect/issues', required: false, what: '设置页 issues 链接' },
  { from: 'https://github.com/MichengAI/dsh-im-connect', to: 'https://github.com/WayneFerdon/dsh-im-connect', required: false, what: '设置页仓库链接' },
  { from: '[dsh-im-connect]', to: '[dsh-im-connect-fork]', required: false, what: '日志前缀' },
  // 两个插件在设置页并列时，标签必须能区分。上游 v1.0.30 起拆成 8 语言、label/title 不再相邻，
  // 只改中英两种；上游改了这些句子就退化成同名，只是不美观。
  { from: '"settings.label": "IM助理"', to: '"settings.label": "IM助理·Fork"', required: false, what: '中文设置页标签' },
  { from: '"settings.title": "IM助理"', to: '"settings.title": "IM助理·Fork"', required: false, what: '中文设置页标题' },
  { from: '"settings.label": "IM Assistant"', to: '"settings.label": "IM Assistant (Fork)"', required: false, what: '英文设置页标签' },
  { from: '"settings.title": "IM Assistant"', to: '"settings.title": "IM Assistant (Fork)"', required: false, what: '英文设置页标题' },
]


/**
 * 行为补丁：fork 需要的客户端改动（与身份改名分开维护）。
 *
 * 客户端是上游构建产物，没有源码可改；这里按锚点做代码替换。`required: true`
 * 的锚点没命中就构建失败——上游改版时必须显式更新，不能悄悄产出没有功能的包。
 */
const CLIENT_PATCHES = [
  {
    // contextMenus 由官方 dsh-client-ui-context-menu 提供（ctx.provide('contextMenus', ...)），
    // 与 client-ui-workspace 的注入方式一致；不加进注入表，apply 拿不到这个服务。
    what: '注入宿主 contextMenus 服务（会话右键菜单原生 action 注册）',
    required: true,
    from: 'const inject = ["slots", "sessions", "workspaces", "locale"];',
    to: 'const inject = ["slots", "sessions", "workspaces", "locale", "contextMenus"];',
  },
  {
    what: '侧栏会话图标：记录每个会话的单独监听/响应状态',
    required: true,
    from: "    let channelSessionIds = new Set();\n    let channelSessionChannels = new Map();\n    let channelMembershipRevision = 0;\n    const channelMembershipListeners = new Set();\n    function updateChannelMembership(groups) {\n      const next = new Set();\n      const channels = new Map();\n      for (const group of groups) {\n        for (const session of group.sessions || []) {\n          next.add(session.sessionId);\n          channels.set(String(session.sessionId), group.id);\n        }\n      }\n      let changed = next.size !== channelSessionIds.size || [...next].some(id => !channelSessionIds.has(id));\n      if (!changed) {\n        for (const [id, channel] of channels) {\n          if (channelSessionChannels.get(id) !== channel) { changed = true; break; }\n        }\n      }\n      if (changed) {\n        channelSessionIds = next;\n        channelSessionChannels = channels;\n        channelMembershipRevision += 1;\n        for (const listener of channelMembershipListeners) listener();\n      }\n      try { requestHostSessionRefresh(changed); } catch { /* 下次频道轮询继续重试 */ }\n    }\n    /** IM 会话 ID 包含账号实例；接口映射兼容沿用普通 ID 的已接入会话。 */\n    function channelIdOfSession(sessionId) {\n      const value = String(sessionId || \"\");\n      const mapped = channelSessionChannels.get(value);\n      if (mapped) return mapped;\n      // 统一 UUID 不含渠道信息，映射未到达前只能返回空；旧语义 ID 仍可从字符串反解。\n      if (!value.startsWith(\"im:\")) return undefined;\n      const rest = value.slice(3);\n      const split = rest.indexOf(\":\");\n      const instance = split > 0 ? rest.slice(0, split) : rest;\n      const platform = instance.split(\"_\", 1)[0];\n      return platform || undefined;\n    }\n",
    to: "    let channelSessionIds = new Set();\n    let channelSessionChannels = new Map();\n    let channelSessionStates = new Map();\n    let channelMembershipRevision = 0;\n    const channelMembershipListeners = new Set();\n    function updateChannelMembership(groups) {\n      const next = new Set();\n      const channels = new Map();\n      const states = new Map();\n      for (const group of groups) {\n        for (const session of group.sessions || []) {\n          const id = String(session.sessionId);\n          next.add(id);\n          channels.set(id, group.id);\n          states.set(id, { listening: session.listening === true, responding: session.responding === true, notify: session.notify === true });\n        }\n      }\n      let changed = next.size !== channelSessionIds.size || [...next].some(id => !channelSessionIds.has(id));\n      if (!changed) {\n        for (const [id, channel] of channels) {\n          if (channelSessionChannels.get(id) !== channel) { changed = true; break; }\n        }\n      }\n      if (!changed) {\n        for (const [id, state] of states) {\n          const prev = channelSessionStates.get(id);\n          if (!prev || prev.listening !== state.listening || prev.responding !== state.responding || prev.notify !== state.notify) { changed = true; break; }\n        }\n      }\n      if (changed) {\n        channelSessionIds = next;\n        channelSessionChannels = channels;\n        channelSessionStates = states;\n        channelMembershipRevision += 1;\n        for (const listener of channelMembershipListeners) listener();\n      }\n      try { requestHostSessionRefresh(changed); } catch { /* 下次频道轮询继续重试 */ }\n    }\n    /** IM 会话 ID 包含账号实例；接口映射兼容沿用普通 ID 的已接入会话。 */\n    function channelIdOfSession(sessionId) {\n      const value = String(sessionId || \"\");\n      const mapped = channelSessionChannels.get(value);\n      if (mapped) return mapped;\n      // 统一 UUID 不含渠道信息，映射未到达前只能返回空；旧语义 ID 仍可从字符串反解。\n      if (!value.startsWith(\"im:\")) return undefined;\n      const rest = value.slice(3);\n      const split = rest.indexOf(\":\");\n      const instance = split > 0 ? rest.slice(0, split) : rest;\n      const platform = instance.split(\"_\", 1)[0];\n      return platform || undefined;\n    }\n",
  },
  {
    what: '侧栏会话图标：读取会话状态与三态映射',
    required: true,
    from: "    // 新旧两代 IM 前缀都要认，否则存量会话升级后会掉出渠道页签。",
    to: "    /**\n     * 会话的「单独监听 / 单独响应」状态，供侧栏行图标使用。\n     * 旧服务端不带这两个字段时返回 undefined —— 行图标保持默认，不做任何标记。\n     */\n    function channelSessionState(sessionId) {\n      return channelSessionStates.get(String(sessionId || \"\"));\n    }\n    /**\n     * 侧栏行图标三态：both＝蓝色（单独监听且单独响应）、listen＝白边透明（只监听）、\n     * reply＝白色（只响应）、空串＝不渲染图标（两者都没有，或旧服务端没带状态；宿主会话行本来就没有默认图标，返回 null 即 DSH 默认行外观）。\n     */\n    function sessionIconVariant(state) {\n      if (!state) return \"\";\n      if (state.listening && state.responding) return \"both\";\n      if (state.listening) return \"listen\";\n      if (state.responding) return \"reply\";\n      return \"\";\n    }\n    // 新旧两代 IM 前缀都要认，否则存量会话升级后会掉出渠道页签。",
  },
  {
    what: '侧栏会话图标：三态渲染',
    required: true,
    from: "        const channelId = channelIdOfSession(sessionId);\n        if (!channelId) return null;\n        return h(\"span\", { className: \"ima-session-channel-icon\", \"aria-hidden\": \"true\" }, h(Logo, { id: channelId, small: true }));",
    to: "        const channelId = channelIdOfSession(sessionId);\n        if (!channelId) return null;\n        // 只有「单独监听 / 单独响应」的会话才显示品牌图标：两者都没有时返回 null，\n        // 回到 DSH 默认行外观（宿主会话行本来就没有默认图标：leading 位置只有状态点或插槽内容）。\n        const variant = sessionIconVariant(channelSessionState(sessionId));\n        if (!variant) return null;\n        return h(\"span\", { className: \"ima-session-channel-icon\", \"data-state\": variant, \"aria-hidden\": \"true\" }, h(Logo, { id: channelId, small: true }));",
  },
  {
    what: '侧栏会话图标：单色样式',
    required: true,
    from: ".ima-session-channel-icon{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;flex:none}",
    to: ".ima-session-channel-icon{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;flex:none}\n.ima-session-channel-icon[data-state] .ima-logo{background:transparent;box-shadow:none}\n.ima-session-channel-icon[data-state=\"listen\"] svg *{fill:none!important;stroke:#fff!important;stroke-width:1.15}\n.ima-session-channel-icon[data-state=\"reply\"] svg *{fill:#fff!important;stroke:none!important}\n.ima-session-channel-icon[data-state=\"both\"] svg *{fill:var(--ima-accent,#4b7cff)!important;stroke:none!important}",
  },
  {
    what: "会话右键菜单：走宿主 contextMenus 服务注册原生 action",
    required: true,
    from: "      // 只包一层官方任务树，绝不在通知回调里再 register，否则会把启动卡在 Loading plugins。",
    to: "      // 会话行右键菜单：走宿主 contextMenus 服务注册原生 action，与「置顶/重命名/归档」\n      // 同一条渲染管线（样式天然一致；v1.11.7 的 list 插槽自绘按钮已弃用——宿主菜单项样式\n      // 是 CSS-module 哈希类，自绘永远复刻不了）。绝不能注册 contextMenu.content：宿主 SessionMenu\n      // 占着 key \"session\"，keyed 同 key 同 priority 冷启动求值抛 already-has-an-entry，挂死 web boot。\n      ctx.effect(() => {\n        const contextMenus = ctx.contextMenus;\n        if (!contextMenus || typeof contextMenus.register !== \"function\") return;\n        const zh = /^zh/i.test(String((typeof navigator !== \"undefined\" && navigator.language) || \"\"));\n        // 会话级监听/响应变化 → resolve 重算（「当前开/关」文案与侧栏图标都靠它刷新）。\n        const flagObservable = {\n          subscribe(listener) {\n            channelMembershipListeners.add(listener);\n            return () => { channelMembershipListeners.delete(listener); };\n          },\n        };\n        const registerFlag = (id, iconKey, readOn, describe, buildPatch) => contextMenus.register({\n          id,\n          target: \"session\",\n          order: 400,\n          observe: () => [flagObservable, ctx.locale].filter(Boolean),\n          resolve: (target) => {\n            const state = target ? channelSessionState(target.sessionId) : undefined;\n            if (!state) return [];\n            const on = readOn(state);\n            return [{\n              id,\n              label: describe(on),\n              icon: { key: iconKey },\n              run: () => {\n                void api(\"/session-flags\", { method: \"POST\", body: JSON.stringify(Object.assign({ sessionId: target.sessionId }, buildPatch(on))) })\n                  .catch((error) => console.warn(\"[dsh-im-connect] 切换会话状态失败\", error));\n              },\n            }];\n          },\n        });\n        const disposers = [\n          registerFlag(\"imConnect.sessionNotify\", \"imConnect.sessionNotify\",\n            (state) => state.notify === true,\n            (on) => zh ? \"切换监听：当前\" + (on ? \"开\" : \"关\") : \"Toggle listening: currently \" + (on ? \"on\" : \"off\"),\n            (on) => ({ listening: !on })),\n          registerFlag(\"imConnect.sessionResponding\", \"imConnect.sessionResponding\",\n            (state) => state.responding === true,\n            (on) => zh ? \"切换响应：当前\" + (on ? \"开\" : \"关\") : \"Toggle responding: currently \" + (on ? \"on\" : \"off\"),\n            (on) => ({ responding: !on })),\n        ];\n        return () => { for (const dispose of disposers) { try { dispose(); } catch {} } };\n      }, \"im-connect: session flag menus\");\n      // 菜单项图标：keyed 插槽 contextMenu.icon，key 归 fork 所有、与宿主不冲突。\n      ctx.effect(() => {\n        const registerIcon = (key, icon) => ctx.slots.register({ name: \"contextMenu.icon\", key }, function ImaSessionFlagIcon() {\n          return h(icon, { size: 16 });\n        });\n        const disposers = [\n          registerIcon(\"imConnect.sessionNotify\", IconInfoOutline),\n          registerIcon(\"imConnect.sessionResponding\", IconClockOutline),\n        ];\n        return () => { for (const dispose of disposers) { try { dispose(); } catch {} } };\n      }, \"im-connect: session flag menu icons\");\n\n      // 只包一层官方任务树，绝不在通知回调里再 register，否则会把启动卡在 Loading plugins。"
  },
];

/** 改写结果里的自检：这些新标识必须出现，这些旧标识必须消失。 */
const MUST_APPEAR = [
  { token: 'id: "dsh-im-connect-fork"', what: '加载器 id' },
  { token: '"/api/michengai/dsh-im-connect-fork"', what: 'API 前缀' },
  { token: 'const IM_LOCALE_NS = "im-connect-fork";', what: '语言命名空间' },
]
const MUST_VANISH = [
  { token: '"@michengai/dsh-im-connect"', what: '上游包名' },
  { token: '"/api/michengai/dsh-im-connect"', what: '上游 API 前缀' },
  { token: 'id: "im-assistant",', what: '上游设置页插槽 id' },
]

/**
 * 把客户端包改写成 fork 身份。
 * @param {string} source 已内联好的 `lib/client.js` 内容
 * @param {{ onWarning?: (message: string) => void }} [options]
 * @returns {string}
 */
export function renameClientBundle(source, options = {}) {
  let text = source
  const missing = []
  const skipped = []
  for (const rule of RENAMES) {
    if (!text.includes(rule.from)) {
      if (rule.required) missing.push(`${rule.what}：${JSON.stringify(rule.from)}`)
      else skipped.push(rule.what)
      continue
    }
    text = text.split(rule.from).join(rule.to)
  }
  for (const rule of CLIENT_PATCHES) {
    if (!text.includes(rule.from)) {
      if (rule.required) missing.push(`${rule.what}：锚点未命中`)
      continue
    }
    text = text.split(rule.from).join(rule.to)
  }
  if (missing.length) {
    throw new Error(`client.js 身份改写失败，上游可能改了这些锚点：\n- ${missing.join('\n- ')}\n`
      + '请更新 scripts/fork-identity.mjs 的 RENAMES / CLIENT_PATCHES 后重试。')
  }
  for (const rule of MUST_APPEAR) {
    if (!text.includes(rule.token)) throw new Error(`client.js 改写后缺少${rule.what}：${rule.token}`)
  }
  for (const rule of MUST_VANISH) {
    if (text.includes(rule.token)) throw new Error(`client.js 改写后仍残留${rule.what}：${rule.token}`)
  }
  for (const what of skipped) options.onWarning?.(`client.js 未找到「${what}」，该项保持上游文案`)
  return text
}
