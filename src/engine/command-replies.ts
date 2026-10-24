import { replyText } from './command-locale.js'
import type { Choice } from './choices.js'
/** 命令回复的文字排版与扩展命令指引；不推断宿主执行结果。 */
export function oneLine(value: string, limit = 160): string {
  const text = value.replace(/\s+/g, ' ').trim()
  return text.length > limit ? text.slice(0, limit) + '…' : text
}

export function related(...items: string[]): string { return items.some(Boolean) ? '\n\n' + items.filter(Boolean).join('\n') : '' }

/**
 * 按钮上的短 id：去掉命令与 id 前缀（`/session session-…`），只留能认出这一条的
 * 那几个字符。完整 id 仍在正文与 value 里，桌面端照着敲也有效。
 */
export function shortChoiceId(id: string, max = 8): string {
  return [...id.trim().replace(/^session-/, '')].slice(0, Math.max(2, max)).join('')
}

/** 会话按钮文本：`短hash 名称`；序号由 choiceButtonText 统一加在最前面。 */
export function sessionChoiceButtonText(sessionId: string, title?: string): string {
  const id = shortChoiceId(sessionId)
  const name = oneLine(title ?? '').trim()
  return name ? `${id} ${name}` : id
}

/**
 * 工作区按钮文本：`名称 路径`。
 *
 * 名称说明是哪个项目，路径用省略中段保留根目录与最后一级目录；没有名称时只放路径。
 * 名称最多占四成，免得长项目名把路径挤没了。
 */
export function workspaceChoiceButtonText(title: string | undefined, path: string, max = 16): string {
  const name = oneLine(title ?? '').trim()
  if (!name) return ellipsisMiddle(path, max)
  const nameMax = Math.max(4, Math.floor(max * 0.4))
  const short = [...name].length <= nameMax ? name : [...name].slice(0, Math.max(3, nameMax - 1)).join('') + '…'
  return `${short} ${ellipsisMiddle(path, Math.max(8, max - [...short].length - 1))}`
}

/**
 * 模型按钮文本：`provider/model 名称`，装不下就**省略中间**——
 * 开头是 provider、结尾是具体型号，这两头才是挑模型时真正要认的。
 */
export function modelChoiceButtonText(groupId: string, modelId: string, modelName: string | undefined, max = 16): string {
  const id = `${groupId}/${modelId}`
  const name = oneLine(modelName ?? '').trim()
  // 放得下就带上中文名，放不下就把名字截短；剩下不足 6 个字时只留完整 id——
  // 与其把 id 和名字各截一半，不如让 id 完整、名字只留个开头。
  if (name && name !== modelId && name !== id) {
    const room = max - [...id].length - 1
    if (room >= 6) {
      const chars = [...name]
      const short = chars.length <= room ? name : chars.slice(0, Math.max(4, room - 1)).join('').trimEnd() + '…'
      return `${id} ${short}`
    }
  }
  return ellipsisMiddle(id, max)
}

/**
 * 按钮上的长 id（工作区路径、模型名）：装不下就省略中间，保留开头和结尾——
 * 路径的头部说明它在哪个盘、哪个根目录，尾部才是真正要挑出来的那一级目录。
 *
 * 尾部尽量保住完整最后一段（`/项目名` 比 `-name` 好认），只有它长过半格时才退回到
 * 三分之一；这样省略号后面还能读出是哪个项目。
 */
export function ellipsisMiddle(value: string, max = 16): string {
  const chars = [...value.trim()]
  if (chars.length <= max) return chars.join('')
  if (max <= 2) return '…' + chars.slice(chars.length - Math.max(1, max - 1)).join('')
  const lastSegment = /[\\/][^\\/]*$/.exec(chars.join(''))?.[0] ?? ''
  const wanted = [...lastSegment].length || Math.floor((max - 1) / 3)
  const tail = Math.max(1, Math.min(wanted <= Math.floor((max - 1) / 2) ? wanted : Math.floor((max - 1) / 3), chars.length - 1))
  const head = Math.max(1, max - 1 - tail)
  return chars.slice(0, head).join('') + '…' + chars.slice(chars.length - tail).join('')
}

/** 导航只提供查询和选择入口；不把停止、清空等操作作为通用快捷按钮。 */
export function commandNavigation(command: string, hasSession: boolean): Choice[] {
  const sessions = { label: replyText('选择会话'), value: '/menu sessions' }
  const workspaces = { label: replyText('选择工作区'), value: '/menu workspaces' }
  const models = { label: replyText('选择模型'), value: '/menu models' }
  const presets = { label: replyText('选择预设'), value: '/menu presets' }
  const reasoning = { label: replyText('调整推理'), value: '/reasoning' }
  const status = { label: replyText('查看状态'), value: '/status' }
  const routes: Record<string, Choice[]> = {
    sessions: [sessions, workspaces], sessionlist: [sessions, workspaces],
    session: [sessions, status], new: [sessions, models], clear: [sessions, models],
    workspace: [workspaces, sessions], workspaces: [workspaces, sessions], workspacelist: [workspaces, sessions],
    model: [models, reasoning, presets], models: [models, reasoning, presets],
    preset: [presets, models, reasoning], presets: [presets, models, reasoning], presetlist: [presets, models, reasoning],
    reasoning: [models, presets], reasonings: [models, presets], reasoninglist: [models, presets],
    status: [{ label: replyText('查看队列'), value: '/queue' }, sessions],
    queue: [status], stop: [status, { label: replyText('查看队列'), value: '/queue' }], steer: [status],
    history: [sessions, status], rename: [sessions, status], fork: [sessions, status], export: [sessions, status],
    compact: [status], permission: [status], plan: [status], goal: [status], feedback: [status], simplify: [status],
  }
  if (!routes[command]) return []
  return [...routes[command]!.filter(choice => hasSession || choice.value === '/menu presets' || choice.value === '/menu sessions' || choice.value === '/menu workspaces'),
    { label: replyText('返回菜单'), value: '/menu' }]
}

/**
 * 扩展命令没有稳定的短名字可压成按钮，按钮直接写成指令本身：
 * 手机上能点，桌面端不支持按钮时照着敲也一样用。
 */
export function extensionNavigation(command: string, goal?: { phase?: string; activation?: string }): Choice[] {
  // label 供文字退化时用；按钮上的文本一律是可以直接敲的指令。
  const cmd = (value: string, label: string): Choice => ({ label, value, buttonText: value })
  const status = cmd('/status', replyText('查看状态'))
  const routes: Record<string, Choice[]> = {
    compact: [cmd('/history', replyText('最近记录')), status],
    permission: [cmd('/permission', replyText('查看可选权限')), status],
    plan: [cmd('/plan off', replyText('退出计划模式')), status],
    feedback: [cmd('/history', replyText('最近记录'))],
    simplify: [status],
    goal: goal?.phase === 'active'
      ? [cmd(goal.activation === 'armed' ? '/goal pause' : '/goal resume', goal.activation === 'armed' ? replyText('暂停目标') : replyText('恢复目标')), cmd('/goal', replyText('查看进度'))]
      : goal?.phase === 'paused' || goal?.phase === 'blocked'
        ? [cmd('/goal resume', replyText('恢复目标')), cmd('/goal', replyText('查看进度'))]
        : [cmd('/goal', replyText('查看目标'))],
  }
  return routes[command] ?? []
}

export const extensionHelp = (): Record<string, string> => ({
  compact: replyText('压缩较早上下文'),
  goal: replyText('管理长期目标；暂停 /goal pause；恢复 /goal resume'),
  plan: replyText('进入计划模式；退出 /plan off'),
  permission: replyText('查看当前权限及可选项'),
  feedback: replyText('记录会话反馈，后面跟反馈内容'),
  simplify: replyText('提交代码简化审查'),
})

/** options.tips 关闭或后续已有按钮时不再在正文重复同一批命令。 */
export function extensionReply(command: string, result: { kind: string; text?: string }, goal?: { phase?: string; activation?: string }, options: { tips?: boolean } = {}): string {
  // 宿主自然语言不是稳定协议，保留正文及反馈共享披露，不按英文子串猜测成功。
  const body = result.text?.trim() ? result.text : result.kind === 'success' ? replyText('命令已返回，但未提供结果说明。请在网页核对当前状态。') : replyText('命令执行失败，未提供具体原因。请在网页检查后重试。')
  const tips: Record<string, string[]> = {
    compact: [replyText('最近记录：/history'), replyText('查看运行状态：/status')],
    permission: [replyText('查看可选权限：/permission'), replyText('切换方式：/permission 权限ID')],
    plan: [replyText('进入计划模式：/plan'), replyText('退出计划模式：/plan off'), replyText('查看任务状态：/status')],
    feedback: [replyText('补充反馈：/feedback 补充内容'), replyText('查看最近对话：/history')],
    simplify: [replyText('查看状态：/status'), replyText('补充要求：/steer 保留现有接口')],
    goal: goal?.phase === 'active'
      ? [goal.activation === 'armed' ? replyText('暂停目标：/goal pause') : replyText('恢复推进：/goal resume'), replyText('修改目标：/goal edit 新目标'), replyText('查看进度：/goal')]
      : goal?.phase === 'paused' || goal?.phase === 'blocked'
        ? [replyText('恢复目标：/goal resume'), replyText('修改目标：/goal edit 新目标'), replyText('清除目标：/goal clear')]
        : [replyText('查看目标：/goal'), replyText('设置目标：/goal 目标内容')],
  }
  if (!Object.hasOwn(tips, command)) return body
  if (options.tips === false) return result.kind === 'success' ? body : replyText('/{0} 未能完成\n{1}', command, body)
  return (result.kind === 'success' ? body : replyText('/{0} 未能完成\n{1}', command, body)) + related(...(tips[command] || []))
}
