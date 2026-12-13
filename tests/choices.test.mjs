import test from 'node:test'
import assert from 'node:assert/strict'
import { ChoiceStore, choiceButtonText, CHOICE_BUTTON_TEXT_MAX } from '../lib/engine/choices.js'
import { ChoiceSendError, choiceSendError } from '../lib/engine/choice-delivery.js'
import { withReplyLocale } from '../lib/engine/command-locale.js'
const msg = { chatId: 'chat', userId: 'owner', kind: 'dm', text: '/menu' }

test('英文卡片在语言作用域外点击和清理仍使用英文收口', async () => {
  const updates = [], store = new ChoiceStore()
  let token
  const channel = { id: 'bot', sendChoices: async (_, __, buttons) => { token = buttons[0].token; return { close: async text => { updates.push(text) } } } }
  const show = () => withReplyLocale({ get: () => ({ get: () => ({ preference: 'en' }) }) }, () => store.show(channel, msg, 'Menu', [{ label: 'Help', value: '/help' }]))
  await show()
  store.resolve('bot', { ...msg, actionToken: token })
  await tick()
  assert.match(updates[0], /^Selected: Help/)
  await show()
  store.clear()
  await tick()
  assert.match(updates[1], /^This card is no longer active/)
  function tick() { return new Promise(resolve => setImmediate(resolve)) }
})

test('发送结果未知不补发卡片内容，已到达按钮仍可使用；诊断不泄露平台错误', async () => {
  const logs = [], store = new ChoiceStore(line => logs.push(line))
  let token
  const body = await store.show({ id: 'bot', sendChoices: async (_, __, buttons) => { token = buttons[0].token; throw choiceSendError(new Error('token=secret')) } }, msg, 'private content', [{ label: 'Help', value: '/help' }])
  assert.match(body, /无法确认/)
  assert.doesNotMatch(body, /private content/)
  assert.equal(store.resolve('bot', { ...msg, actionToken: token }), '/help')
  assert.match(logs[0], /delivery-unknown/)
  assert.doesNotMatch(logs.join(''), /secret|private content/)
})

test('明确拒绝可完整降级，容量与权限原因分别记录', async () => {
  const logs = [], store = new ChoiceStore(line => logs.push(line))
  const channel = { id: 'bot', sendChoices: async () => { throw new ChoiceSendError('permission-denied') } }
  assert.match(await store.show(channel, msg, 'Menu', [{ label: 'Help', value: '/help' }]), /1\. Help/)
  assert.match(logs[0], /permission-denied/)
  channel.choiceLimits = { maxButtons: 0, maxTextLength: 500 }
  await store.show(channel, msg, 'Menu', [{ label: 'Help', value: '/help' }])
  assert.match(logs.at(-1), /button-limit/)
  channel.choiceLimits = { maxButtons: 6, maxTextLength: 1 }
  await store.show(channel, msg, 'Menu', [{ label: 'Help', value: '/help' }])
  assert.match(logs.at(-1), /text-limit/)
  assert.equal(choiceSendError({ response: { status: 403 } }).reason, 'permission-denied')
  assert.equal(choiceSendError({ status: 429 }).reason, 'rejected')
  assert.equal(choiceSendError({ status: 503 }).reason, 'delivery-unknown')
})

test('有效选择收口原卡片；外人点击不修改卡片，重复点击不再更新', async () => {
  const updates = [], store = new ChoiceStore()
  let token
  await store.show({ id: 'bot', sendChoices: async (_, __, buttons) => { token = buttons[0].token; return { close: async text => { updates.push(text) } } } }, msg, 'Menu', [{ label: 'New', value: '/new' }])
  assert.equal(store.resolve('bot', { ...msg, userId: 'other', actionToken: token }), '')
  await Promise.resolve()
  assert.equal(updates.length, 0)
  assert.equal(store.resolve('bot', { ...msg, actionToken: token }), '/new')
  assert.equal(store.resolve('bot', { ...msg, actionToken: token }), '')
  await Promise.resolve()
  assert.equal(updates.length, 1)
  assert.match(updates[0], /New/)
})

test('卡片更新失败不重发、不阻断动作并保留诊断', async () => {
  const logs = [], store = new ChoiceStore(line => logs.push(line))
  let token, sends = 0
  await store.show({ id: 'bot', sendChoices: async (_, __, buttons) => { sends++; token = buttons[0].token; return { close: async () => { throw new Error('secret') } } } }, msg, 'Menu', [{ label: 'Help', value: '/help' }])
  assert.equal(store.resolve('bot', { ...msg, actionToken: token }), '/help')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(sends, 1)
  assert.equal(logs.length, 1)
  assert.doesNotMatch(logs[0], /secret/)
})

test('按钮文本＝序号 + 按钮信息', () => {
  assert.equal(choiceButtonText({ label: '选择会话', value: '/menu sessions' }, 0), '1 选择会话')
  assert.equal(choiceButtonText({ label: '提交所选', value: '1,2' }, 2), '3 提交所选')
  // max 是含序号在内的整颗按钮预算：这里连 4 个字的空间都留不出来，只能换指令。
  assert.equal(choiceButtonText({ label: '选择会话啊啊啊', value: '/menu sessions' }, 0, 6), '1 /me…')
  assert.equal(choiceButtonText({ label: '问卷调查第二题选项甲', value: '10' }, 0, 6), '1 问卷调…')
})

test('按钮信息压不下时改用指令，而不是截成半句话', () => {
  const long = { label: '把当前工作区里所有测试文件重写一遍', value: '/simplify' }
  assert.equal(choiceButtonText(long, 1), '2 /simplify')
  // 原生选项没有指令可比，仍用自己的固定文本，只是截到预算内。
  assert.equal(choiceButtonText({ label: '把当前工作区里所有测试文件重写一遍', value: '1' }, 1), '2 把当前工作区里所有测试文件重写…')
  const squeezed = choiceButtonText({ label: 'x'.repeat(200), value: '1' }, 0, 9)
  assert.equal([...squeezed].length, 9, '整颗按钮不超过预算')
})

test('显式指定按钮文本时不改写，index<0 时不出序号', () => {
  assert.equal(choiceButtonText({ label: '查看状态', value: '/status', buttonText: '/status' }, 0), '1 /status')
  assert.equal(choiceButtonText({ label: '查看状态', value: '/status' }, -1), '查看状态')
})

test('回复导航不抢占数字聊天，但按钮仍执行绑定动作', async () => {
  const store = new ChoiceStore()
  let token
  const channel = { id: 'bot', sendChoices: async (_, __, buttons) => { token = buttons[0].token } }
  await store.show(channel, msg, 'Result', [{ label: 'Models', value: '/menu models' }], 's', undefined, 'Click or send command', false)
  assert.equal(store.resolve('bot', { ...msg, actionToken: token }, 's'), '/menu models')
  await store.show(channel, msg, 'Result', [{ label: 'Models', value: '/menu models' }], 's', undefined, 'Click or send command', false)
  assert.equal(store.resolve('bot', { ...msg, text: '1' }, 's'), undefined)
})

test('卡片不重复长命令参数，文字降级仍提供可复制命令', async () => {
  const store = new ChoiceStore()
  let nativeCalls = 0
  const choice = { label: 'Session', value: '/session ' + 's'.repeat(600) }
  const channel = { id: 'bot', choiceLimits: { maxButtons: 6, maxTextLength: 500 }, sendChoices: async (_, body) => { nativeCalls++; assert.ok(body.length <= 500) } }
  assert.equal(await store.show(channel, msg, 'Menu', [choice]), '')
  assert.equal(nativeCalls, 1)
  channel.sendChoices = async () => { throw new Error('failed') }
  assert.ok((await store.show(channel, msg, 'Menu', [choice])).includes(choice.value))
})

test('超长卡片完整降级，不截断正文、不调用平台', async () => {
  const store = new ChoiceStore(), body = 'x'.repeat(501)
  const channel = { id: 'bot', choiceLimits: { maxButtons: 6, maxTextLength: 500 }, sendChoices: async () => { assert.fail('must use text') } }
  assert.ok((await store.show(channel, msg, body, [{ label: 'Help', value: '/help' }])).startsWith(body))
})
test('菜单绑定账号、聊天、操作者和会话，选择一次后失效', async () => {
  const store = new ChoiceStore(), choices = [{ label: 'New', value: '/new' }]
  let token
  const channel = { id: 'bot', sendChoices: async (_, text, buttons) => { token = buttons[0].token } }
  assert.equal(await store.show(channel, msg, 'Menu', choices, 'session'), '')
  for (const extra of [{ userId: 'other' }, { chatId: 'other' }, { kind: 'group' }]) assert.equal(store.resolve('bot', { ...msg, ...extra, actionToken: token }, 'session'), '')
  assert.equal(store.resolve('other', { ...msg, actionToken: token }, 'session'), '')
  assert.equal(store.resolve('bot', { ...msg, actionToken: token }, 'changed'), '')
  assert.equal(store.resolve('bot', { ...msg, actionToken: token }, 'session'), '/new')
  assert.equal(store.resolve('bot', { ...msg, actionToken: token }, 'session'), '')
})
test('文字降级、普通消息退出、替换菜单与渠道清理', async () => {
  const store = new ChoiceStore(), channel = { id: 'bot', sendChoices: async () => { throw new Error('denied') } }
  assert.match(await store.show(channel, msg, 'Menu', [{ label: 'Help', value: '/help' }]), /1\. Help/)
  assert.equal(store.resolve('bot', { ...msg, text: 'hello' }), undefined)
  assert.equal(store.resolve('bot', { ...msg, text: '1' }), undefined)
  await store.show(channel, msg, 'Menu', [{ label: 'Help', value: '/help' }])
  assert.equal(store.resolve('bot', { ...msg, text: '1' }), '/help')
  await store.show(channel, msg, 'Menu', [{ label: 'Help', value: '/help' }])
  store.clear('bot'); assert.equal(store.resolve('bot', { ...msg, text: '1' }), undefined)
})
test('回调时重新判断交互有效性，问题优先于菜单数字', async () => {
  const store = new ChoiceStore()
  let valid = true, token
  await store.show({ id: 'bot', sendChoices: async (_, __, buttons) => { token = buttons[0].token } }, msg, 'Menu', [{ label: 'Help', value: '/help' }], 's', () => valid)
  assert.equal(store.resolve('bot', { ...msg, text: '1' }, 's', false), undefined)
  valid = false
  assert.equal(store.resolve('bot', { ...msg, actionToken: token }, 's'), '')
})


test('文字降级显示易读指令，执行仍使用绑定动作', async () => {
  const store = new ChoiceStore()
  const msg = { chatId: 'chat', userId: 'u', text: '/reasoning' }
  const text = await store.show({ id: 'bot' }, msg, 'Reasoning', [{ label: 'High', value: '/reasoning --choice opaque', displayValue: '/reasoning 1' }], 's')
  assert.match(text, /\/reasoning 1/)
  assert.doesNotMatch(text, /opaque/)
  assert.equal(store.resolve('bot', { ...msg, text: '1' }, 's'), '/reasoning --choice opaque')
})


test('导航卡片不重复按钮文字，文字降级不要求点击不存在的按钮', async () => {
  const store = new ChoiceStore()
  let card
  const choices = [{ label: '选择会话', value: '/menu sessions' }]
  await store.show({ id: 'native', sendChoices: async (_, text) => { card = text } }, msg, '接下来可以：', choices, undefined, undefined, undefined, false)
  assert.doesNotMatch(card, /选择会话|\/menu sessions/)
  const text = await store.show({ id: 'text' }, msg, '接下来可以：', choices, undefined, undefined, undefined, false)
  assert.match(text, /选择会话 — \/menu sessions/)
  assert.doesNotMatch(text, /点击/)
})

for (const native of [true, false]) test(`卡片用带序号的按钮承载选项，文字回退才列编号：native=${native}`, async () => {
  const store = new ChoiceStore()
  let card, labels
  const channel = { id: 'bot', ...(native ? { sendChoices: async (_, text, buttons) => { card = text; labels = buttons.map(button => button.label) } } : {}) }
  const choices = [
    { label: '甲', value: 'first', textIncluded: true },
    { label: '乙', value: 'second', textIncluded: true },
    { label: '提交所选', value: 'submit' },
  ]
  const fallback = await store.show(channel, msg, '请选择\n1. 甲\n2. 乙', choices, 's')
  if (native) {
    // 按钮自带「序号 + 信息」，正文不再重复一份编号列表。
    assert.deepEqual(labels, ['1 甲', '2 乙', '3 提交所选'])
    // 没有再拼一份选项列表：卡片就是原正文加一行收口提示。
    assert.equal(card, '请选择\n1. 甲\n2. 乙\n\n点击选项或回复序号；15 分钟内有效，普通文字退出菜单。')
  } else {
    // 调用方已写入正文的甲、乙不加第二次；新增的提交项沿用原编号。
    assert.equal(fallback.split('1. 甲').length - 1, 1)
    assert.equal(fallback.split('2. 乙').length - 1, 1)
    assert.equal(fallback.split('3. 提交所选').length - 1, 1)
  }
  assert.equal(store.resolve('bot', { ...msg, text: '3' }, 's'), 'submit')
})

test('只能用命令回复的导航卡片不编号，避免抢占数字聊天', async () => {
  const store = new ChoiceStore()
  let labels
  const channel = { id: 'bot', sendChoices: async (_, __, buttons) => { labels = buttons.map(button => button.label) } }
  await store.show(channel, msg, '已执行', [{ label: '选择模型', value: '/menu models' }], 's', undefined, '发送对应命令即可操作', false)
  assert.deepEqual(labels, ['选择模型'])
})

test('卡片指定列数时把列数传给渠道，容量也按该列数算', async () => {
  const store = new ChoiceStore()
  const seen = []
  const channel = {
    id: 'bot',
    choiceLimits: { maxButtons: 25, maxTextLength: 1500, maxButtonsFor: (labels, columns) => (columns ?? 5) * 5 },
    sendChoices: async (_, __, buttons, options) => { seen.push({ labels: buttons.map(button => button.label), columns: options?.columns }) },
  }
  await store.show(channel, msg, '选择会话', [
    { label: '重构登录流程', value: '/session session-9f8e7d6c5b4a3210', buttonText: '9f8e7d6c', columns: 1 },
    { label: '整理本周待办', value: '/session session-1122334455667788', buttonText: '11223344', columns: 1 },
  ])
  assert.equal(seen[0].columns, 1, '长 id 列表要求单列')
  assert.deepEqual(seen[0].labels, ['1 9f8e7d6c', '2 11223344'])
  await store.show(channel, msg, '助手操作菜单', Array.from({ length: 9 }, (_, index) => ({ label: `操作 ${index + 1}`, value: `/op ${index + 1}`, columns: 3 })))
  assert.equal(seen[1].columns, 3)
})

test('同一张卡片取最保守的列数，缺省交给渠道自适应', async () => {
  const store = new ChoiceStore()
  const seen = []
  const channel = { id: 'bot', sendChoices: async (_, __, ___, options) => { seen.push(options?.columns) } }
  await store.show(channel, msg, '混合', [{ label: '长列表项', value: '/a', columns: 1 }, { label: '返回菜单', value: '/menu' }])
  assert.equal(seen[0], 1)
  await store.show(channel, msg, '导航', [{ label: '返回菜单', value: '/menu' }])
  assert.equal(seen[1], undefined, '没有声明列数时不约束渠道')
})

test('单列卡片取渠道的加宽预算，长 id 少截一点；多列仍用窄预算', async () => {
  const store = new ChoiceStore()
  const seen = []
  const channel = {
    id: 'bot',
    choiceLimits: { maxButtons: 25, maxTextLength: 1500, maxButtonText: 20, maxButtonTextFor: (columns) => (columns === 1 ? 32 : 20) },
    sendChoices: async (_message, _text, buttons, options) => { seen.push({ buttons, options }) },
  }
  const path = 'C:/Users/someone/project-name'
  await store.show(channel, msg, '选择工作区', [{ label: path, value: `/workspace ${path}`, buttonText: path, columns: 1 }])
  assert.equal(seen[0].buttons[0].label, `1 ${path}`, '单列按钮占满整行，同样的路径多列会被截短，单列放得下')
  await store.show(channel, msg, '助手操作菜单', [{ label: '新会话', value: '/new', buttonText: path, columns: 3 }])
  assert.ok([...seen[1].buttons[0].label].length <= 20, '多列按钮仍按窄预算截断')
  await store.show(channel, msg, '导航', [{ label: 'x', value: '/x', buttonText: path }])
  assert.ok([...seen[2].buttons[0].label].length <= 20, '没声明列数时用默认预算')
})

test('卡片登记的会话可被查出来：通知路径的审批没有绑定也能结算', async () => {
  const store = new ChoiceStore()
  let token = ''
  const channel = { id: 'bot', sendChoices: async (_m, _t, buttons) => { token = buttons[0].token } }
  await store.show(channel, msg, '等待审批', [{ label: '批准一次', value: 'allow' }], 'session-remote')
  assert.equal(store.sessionOf(token), 'session-remote')
  assert.equal(store.sessionOf(token.split(':')[0]), 'session-remote')
  assert.equal(store.sessionOf(''), undefined)
  assert.equal(store.sessionOf(), undefined)
  assert.equal(store.sessionOf('stale-token:0'), undefined)
})

test('卡片未绑定指定操作者时（如群聊广播），同群成员点击均可生效', async () => {
  const store = new ChoiceStore()
  let token
  const channel = { id: 'bot', sendChoices: async (_, __, buttons) => { token = buttons[0].token } }
  const publicMsg = { chatId: 'chat-group', kind: 'group', text: '' }
  await store.show(channel, publicMsg, 'Approval', [{ label: 'Approve', value: 'allow' }])
  // 异群点击不匹配
  assert.equal(store.resolve('bot', { chatId: 'other-group', kind: 'group', userId: 'alice', actionToken: token, text: '' }), '')
  // 同群成员点击生效
  assert.equal(store.resolve('bot', { chatId: 'chat-group', kind: 'group', userId: 'alice', actionToken: token, text: '' }), 'allow')
})

