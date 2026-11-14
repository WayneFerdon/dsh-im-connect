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
  if (missing.length) {
    throw new Error(`client.js 身份改写失败，上游可能改了这些锚点：\n- ${missing.join('\n- ')}\n`
      + '请更新 scripts/fork-identity.mjs 的 RENAMES 后重试。')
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
