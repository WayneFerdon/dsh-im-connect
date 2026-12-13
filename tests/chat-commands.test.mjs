import assert from 'node:assert/strict'
import test from 'node:test'
import { ChatCommands } from '../lib/engine/chat-commands.js'

function fixture(options = {}) {
  const calls = [], agent = { session: { id: 's1' } }
  let current = { sessionId: 's1' }
  const rows = [{ sessionId: 's1', cwd: 'D:\\one', running: false }, { sessionId: 's2', cwd: 'D:\\two', running: false }]
  const services = {
    sessionController: {
      async resolveAgent(id) { calls.push(['resolve', id]); return { agent } },
      async list() { return { items: rows } },
      async *follow(request) {
        assert.equal(request.address.kind, 'session')
        try { yield { records: [{ type: 'event', event: { type: 'user/message', data: { source: { kind: 'plugin' }, content: [{ type: 'text', text: 'secret system note' }] } } }, { type: 'event', event: { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] } } }, { type: 'event', event: { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'private reasoning' }, { type: 'text', text: '回答' }] } } } }], projections: { values: { modelSelection: { next: { provider: 'p', model: 'm', reasoningEffort: 'high' } } } } } }
        finally { calls.push(['closed']) }
      },
      async cancel(req) { calls.push(['cancel', req]); return { accepted: true } },
      async prompt(req) { calls.push(['prompt', req]); return { accepted: true } },
      async updateQueue(req) { calls.push(['queue', req]); return { accepted: true } },
      async *control() { yield { type: 'baseline', value: { queues: { s1: [{ id: 'q1', placement: 'queued', message: { content: [{ type: 'text', text: 'next' }] } }] } } } },
      async modelCatalog() { return { default: { provider: 'p', model: 'm' }, groups: [{ id: 'p', models: [{ id: 'm', name: '模型', reasoning: { efforts: [{ id: 'high', name: '高' }] } }] }] } },
      async selectModel(req) { calls.push(['model', req]); return { selected: req } },
      async rename(req) { return { title: req.title, seq: 1 } },
      async create(req) { calls.push(['create', req]); return { sessionId: 'new' } },
    },
    workspaceController: { async *follow() { yield { type: 'baseline', value: { items: [{ workspaceId: 'w1', path: 'D:\\one', sessionIds: ['s1'] }, { workspaceId: 'w2', path: 'D:\\two', sessionIds: ['s2'] }], archivedSessionIds: [] } } } },
    commands: {
      list(received) { assert.equal(received, agent); return [{ name: 'custom', description: '会话插件命令' }] },
      async execute(received, line, images, signal) { assert.equal(received, agent); calls.push(['command', line, images, signal]); return { result: { kind: 'success', text: '宿主结果' } } },
    },
  }
  const router = {
    lookup: () => current,
    isAdopted: () => true,
    async rotate(...args) { calls.push(['rotate', ...args]); return { sessionId: 'im:new' } },
    async bind(...args) { calls.push(['bind', ...args]); current = { sessionId: args[3] } },
    rename(...args) { calls.push(['rename', ...args]) },
    disconnected: false,
    isDisconnected() { return this.disconnected },
    disconnectChat() { const removed = this.chatRecords ? this.chatRecords().length : 1; this.disconnected = true; return removed },
    resumeChat() { this.disconnected = false; return this.chatRecords ? this.chatRecords().length : 1 },
  }
  const host = options.locale
    ? { get: (name) => name === 'settings' ? { describe: () => [{ ns: 'locale', value: { preference: options.locale } }] } : services[name] }
    : { get: (name) => services[name] }
  const runner = new ChatCommands(host, router, () => false, undefined, options.showChoices)
  const run = (text, extra = {}) => runner.execute({ id: 'bot', label: '机器人', status: () => '在线', ...options.channel }, { chatId: 'chat', userId: 'u', kind: 'dm', text, ...extra }, new AbortController().signal)
  return { calls, run, rows, services, runner, router }
}

function deliveryFixture(options = {}) {
  const f = fixture(options)
  const records = [{ sessionId: 's1', title: '当前任务' }, { sessionId: 's2', title: '旧任务' }, { sessionId: 's3', title: '另一任务' }]
  f.router.chatRecords = () => [...records]
  f.router.unbindSession = (_channel, _kind, _chat, id) => {
    const index = records.findIndex(item => item.sessionId === id)
    if (index < 0) return false
    records.splice(index, 1)
    return true
  }
  f.router.setMuted = (id, muted) => {
    const record = records.find(item => item.sessionId === id)
    if (!record) return false
    record.muted = muted
    return true
  }
  return { ...f, records }
}

test('解绑列表序号映射会话 ID，确认回显标题与 ID', async () => {
  const f = deliveryFixture()
  assert.match(await f.run('/unbind'), /2\. 旧任务/)
  assert.match(await f.run('/unbind 2'), /旧任务 \(s2\)/)
  assert.deepEqual(f.records.map(item => item.sessionId), ['s1', 's3'])
})

test('解绑与静音的越界、过期及跨用户序号均提示 /unbind 且不修改登记', async () => {
  for (const command of ['unbind', 'mute', 'unmute']) {
    const f = deliveryFixture()
    await f.run('/unbind')
    for (const input of ['0', '99']) {
      await assert.rejects(f.run(`/${command} ${input}`), error => {
        assert.match(error.message, /本次操作未执行.*\/unbind/)
        assert.doesNotMatch(error.message, /\/sessions|尚未切换/)
        return true
      })
    }
    await assert.rejects(f.run(`/${command} 2`, { userId: 'other' }), /\/unbind 获取新列表/)
    for (const choice of f.runner.choices.values()) choice.time -= 16 * 60_000
    await assert.rejects(f.run(`/${command} 2`), /已过期.*\/unbind/)
    assert.equal(f.records.length, 3)
    assert.ok(f.records.every(item => !item.muted))
  }
})

test('解绑当前会话被拒绝，all 只解除旧会话', async () => {
  const f = deliveryFixture()
  await f.run('/unbind')
  await assert.rejects(f.run('/unbind 1'), /不能解除当前会话/)
  await assert.rejects(f.run('/unbind s1'), /不能解除当前会话/)
  assert.match(await f.run('/unbind all'), /已解除 2 个/)
  assert.deepEqual(f.records.map(item => item.sessionId), ['s1'])
})

test('静音及恢复支持列表序号和 ID，列表展示状态', async () => {
  const f = deliveryFixture()
  await f.run('/unbind')
  assert.match(await f.run('/mute 2'), /旧任务 \(s2\)/)
  assert.equal(f.records[1].muted, true)
  assert.match(await f.run('/unbind'), /旧任务〔已静音〕/)
  assert.match(await f.run('/unmute s2'), /已恢复推送/)
  assert.equal(f.records[1].muted, false)
})

test('未登记目标和空列表报错不影响当前会话', async () => {
  const f = deliveryFixture()
  for (const command of ['unbind', 'mute', 'unmute']) {
    await assert.rejects(f.run(`/${command} unknown`), /本聊天没有登记该会话/)
  }
  assert.equal(f.records.length, 3)
  f.records.length = 0
  for (const command of ['unbind', 'mute', 'unmute']) {
    await assert.rejects(f.run(`/${command} 1`), /本聊天没有登记任何会话/)
  }
})

test('英文静音序号错误指向 unbind 列表', async () => {
  const f = deliveryFixture({ locale: 'en-US' })
  await f.run('/unbind')
  await assert.rejects(f.run('/mute 99'), /no action was taken.*\/unbind/)
})

test('短菜单按渠道真实容量一页放完，不再被 6 个的限制切页', async () => {
  const shown = []
  // QQ 这类的容量按最宽按钮文本算：这些标签很短，可以一次放 20+ 个。
  const f = fixture({ channel: { choiceLimits: { maxButtons: 25, maxTextLength: 1500, maxButtonText: 20, maxButtonsFor: () => 25 } }, showChoices: async (_, __, text, choices) => { shown.push({ text, choices }); return '' } })
  await f.run('/menu')
  assert.equal(shown.length, 1)
  assert.match(shown[0].text, /1\/1/)
  assert.deepEqual(shown[0].choices.map(choice => choice.value), ['/new', '/menu sessions', '/menu workspaces', '/menu models', '/stop', '/export', '/status', '/menu presets', '/help'])
})

test('扩展命令的按钮直接写指令，正文不再重复同一批提示', async () => {
  const shown = []
  const f = fixture({ channel: { sendChoices() {} }, showChoices: async (_, __, ___, choices) => { shown.push(choices); return '' } })
  const plan = await f.run('/plan')
  assert.ok(!/plan off/.test(plan), '已有指令按钮时正文不再重复列出')
  assert.deepEqual(shown[0].map(choice => choice.buttonText), ['/plan off', '/status', '/menu'])
  await f.run('/goal')
  assert.deepEqual(shown.at(-1).map(choice => choice.buttonText).slice(0, 2), ['/goal', '/menu'])
})

test('企业微信主菜单按容量分页，每页可继续或返回且不漏操作', async () => {
  const shown = []
  const f = fixture({ channel: { choiceLimits: { maxButtons: 6, maxTextLength: 500 } }, showChoices: async (_, __, text, choices) => { shown.push({ text, choices }); return '' } })
  await f.run('/menu')
  assert.match(shown[0].text, /1\/2/)
  assert.equal(shown[0].choices.at(-1).value, '/menu 2')
  await f.run('/menu 2')
  assert.ok(shown.every(page => page.choices.length <= 6))
  assert.equal(shown[1].choices.at(-1).value, '/menu')
  assert.ok(shown.flatMap(page => page.choices).some(choice => choice.value === '/export'))
  await f.run('/menu sessions')
  assert.match(shown[2].text, /选择会话/)
  assert.equal(shown[2].choices.at(-1).value, '/menu')
})

test('原生列表直接选择，序号映射当前页；文字渠道保持原列表', async () => {
  const shown = []
  const f = fixture({ channel: { sendChoices() {}, choiceLimits: { maxButtons: 6, maxTextLength: 500 } }, showChoices: async (...args) => { shown.push(args); return '' } })
  await f.run('/sessions')
  assert.equal(shown[0][3][0].value, '/session s2')
  await f.run('/session 1')
  assert.equal(f.calls.find(call => call[0] === 'bind')[4], 's2')
  await f.run('/workspaces')
  assert.equal(shown.at(-1)[3][0].value, '/workspace D:\\one')
  await f.run('/models')
  assert.equal(shown.at(-1)[3][0].value, '/model p/m')
  assert.match(await fixture().run('/sessions'), /会话列表/)
})

test('直接列表降级保留选择动作，不被通用导航替换', async () => {
  const calls = []
  const f = fixture({ channel: { sendChoices() {} }, showChoices: async (_, __, ___, choices) => { calls.push(choices); return 'fallback menu' } })
  assert.equal(await f.run('/sessions'), 'fallback menu')
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0].value, '/session s2')
})

test('模型回复提供可点击导航，正文保留且不启用数字快捷操作', async () => {
  let shown
  const f = fixture({ channel: { sendChoices() {} }, showChoices: async (...args) => { shown = args; return '' } })
  assert.equal(await f.run('/model'), '')
  assert.match(shown[2], /当前模型/)
  assert.deepEqual(shown[3].map(choice => choice.value), ['/menu models', '/reasoning', '/menu presets', '/menu'])
  assert.equal(shown[4], 's1')
  assert.equal(shown[5], false)
})

test('文字渠道与卡片失败保留命令结果和返回入口', async () => {
  const f = fixture()
  assert.match(await f.run('/model'), /返回菜单 — \/menu/)
  const native = fixture({ channel: { sendChoices() {} }, showChoices: async () => { throw new Error('unavailable') } })
  const result = await native.run('/model p/m')
  assert.match(result, /已切换模型/)
  assert.match(result, /选择模型 — \/menu models/)
  assert.equal(native.calls.filter(call => call[0] === 'model').length, 1)
})

test('切换会话后的导航绑定新会话，避免按钮刚生成就失效', async () => {
  let shown
  const f = fixture({ channel: { sendChoices() {} }, showChoices: async (...args) => { shown = args; return '' } })
  await f.run('/session s2')
  assert.equal(shown[4], 's2')
  assert.equal(shown[5], false)
})

for (const state of ['running', 'idle', 'unknown', 'paused', 'active']) test(`状态按钮按实际状态生成：${state}`, async () => {
  let shown
  const f = fixture({ channel: { sendChoices() {} }, showChoices: async (...args) => { shown = args; return '' } })
  f.rows[0].running = state === 'running'
  if (state === 'unknown') f.services.sessionController.list = async () => { throw new Error('unavailable') }
  f.services.sessionController.control = async function* () { yield { value: { queues: {} } } }
  f.services.commands.list = () => [{ name: 'goal' }]
  f.services.sessionController.follow = async function* () { yield { projections: { values: { goal: ['paused', 'active'].includes(state) ? { goal: { phase: state } } : null } }, records: [] } }
  await f.run('/status')
  const actions = shown[3].map(choice => choice.value)
  assert.equal(actions.includes('/stop'), state === 'running')
  assert.equal(actions.includes('/goal resume'), state === 'paused')
  assert.equal(actions.includes('/goal pause'), state === 'active')
  assert.equal(actions.includes('/queue'), false)
  assert.equal(actions.at(-1), '/menu')
})

test('英文命令导航完整翻译并保留可发送命令', async () => {
  const f = fixture()
  f.services.settings = { get: () => ({ preference: 'en' }) }
  const result = await f.run('/model')
  assert.match(result, /Next steps:/)
  assert.match(result, /Adjust reasoning — \/reasoning/)
  assert.match(result, /Back to menu — \/menu/)
})

test('Chat 注册命令动态发现、原样执行并返回宿主结果', async () => {
  const f = fixture()
  assert.match(await f.run('/help'), /custom/)
  assert.equal(await f.run('/custom  a\n b'), '宿主结果')
  assert.equal(f.calls.find((c) => c[0] === 'command')[1], '/custom  a\n b')
  f.services.commands.list = () => [{ name: 'installed-later', description: '新安装命令' }]
  assert.match(await f.run('/help'), /installed-later/)
})

test('图片交给同一命令注册表审批，不绕开图片准入', async () => {
  const f = fixture()
  await f.run('/custom', { media: [{ kind: 'image', data: new Uint8Array([1, 2]), mediaType: 'image/png', name: 'a.png' }] })
  assert.deepEqual(f.calls.find((c) => c[0] === 'command')[2], [{ data: 'AQI=', mediaType: 'image/png', name: 'a.png' }])
  await assert.rejects(f.run('/stop', { media: [{ kind: 'image' }] }), /不接受附件/)
})

test('停止、steer、队列使用 Chat 公共入口', async () => {
  const f = fixture()
  await f.run('/stop'); await f.run('/steer 补充要求')
  assert.deepEqual(f.calls.find((c) => c[0] === 'cancel')[1], { sessionId: 's1' })
  assert.equal(f.calls.find((c) => c[0] === 'prompt')[1].mode, 'steer')
  assert.match(await f.run('/queue'), /q1/)
  await f.run('/queue edit q1 新要求')
  assert.deepEqual(f.calls.find((c) => c[0] === 'queue')[1], { sessionId: 's1', itemId: 'q1', action: { kind: 'edit', content: [{ type: 'text', text: '新要求' }] } })
})

test('序号绑定用户和聊天，列表变化不导致选中另一会话', async () => {
  const f = fixture()
  await f.run('/sessions')
  f.rows.reverse()
  await assert.rejects(f.run('/session 2', { userId: 'other' }), /序号无效/)
  await f.run('/session 2')
  assert.equal(f.calls.find((c) => c[0] === 'bind')[4], 's2')
})

test('运行中的当前或目标会话不能换绑', async () => {
  const f = fixture()
  f.rows[0].running = true
  await assert.rejects(f.run('/session s2'), /当前任务正在运行/)
  assert.equal(f.calls.some((c) => c[0] === 'bind'), false)
  f.rows[0].running = false; f.rows[1].running = true
  await assert.rejects(f.run('/session s2'), /目标会话正在运行/)
})

test('历史只显示用户与助手正文，并关闭订阅', async () => {
  const f = fixture()
  const history = await f.run('/history')
  assert.match(history, /你好/); assert.match(history, /回答/)
  assert.doesNotMatch(history, /secret|reasoning/)
  assert.ok(f.calls.some((c) => c[0] === 'closed'))
})

test('推理恢复默认不携带旧强度，模型设置仅修改当前会话', async () => {
  const f = fixture()
  await f.run('/reasoning --default')
  assert.deepEqual(f.calls.find((c) => c[0] === 'model')[1], { sessionId: 's1', provider: 'p', model: 'm' })
  await assert.rejects(f.run('/reasoning invalid'), /等级无效/)
  await f.run('/models'); await f.run('/model 1 high')
  assert.equal(f.calls.filter((c) => c[0] === 'model').at(-1)[1].reasoningEffort, 'high')
})

test('接续 Chat 会话后 new 在当前工作区创建，不退回机器人默认', async () => {
  const f = fixture()
  await f.run('/new')
  assert.equal(f.calls.some((c) => c[0] === 'create'), false)
  assert.equal(f.calls.find((c) => c[0] === 'rotate')[5].signal.aborted, false)
})

test('宿主能力缺失不伪造成功', async () => {
  const f = fixture()
  delete f.services.sessionController.cancel
  await assert.rejects(f.run('/stop'), /Host 不支持 cancel/)
})

test('查询中取消命令后不继续改模型', async () => {
  const f = fixture(), scope = new AbortController()
  f.services.sessionController.modelCatalog = async () => { scope.abort(); return { default: { provider: 'p', model: 'm' }, groups: [] } }
  await assert.rejects(f.runner.execute({ id: 'bot' }, { chatId: 'chat', userId: 'u', text: '/model p/m' }, scope.signal), { name: 'AbortError' })
  assert.equal(f.calls.some((call) => call[0] === 'model'), false)
})

test('真实 Host 命令注册表执行同一 handler 并写入规范命令事件', { skip: !process.env.DSH_CHAT_CONTRACT_ROOT }, async (t) => {
  const { join, dirname } = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const { createRequire } = await import('node:module')
  const entry = join(dirname(process.env.DSH_CHAT_CONTRACT_ROOT), 'dsh-commands', 'lib', 'index.js')
  const { CommandRuntime } = await import(pathToFileURL(entry).href)
  const require = createRequire(pathToFileURL(entry))
  const { Context } = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')).href)
  const ctx = new Context(), runtime = new CommandRuntime(ctx), events = []
  const agent = { ctx, session: { append(type, data) { events.push({ type, data }); return { seq: events.length - 1 } } } }
  const dispose = runtime.register({
    name: 'contract-probe', description: '合同测试', handler: (invocation) => {
      assert.equal(invocation.agent, agent)
      assert.equal(invocation.rawInput, '  原始参数')
      return { kind: 'success', text: '真实注册表完成' }
    }
  })
  t.after(dispose)
  const f = fixture()
  f.services.commands = runtime
  f.services.sessionController.resolveAgent = async () => ({ agent })
  assert.equal(await f.run('/contract-probe  原始参数'), '真实注册表完成')
  assert.deepEqual(events.map((event) => event.type), ['command/run', 'command/done'])
  assert.equal(events[0].data.commandId, events[1].data.commandId)
})

test('workspace 统一走 Router，传递选中目录与取消信号', async () => {
  const f = fixture()
  await f.run('/workspace w2')
  const call = f.calls.find((c) => c[0] === 'rotate')
  assert.equal(call[5].cwd, 'D:\\two')
  assert.equal(call[5].signal.aborted, false)
  assert.equal(f.calls.some((c) => c[0] === 'create'), false)
})

test('export 缺少回传能力时提示网页降级，帮助说明 ZIP 导出', async () => {
  const f = fixture()
  f.services.commands.list = () => [{ name: 'export', description: 'Download ZIP' }]
  await assert.rejects(f.run('/export'), /网页.*ZIP/)
  assert.match(await f.run('/help'), /export.*ZIP/)
  assert.equal(f.calls.some((item) => item[0] === 'command'), false)
})

test('修改模型和推理说明 Chat 默认选择影响，纯查询不宣称修改', async () => {
  const f = fixture()
  assert.match(await f.run('/model p/m'), /后续.*Chat.*默认/)
  assert.match(await f.run('/reasoning high'), /后续.*Chat.*默认/)
  assert.doesNotMatch(await f.run('/model'), /后续/)
})

test('stop 提示暂停活跃目标并保留队列，不擅自修改目标', async () => {
  const f = fixture()
  f.services.goals = { get: () => ({ phase: 'active' }), pause: () => { throw new Error('不能擅自暂停') } }
  const result = await f.run('/stop')
  assert.match(result, /\/goal pause/)
  assert.match(result, /排队/)
  assert.equal(f.calls.filter((item) => item[0] === 'cancel').length, 1)
})

for (const mode of ['resolve', 'bind', 'abort', 'attach']) {
  test(`fork 创建后 ${mode} 返回新 ID 和补救方法，保留旧绑定`, async () => {
    const f = fixture(), scope = new AbortController()
    f.services.sessionController.fork = async () => {
      if (mode === 'abort') scope.abort()
      if (mode === 'attach') throw Object.assign(new Error('挂载失败'), { code: 'session/workspace-attach-failed', details: { sessionId: 'forked' } })
      return { sessionId: 'forked' }
    }
    if (mode === 'resolve') f.services.sessionController.resolveAgent = async () => { throw new Error('暂时无法读取') }
    if (mode === 'bind') f.router.bind = async () => { throw new Error('索引写入失败') }
    const result = await f.runner.execute({ id: 'bot' }, { chatId: 'chat', kind: 'dm', text: '/fork' }, scope.signal)
    assert.match(result, /forked/)
    assert.match(result, /原会话|当前绑定/)
    assert.match(result, /\/session forked|工作区/)
    assert.equal(f.router.lookup().sessionId, 's1')
  })
}

test('fork 成功切换，创建前失败则不虚报已创建', async () => {
  const f = fixture()
  f.services.sessionController.fork = async () => ({ sessionId: 'fork-ok' })
  assert.match(await f.run('/fork'), /已分叉并切换会话：fork-ok/)
  assert.equal(f.router.lookup().sessionId, 'fork-ok')
  const failed = fixture()
  failed.services.sessionController.fork = async () => { throw new Error('没有完整回合') }
  await assert.rejects(failed.run('/fork'), /没有完整回合/)
  assert.equal(failed.router.lookup().sessionId, 's1')
})

test('stop 附加目标查询失败仍报告已请求停止', async () => {
  const f = fixture()
  f.services.goals = { get() { throw new Error('状态不可用') } }
  assert.match(await f.run('/stop'), /已请求停止/)
})

test('查询和列表提供关联操作，分页与空状态可继续操作', async () => {
  const f = fixture()
  assert.match(await f.run('/model'), /选择其他模型：\/models/)
  assert.match(await f.run('/reasoning'), /恢复默认：\/reasoning --default/)
  assert.match(await f.run('/sessions'), /第 1\/1 页/)
  assert.match(await f.run('/sessions 9'), /共 1 页/)
  assert.match(await f.run('/workspaces'), /\/workspace 2/)
  f.rows.length = 0
  assert.match(await f.run('/sessions'), /暂无.*会话/)
})

test('扩展列表故障不破坏内置帮助；不支持的参数在动作前拒绝', async () => {
  const f = fixture()
  f.services.commands.list = () => { throw new Error('服务暂时不可用') }
  assert.match(await f.run('/help'), /会话与工作区/)
  assert.match(await f.run('/help'), /扩展命令暂时无法读取/)
  await assert.rejects(f.run('/history 5'), /不支持参数/)
  await assert.rejects(f.run('/new ignored'), /不支持参数/)
  assert.equal(f.calls.some((c) => c[0] === 'rotate'), false)
})

test('基础帮助已列出的命令不再出现在扩展小节', async () => {
  const f = fixture()
  f.services.commands.list = () => [
    { name: 'export', description: '宿主自带的导出说明' },
    { name: 'compact', description: '压缩较早上下文' },
    { name: 'custom', description: '会话插件命令' },
  ]
  const text = await f.run('/help')
  const exportLines = text.split('\n').filter((line) => line.startsWith('/export'))
  assert.equal(exportLines.length, 1, text)
  assert.equal(exportLines[0], '/export — 导出当前会话 ZIP 并发送')
  assert.match(text, /\/compact — 压缩较早上下文/)
  assert.match(text, /\/custom — 会话插件命令/)
  assert.doesNotMatch(text, /扩展命令：\n\/export/)
})

test('队列修改回显操作，状态查不到不能误报空闲', async () => {
  const f = fixture()
  assert.match(await f.run('/queue edit q1 新内容'), /已修改.*q1[\s\S]*新内容/)
  f.rows.length = 0
  assert.match(await f.run('/status'), /状态：暂时无法读取/)
})

test('命令回复使用宿主语言偏好，切换即时生效且用户内容不翻译', async () => {
  const f = fixture()
  let preference = 'en-US'
  f.services.settings = { get(ns) { assert.equal(ns, 'locale'); return { preference } } }
  assert.match(await f.run('/help'), /Sessions and workspaces/)
  assert.match(await f.run('/model'), /Current model:.*\nModel ID: p\/m/)
  assert.match(await f.run('/models'), /\[current\]/)
  assert.match(await f.run('/reasoning'), /Restore default: \/reasoning --default/)
  assert.match(await f.run('/workspace'), /Workspaces/)
  assert.match(await f.run('/sessions'), /Sessions · Page/)
  assert.match(await f.run('/queue'), /Queued messages/)
  await assert.rejects(f.run('/export'), /web Chat/)
  assert.match(await f.run('/stop'), /Stop requested/)
  assert.match(await f.run('/steer 中文要求 {0} /model'), /中文要求 \{0\} \/model/)
  await assert.rejects(f.run('/new extra'), /does not accept arguments/)
  assert.equal(await f.run('/custom'), '宿主结果')
  preference = 'zh-CN'
  assert.match(await f.run('/help'), /会话与工作区/)
  preference = 'fr'
  assert.match(await f.run('/model'), /当前模型/)
  f.services.settings.get = () => { throw new Error('settings unavailable') }
  assert.match(await f.run('/model'), /当前模型/)
})

test('不同语言的并发命令不串语言，空历史不显示孤立角色名', async () => {
  const english = fixture(), chinese = fixture()
  english.services.settings = { get: () => ({ preference: 'en' }) }
  let release
  english.services.sessionController.follow = async function*() {
    await new Promise((resolve) => { release = resolve })
    yield { records: [{ type: 'event', event: { type: 'assistant/message', data: { content: [{ type: 'image' }] } } }] }
  }
  const pending = english.run('/history')
  while (!release) await new Promise((resolve) => setImmediate(resolve))
  assert.match(await chinese.run('/history'), /最近文字记录/)
  release()
  const result = await pending
  assert.match(result, /No displayable text/)
  assert.doesNotMatch(result, /Assistant：/)
})

test('扩展回复保留错误和反馈披露，目标指引依据结构化状态', async () => {
  const f = fixture()
  f.services.commands.execute = async () => ({ result: { kind: 'success', text: 'Shared with maintainer.\n完整反馈披露' } })
  assert.match(await f.run('/feedback hello'), /Shared with maintainer\.\n完整反馈披露/)
  f.services.commands.execute = async () => ({ result: { kind: 'error', text: '  exact error: invalid path\n' } })
  assert.match(await f.run('/compact'), /未能完成\n  exact error: invalid path\n/)
  assert.equal(await f.run('/custom'), '  exact error: invalid path\n')
  f.services.commands.execute = async () => ({ result: { kind: 'success' } })
  assert.match(await f.run('/plan'), /未提供结果说明/)
  f.services.goals = { get: () => ({ phase: 'active', activation: 'armed' }) }
  assert.match(await f.run('/goal'), /暂停目标：\/goal pause/)
  f.services.goals.get = () => ({ phase: 'paused', activation: 'disarmed' })
  assert.match(await f.run('/goal'), /恢复目标：\/goal resume/)
  f.services.goals.get = () => undefined
  assert.doesNotMatch(await f.run('/goal'), /清除目标|恢复目标|暂停目标/)
})

test('状态使用真实投影；可选数据失败保留可读取字段', async () => {
  const f = fixture()
  f.services.sessionController.follow = async function*() {
    yield { records: [], projections: { values: { agentPreset: 'research', permissions: { currentValue: 'custom', options: [{ value: 'custom', name: 'Custom' }] }, goal: { goal: { phase: 'paused' } } } } }
  }
  const status = await f.run('/status')
  assert.match(status, /Agent 预设：research/)
  assert.match(status, /权限：Custom/)
  f.services.sessionController.follow = async function*() {
    yield { records: [], projections: { values: { permissions: { currentValue: 'workspace-write' } } } }
  }
  f.services.permissionPresets = { optionOf: (name) => ({ name: name === 'workspace-write' ? '工作区写入' : name }) }
  assert.match(await f.run('/status'), /权限：工作区写入/)
  assert.match(status, /目标：已暂停/)
  assert.match(status, /排队消息：1 条/)
  f.services.sessionController.follow = async function*() { throw new Error('snapshot failed') }
  f.services.sessionController.control = async function*() { throw new Error('queue failed') }
  assert.match(await f.run('/status'), /模型：暂时无法读取/)
  assert.match(await f.run('/models'), /可用模型/)
  assert.match(await f.run('/new'), /已开启新会话/)
})

test('宿主列表缺少数组时，各命令不因 find 崩溃', async () => {
  const f = fixture()
  f.services.sessionController.list = async () => ({})
  f.services.sessionController.modelCatalog = async () => ({})
  f.services.sessionController.follow = async function*() {
    yield { projections: { values: { permissions: { currentValue: 'read-only' }, goal: {} } } }
  }
  f.services.workspaceController.follow = async function*() { yield { type: 'baseline', value: {} } }
  f.services.agentPresets = { remoteExportList: async () => ({}) }
  for (const command of ['/menu', '/menu sessions', '/menu workspaces', '/menu models', '/menu presets', '/sessions', '/workspaces', '/models', '/presets', '/status', '/history', '/stop', '/new']) {
    const reply = await f.run(command)
    assert.doesNotMatch(reply, /reading 'find'/, command)
  }
  await assert.rejects(f.run('/model'), /模型：暂时无法读取/)
  await assert.rejects(f.run('/reasoning'), /模型：暂时无法读取/)
})

test('英文全局语言下，状态里的渠道状态也会翻译', async () => {
  let statusText = '轮询中'
  const f = fixture({ locale: 'en', channel: { label: 'Telegram', status: () => statusText } })
  assert.match(await f.run('/status'), /Channel: Telegram \(Polling\)/)
  statusText = '已断开（code 1006）'
  assert.match(await f.run('/status'), /Channel: Telegram \(Disconnected \(code 1006\)\)/)
  statusText = '尚未命名的新状态'
  assert.match(await f.run('/status'), /Channel: Telegram \(尚未命名的新状态\)/)
  assert.match(await fixture({ channel: { label: 'Telegram', status: () => '轮询中' } }).run('/status'), /渠道：Telegram（轮询中）/)
})

test('新建缺少元数据仍明确显示字段，运行拦截按原命令提示', async () => {
  const f = fixture()
  f.services.sessionController.follow = async function*() { throw new Error('unavailable') }
  const result = await f.run('/new')
  assert.match(result, /工作区：暂时无法读取/)
  assert.match(result, /模型：暂时无法读取/)
  f.rows[0].running = true
  await assert.rejects(f.run('/new'), /再执行 \/new/)
  await assert.rejects(f.run('/fork'), /再执行 \/fork/)
})

test('会话列表标记归档并推荐非当前可用项，工作区使用真实名称', async () => {
  const f = fixture()
  f.rows.push({ sessionId: 's3' })
  f.services.workspaceController.follow = async function*() { yield { value: { items: [{ workspaceId: 'w1', title: '旅行计划', path: 'D:\\one', sessionIds: ['s1', 's2', 's3'] }], archivedSessionIds: ['s2'] } } }
  const list = await f.run('/sessions')
  assert.match(list, /已归档/)
  assert.match(list, /切换：\/session 3/)
  assert.doesNotMatch(list, /切换：\/session [12]/)
  assert.match(await f.run('/workspaces'), /旅行计划\nD:\\one/)
  f.rows.splice(1)
  assert.doesNotMatch(await f.run('/sessions'), /切换：\/session 1/)
})

test('英文整句包含标点，模型修改显示完成态', async () => {
  const f = fixture()
  f.services.settings = { get: () => ({ preference: 'en' }) }
  assert.match(await f.run('/queue'), /q1 \[Waiting to run\]/)
  assert.match(await f.run('/history'), /User: 你好/)
  assert.match(await f.run('/model p/m'), /Switched model to: p\/m/)
  assert.match(await f.run('/reasoning'), /Restore default: \/reasoning --default/)
})

test('状态优先目标操作，停止先提交且能报告当前空闲', async () => {
  const f = fixture()
  f.services.commands.list = () => [{ name: 'goal', description: '' }]
  f.services.sessionController.follow = async function*() { yield { records: [], projections: { values: { goal: { goal: { phase: 'active' } } } } } }
  assert.match(await f.run('/status'), /暂停目标：\/goal pause/)
  const list = f.services.sessionController.list
  f.services.sessionController.list = async () => { assert.ok(f.calls.some((c) => c[0] === 'cancel')); return list() }
  assert.match(await f.run('/stop'), /当前没有正在执行的任务/)
})

test('冷会话停止仅在宿主确认空闲时返回空闲，不激活 Agent', async () => {
  const f = fixture()
  f.services.sessionController.cancel = async () => { throw Object.assign(new Error('not attached'), { code: 'session/not-found' }) }
  assert.match(await f.run('/stop'), /当前没有正在执行的任务/)
  assert.equal(f.calls.some(call => call[0] === 'resolve'), false)
  f.services.settings = { get: () => ({ preference: 'en' }) }
  assert.match(await f.run('/stop'), /No task is running/)
  for (const running of [true, undefined]) {
    f.rows[0].running = running
    await assert.rejects(f.run('/stop'), /Unable to confirm.*\/status/)
  }
  const list = f.services.sessionController.list
  for (const unavailable of [false, true]) {
    f.services.sessionController.list = async () => { if (unavailable) throw new Error('unavailable'); return { items: [] } }
    await assert.rejects(f.run('/stop'), /Unable to confirm.*\/status/)
  }
  f.services.sessionController.list = list
  f.services.settings = { get: () => ({ preference: 'zh' }) }
  await assert.rejects(f.run('/stop'), /暂时无法确认.*\/status/)
  f.rows[0].running = false
  f.services.sessionController.cancel = async () => { throw new Error('transport failed') }
  await assert.rejects(f.run('/stop'), /transport failed/)
})

test('改名回显旧名称，分叉缺回合按错误码提供指引', async () => {
  const f = fixture()
  f.rows[0].projections = { values: { title: '旧名称' } }
  assert.match(await f.run('/rename 新名称'), /旧名称 → 新名称/)
  f.services.sessionController.fork = async () => { throw Object.assign(new Error('technical details'), { code: 'session/fork-unavailable' }) }
  await assert.rejects(f.run('/fork'), /完整回合/)
})

test('占用项不推荐，归档查询失败不猜测可用性', async () => {
  const f = fixture()
  f.router.isBoundElsewhere = (id) => id === 's2'
  assert.match(await f.run('/sessions'), /已关联其他聊天/)
  assert.doesNotMatch(await f.run('/sessions'), /切换：\/session/)
  f.services.workspaceController.follow = async function*() { throw new Error('unavailable') }
  assert.match(await f.run('/sessions'), /归档状态暂时无法读取/)
  f.router.bind = async () => { throw Object.assign(new Error('internal'), { code: 'im/session-in-use' }) }
  f.services.workspaceController.follow = async function*() { yield { value: { items: [{ workspaceId: 'w', path: 'D:\\two', sessionIds: ['s2'] }], archivedSessionIds: [] } } }
  f.services.settings = { get: () => ({ preference: 'en' }) }
  await assert.rejects(f.run('/session s2'), /connected to another chat.*\/sessions/)
})

test('停止后的附加查询超时仍回复，不误报空闲；未知目标保留条件提示', async () => {
  const f = fixture()
  let querySignal
  f.services.sessionController.list = (_request, signal) => { querySignal = signal; return new Promise(() => { }) }
  f.services.goals = { get: () => ({}) }
  const result = await f.run('/stop')
  assert.equal(f.calls.filter((call) => call[0] === 'cancel').length, 1)
  assert.ok(querySignal.aborted)
  assert.match(result, /已请求停止当前运行/)
  assert.doesNotMatch(result, /当前没有正在执行/)
  assert.match(result, /如已启用目标任务/)
})
test('列表推荐非当前项，同名改名不显示无变化箭头，帮助不提供虚构入口', async () => {
  const f = fixture()
  assert.match(await f.run('/workspaces'), /新建并切换：\/workspace 2/)
  assert.doesNotMatch(await f.run('/models'), /切换：\/model 1/)
  f.rows[0].projections = { values: { title: '计划' } }
  assert.match(await f.run('/rename 计划'), /当前名称已是：计划/)
  assert.doesNotMatch(await f.run('/help'), /IM 助理说明/)
  assert.match(await f.run('/new'), /已开启新会话/)
})

test('工作区成功使用名称并保留路径，模型列表推荐其他模型', async () => {
  const f = fixture()
  f.services.workspaceController.follow = async function*() {
    yield {
      value: {
        items: [
          {
            workspaceId: 'w1',
            title: '旅行计划',
            path: 'D:\\one',
            sessionIds: ['s1'],
          },
        ],
        archivedSessionIds: [],
      },
    }
  }
  assert.doesNotMatch(await f.run('/workspaces'), /新建并切换：\/workspace 1/)
  assert.match(
    await f.run('/workspace w1'),
    /已在「旅行计划」开启新会话（默认不响应、不监听）。\n工作区：D:\\one/)
  f.services.sessionController.modelCatalog = async () => ({
    default: { provider: 'p', model: 'm' },
    groups: [
      {
        id: 'p',
        models: [
          { id: 'm', name: 'Current' },
          { id: 'other', name: 'Other' },
        ],
      },
    ],
  })
  assert.match(await f.run('/models'), /切换：\/model 2/)
  f.services.settings = { get: () => ({ preference: 'en' }) }
  assert.match(await f.run('/models'), /Switch: \/model 2/)
  assert.match(
    await f.run('/workspace w1'),
    /Opened a new session in "旅行计划" \(paused and not watched by default\)/)
  assert.doesNotMatch(await f.run('/help'), /guide on the web/)
})

test('export 成功只在文件发完后返回，发送失败不伪报成功', async () => {
  const f = fixture(), controller = new AbortController()
  f.services.connection = { createSharedFetchHandler: () => ({ fetch: async () => new Response(new Uint8Array([80, 75]), { headers: { 'content-type': 'application/zip' } }) }) }
  let release, finished = false
  const channel = { id: 'bot', sendFile: async () => await new Promise(resolve => { release = resolve }) }
  const work = f.runner.execute(channel, { chatId: 'chat', text: '/export' }, controller.signal).then(text => { finished = true; return text })
  await new Promise(resolve => setImmediate(resolve)); assert.equal(finished, false)
  release(); assert.match(await work, /已导出.*已发送/)
  channel.sendFile = async () => { throw new Error('channel-error-token') }
  await assert.rejects(f.runner.execute(channel, { chatId: 'chat', text: '/export' }, controller.signal), error => /未能导出或发送/.test(error.message) && !error.message.includes('token'))
  await assert.rejects(f.run('/export other-id'), /不支持参数/)
  f.router.lookup = () => undefined
  await assert.rejects(f.run('/export'), /当前没有会话/)
})

function presetFixture(options = {}) {
  const f = fixture(options)
  f.services.agentPresets = { async remoteExportList() { return { presets: [
    { id: 'standard', name: '通用助理', isDefault: true },
    { id: '42', name: '代码助理' }, { id: 'broken', broken: 'invalid' },
  ] } } }
  return f
}

test('预设使用真实目录，新建并接入当前工作区，支持数字 ID', async () => {
  const f = presetFixture()
  assert.match(await f.run('/presets'), /代码助理/)
  await f.run('/preset id:42')
  assert.deepEqual(f.calls.find(c => c[0] === 'create')[1], { workspaceId: 'w1', agentPreset: '42' })
  assert.equal(f.calls.find(c => c[0] === 'bind')[4], 'new')
  assert.ok(!f.calls.some(c => c[0] === 'rotate'))
})

test('预设默认交宿主选择；坏预设和运行中不创建', async () => {
  const f = presetFixture()
  await f.run('/preset --default')
  assert.deepEqual(f.calls.find(c => c[0] === 'create')[1], { workspaceId: 'w1' })
  const bad = presetFixture()
  await assert.rejects(bad.run('/preset broken'), /不可用/)
  bad.rows[0].running = true
  await assert.rejects(bad.run('/preset standard'), /正在运行/)
  assert.ok(!bad.calls.some(c => c[0] === 'create'))
})

test('预设创建后换绑失败仍给出新会话 ID', async () => {
  const f = presetFixture()
  f.router.bind = async () => { throw new Error('binding failed') }
  assert.match(await f.run('/preset standard'), /\/session new/)
})

test('预设原生列表不提供损坏项，页面说明会新建会话', async () => {
  let shown
  const f = presetFixture({ channel: { sendChoices() {}, choiceLimits: { maxButtons: 6, maxTextLength: 500 } }, showChoices: async (...args) => { shown = args; return '' } })
  await f.run('/presets')
  assert.match(shown[2], /新建/)
  assert.ok(shown[3].some(c => c.value === '/preset id:42'))
  assert.ok(!shown[3].some(c => c.value.includes('broken')))
  assert.ok(shown[3].length <= 6)
})


test('推理原生按钮绑定模型，旧按钮不能修改后来选择的模型', async () => {
  let shown
  const f = fixture({ channel: { sendChoices() {} }, showChoices: async (...args) => { shown = args; return '' } })
  await f.run('/reasoning')
  const action = shown[3].find(c => c.value.startsWith('/reasoning --choice '))
  assert.ok(action)
  f.services.sessionController.follow = async function *() { yield { records: [], projections: { values: { modelSelection: { next: { provider: 'p', model: 'other' } } } } } }
  await assert.rejects(f.run(action.value), /模型已变化/)
  assert.ok(!f.calls.some(c => c[0] === 'model'))
})

test('推理文字序号绑定会话，默认按钮不传旧等级', async () => {
  const f = fixture()
  assert.match(await f.run('/reasoning'), /1\. high/)
  await f.run('/reasoning 1')
  assert.equal(f.calls.find(c => c[0] === 'model')[1].reasoningEffort, 'high')
  await f.run('/reasoning')
  f.router.lookup = () => ({ sessionId: 'other' })
  await assert.rejects(f.run('/reasoning 1'), /模型已变化/)
  let shown
  const native = fixture({ channel: { sendChoices() {} }, showChoices: async (...args) => { shown = args; return '' } })
  await native.run('/reasoning')
  const action = shown[3].find(c => /默认/.test(c.label))
  await native.run(action.value)
  assert.ok(!Object.hasOwn(native.calls.find(c => c[0] === 'model')[1], 'reasoningEffort'))
})

test('推理分页符合渠道容量，没有等级时不提供修改按钮', async () => {
  const shown = []
  const f = fixture({ channel: { sendChoices() {}, choiceLimits: { maxButtons: 6, maxTextLength: 500 } }, showChoices: async (...args) => { shown.push(args); return '' } })
  const catalog = { default: { provider: 'p', model: 'm' }, groups: [{ id: 'p', models: [{ id: 'm', name: 'Model', reasoning: { efforts: Array.from({ length: 9 }, (_, i) => ({ id: `e${i}`, name: `Effort ${i}` })) } }] }] }
  f.services.sessionController.modelCatalog = async () => catalog
  await f.run('/reasoning')
  await f.run('/menu reasoning 2')
  assert.ok(shown.every(args => args[3].length <= 6))
  assert.ok(shown[0][3].some(c => c.value === '/menu reasoning 2'))
  catalog.groups[0].models[0].reasoning.efforts = []
  await f.run('/reasoning')
  assert.ok(!shown.at(-1)[3].some(c => c.value.startsWith('/reasoning --choice')))
})


test('原生渠道的推理数字参数执行选择，不被误当成翻页', async () => {
  const f = fixture({ channel: { sendChoices() {} }, showChoices: async () => '' })
  await f.run('/reasoning')
  await f.run('/reasoning 1')
  assert.equal(f.calls.find(c => c[0] === 'model')[1].reasoningEffort, 'high')
})

test('推理按钮不接受跨用户使用且只能消费一次', async () => {
  let shown
  const f = fixture({ channel: { sendChoices() {} }, showChoices: async (...args) => { shown = args; return '' } })
  await f.run('/reasoning')
  const action = shown[3][0].value
  await assert.rejects(f.run(action, { userId: 'other' }), /选择已过期/)
  await f.run(action)
  await assert.rejects(f.run(action), /选择已过期/)
  assert.equal(f.calls.filter(c => c[0] === 'model').length, 1)
})


test('预设、推理、模型页面互通且英语导航没有中文提示', async () => {
  const shown = []
  const f = presetFixture({ channel: { sendChoices() {}, choiceLimits: { maxButtons: 6, maxTextLength: 500 } }, showChoices: async (...args) => { shown.push(args); return '' } })
  f.services.settings = { get() { return { preference: 'en' } } }
  f.services.agentPresets.remoteExportList = async () => ({ presets: [{ id: 'standard', isDefault: true, name: 'Standard' }] })
  f.services.sessionController.modelCatalog = async () => ({ default: { provider: 'p', model: 'm' }, groups: [{ id: 'p', models: [{ id: 'm', name: 'Model', reasoning: { efforts: [{ id: 'high', name: 'High' }] } }] }] })
  await f.run('/presets')
  assert.ok(shown.at(-1)[3].some(c => c.value === '/menu models'))
  assert.ok(shown.at(-1)[3].some(c => c.value === '/reasoning'))
  await f.run('/reasoning')
  assert.ok(shown.at(-1)[3].some(c => c.value === '/menu presets'))
  await f.run('/models')
  assert.ok(shown.at(-1)[3].some(c => c.value === '/menu presets'))
  assert.ok(shown.every(args => args[3].length <= 6))
  for (const args of shown) assert.doesNotMatch(args[2] + args[3].map(c => c.label).join(' '), /[\u4e00-\u9fff]/)
})


test('真实宿主 Controller 创建预设会话并在归属失败时保留新 ID', { skip: !process.env.DSH_CHAT_CONTRACT_ROOT }, async () => {
  const { join } = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const { SessionCommandController } = await import(pathToFileURL(join(process.env.DSH_CHAT_CONTRACT_ROOT, 'lib/types/commands.js')).href)
  for (const failAttach of [false, true]) {
    const f = presetFixture()
    const created = []
    const workspace = { id: 'w1', path: 'D:\\one', sessionIds: ['s1'], async attachSession(id) { if (failAttach) throw new Error('fixture attach failure'); created.push(['attach', id]) } }
    const registry = { get: id => id === 'w1' ? workspace : undefined, archivedSessionIds: ['archived'] }
    const agents = {
      async createSession(request) {
        assert.deepEqual(Object.keys(request).sort(), ['agentPreset', 'cwd', 'reusable'])
        assert.equal(request.cwd, 'D:\\one')
        assert.equal(request.agentPreset, '42')
        assert.equal(request.reusable('s1'), true)
        assert.equal(request.reusable('outside'), false)
        workspace.sessionIds.push('archived')
        assert.equal(request.reusable('archived'), false)
        const id = 'session-created-by-agents'
        created.push(['create', id, request])
        return { agent: { id, session: { id, preset: request.agentPreset } }, agentPreset: request.agentPreset }
      },
    }
    const controller = new SessionCommandController({ workspaceRegistry: registry }, agents, 'D:\\default')
    f.services.sessionController.create = request => controller.create(request)
    const text = await f.run('/preset id:42')
    const id = created[0][1]
    assert.equal(created[0][0], 'create')
    if (failAttach) {
      assert.match(text, /新会话已创建/)
      assert.ok(text.includes(`/session ${id}`))
      assert.ok(!f.calls.some(c => c[0] === 'bind'))
    } else {
      assert.equal(created[1][1], id)
      assert.equal(f.calls.find(c => c[0] === 'bind')[4], id)
    }
  }
})


for (const native of [false, true]) test(`所有渠道帮助只返回正文、不发送按钮：${native}`, async () => {
  const f = fixture({ channel: { ...(native ? { sendChoices() {} } : {}), send: async () => { assert.fail('帮助交给统一文字投递') } }, showChoices: async () => { assert.fail('help 不显示按钮') } })
  const text = await f.run('/help')
  assert.match(text, /\n\n\*\*入口\*\*\n/)
  assert.match(text, /\n\n\*\*会话与工作区\*\*\n/)
  assert.match(text, /\n\n\*\*模型与推理\*\*\n/)
  assert.match(text, /\n\n\*\*任务与交付\*\*\n/)
  assert.match(text, /\/help — 显示本说明/)
  const commands = [...text.matchAll(/\/[a-z][a-z0-9_-]*/gi)].map((match) => match[0].toLowerCase())
  assert.equal(new Set(commands).size, commands.length, `帮助里的命令不能重复：${commands.join(' ')}`)
  assert.match(text, /\n\n扩展命令：\n/)
  assert.doesNotMatch(text, /帮助导航|接下来可以|返回菜单 —/)
})

test('主菜单排 3 列；会话、工作区、模型的长 id 列表单列且按钮只放短 id', async () => {
  const shown = []
  const f = fixture({
    channel: { choiceLimits: { maxButtons: 25, maxTextLength: 1500, maxButtonText: 20, maxButtonsFor: (labels, columns) => (columns ?? 5) * 5 } },
    showChoices: async (_, __, text, choices) => { shown.push({ text, choices }); return '' },
  })
  await f.run('/menu')
  assert.equal(shown[0].choices.length, 9, '有会话时主菜单 9 个操作')
  assert.ok(shown[0].choices.every(choice => choice.columns === 3), '主菜单固定 3 列，不挤成 5 列')
  assert.equal(shown[0].choices.find(choice => choice.value === '/menu workspaces').label, '切工作区')

  f.rows.length = 0
  f.rows.push({ sessionId: 'session-9f8e7d6c5b4a3210', cwd: 'D:/one', running: false, projections: { values: { title: '重构登录流程' } } }, { sessionId: 'session-1122334455667788', cwd: 'D:/two', running: false })
  await f.run('/menu sessions')
  const sessions = shown[1].choices.filter(choice => choice.value.startsWith('/session'))
  assert.deepEqual(sessions.map(choice => choice.buttonText), ['9f8e7d6c 重构登录流程', '11223344'], '会话按钮是「短hash 名称」，无标题时只留 hash')
  assert.ok(sessions.every(choice => choice.columns === 1), '会话 id 一行一个')
  assert.ok(sessions.every(choice => !/session|\//.test(choice.buttonText)), '按钮不再重复 /session session- 前缀')

  f.services.workspaceController.follow = async function* () {
    yield { type: 'baseline', value: { items: [{ workspaceId: 'w1', path: 'C:/Users/someone/Documents/deep/project-name', sessionIds: ['session-9f8e7d6c5b4a3210'] }], archivedSessionIds: [] } }
  }
  await f.run('/menu workspaces')
  const workspaces = shown[2].choices.filter(choice => choice.value.startsWith('/workspace'))
  assert.equal(workspaces.length, 1)
  const path = workspaces[0].buttonText
  assert.ok(!path.includes('/workspace'), '按钮不写 /workspace 前缀')
  assert.ok(path.startsWith('C:/Users') && path.endsWith('name') && path.includes('…'), '长路径省略中间，保留开头和结尾')
  assert.ok([...`1 ${path}`].length <= 20)
  assert.equal(workspaces[0].columns, 1)

  await f.run('/menu models')
  const models = shown[3].choices.filter(choice => choice.value.startsWith('/model'))
  assert.deepEqual(models.map(choice => choice.buttonText), ['p/m 模型'])
  assert.ok(models.every(choice => choice.columns === 1 && !choice.buttonText.includes('/model')))
})

test('单列列表按 5 行容量分页，每页连导航按钮也不越界', async () => {
  const shown = []
  const f = fixture({
    channel: { choiceLimits: { maxButtons: 25, maxTextLength: 1500, maxButtonText: 20, maxButtonsFor: (_labels, columns) => columns === 1 ? 5 : 25 } },
    showChoices: async (_, __, text, choices) => { shown.push({ text, choices }); return '' },
  })
  f.rows.length = 0
  for (let index = 0; index < 7; index += 1) f.rows.push({ sessionId: `session-${String(index).repeat(8)}`, cwd: 'D:/one', running: false })
  await f.run('/menu sessions')
  assert.match(shown[0].text, /1\/3/, '单列每页放 3 个会话，7 个分 3 页')
  assert.ok(shown[0].choices.length <= 5)
  await f.run('/menu sessions 2')
  assert.equal(shown[1].choices.length, 5, '中间页：2 个会话 + 上一页 + 下一页 + 返回菜单')
  assert.deepEqual(shown[1].choices.slice(2).map(choice => choice.label), ['上一页', '下一页', '返回菜单'])
})

test('单列按钮拿到更宽的预算：长路径少省略，预设与推理也排单列', async () => {
  const shown = []
  const f = fixture({
    channel: { choiceLimits: { maxButtons: 25, maxTextLength: 1500, maxButtonText: 20, maxButtonTextFor: (columns) => (columns === 1 ? 40 : 20), maxButtonsFor: (_labels, columns) => (columns ?? 5) * 5 } },
    showChoices: async (_, __, text, choices) => { shown.push({ text, choices }); return '' },
  })
  f.services.workspaceController.follow = async function* () {
    yield { type: 'baseline', value: { items: [{ workspaceId: 'w1', path: 'C:/Users/someone/Documents/deep/project-name', sessionIds: [] }], archivedSessionIds: [] } }
  }
  await f.run('/menu workspaces')
  const path = shown[0].choices.find(choice => choice.value.startsWith('/workspace')).buttonText
  assert.ok([...path].length > 20, `单列预算放宽后按钮不再只有十几个字符：${path}`)
  assert.match(path, /^C:.Users.*….project-name$/, '省略号后面保住完整的项目目录名')
  assert.ok([...`1 ${path}`].length <= 40)

  await f.run('/menu reasoning')
  const efforts = shown[1].choices.filter(choice => choice.value.startsWith('/reasoning'))
  assert.ok(efforts.length >= 2 && efforts.every(choice => choice.columns === 1), '推理档位一行一个')

  f.services.agentPresets = { async remoteExportList() { return { presets: [{ id: 'p1', name: '很长很长的预设名称用来验证单列', isDefault: true }] } } }
  await f.run('/menu presets')
  const presets = shown[2].choices.filter(choice => choice.value.startsWith('/preset'))
  assert.ok(presets.length >= 2 && presets.every(choice => choice.columns === 1), '预设一行一个')
})

test('工作区按钮写「名称 路径」，模型按钮写「provider/model 名称」', async () => {
  const shown = []
  const f = fixture({
    channel: { choiceLimits: { maxButtons: 25, maxTextLength: 1500, maxButtonText: 20, maxButtonTextFor: (columns) => (columns === 1 ? 40 : 20), maxButtonsFor: (_labels, columns) => (columns ?? 5) * 5 } },
    showChoices: async (_, __, text, choices) => { shown.push({ text, choices }); return '' },
  })
  f.services.workspaceController.follow = async function* () {
    yield { type: 'baseline', value: { items: [
      { workspaceId: 'w1', title: 'ds-im-connect-fork', path: 'C:/Users/WayneFerdon/WorkBuddy/ds-im-connect-fork/source', sessionIds: [] },
      { workspaceId: 'w2', path: 'D:/repos/deep/project-name', sessionIds: [] },
    ], archivedSessionIds: [] } }
  }
  await f.run('/menu workspaces')
  const workspaces = shown[0].choices.filter(choice => choice.value.startsWith('/workspace'))
  assert.equal(workspaces.length, 2)
  assert.ok(workspaces[0].buttonText.startsWith('ds-im-connect'), '按钮先写项目名称')
  assert.ok(workspaces[0].buttonText.endsWith('/source'), '再写路径，且省略号后面留着最后一级目录')
  assert.ok(workspaces[0].buttonText.includes('…'))
  assert.ok(!workspaces[1].buttonText.includes('/workspace'), '没有名称时只放路径，不带命令前缀')
  assert.ok(workspaces.every(choice => [...`1 ${choice.buttonText}`].length <= 40))

  await f.run('/menu models')
  const models = shown[1].choices.filter(choice => choice.value.startsWith('/model'))
  assert.deepEqual(models.map(choice => choice.buttonText), ['p/m 模型'], '放得下就带上中文名')
  const longId = 'very-long-model-identifier-name-extra-suffix'
  f.services.sessionController.modelCatalog = async () => ({ default: { provider: 'g', model: longId }, groups: [{ id: 'g', models: [{ id: longId, name: '一个特别长的模型显示名称' }] }] })
  await f.run('/menu models')
  const long = shown[2].choices.find(choice => choice.value.startsWith('/model')).buttonText
  assert.ok(long.startsWith('g/very-long-model'), '开头是 provider/model')
  assert.ok(long.endsWith('extra-suffix'), '结尾是具体型号')
  assert.ok(long.includes('…'), '中间用省略号')
  assert.ok([...`1 ${long}`].length <= 40)
})

test('/disconnect 断开全部接入：重复执行只报状态，/status 明确说已断开', async () => {
  const f = fixture()
  const first = await f.run('/disconnect')
  assert.match(first, /已暂停响应：1 个会话仍登记在本聊天/)
  assert.match(first, /之后的普通消息不会提交给 DSH/)
  assert.equal(f.router.disconnected, true)

  const again = await f.run('/disconnect')
  assert.match(again, /已暂停响应；发送 \/respond on 或选择会话即可恢复/)

  // 暂停响应且没有会话：/status 不能落到「当前没有会话」的歧义提示。
  f.router.lookup = () => undefined
  assert.match(await f.run('/status'), /响应：已暂停/)

  // 帮助与「选择会话」列表都要有入口，命令本身也不接受参数。
  assert.match(await f.run('/help'), /\/disconnect（或 \/detach）/)
  assert.match(await f.run('/help'), /监听全局\/指定会话/)
  await assert.rejects(f.run('/disconnect now'), /不支持参数/)
})


test('/respond 切换响应用状态，/new 默认暂停', async () => {
  const f = fixture()
  assert.match(await f.run('/respond'), /响应：开启中/)
  assert.match(await f.run('/respond off'), /已暂停响应/)
  assert.equal(f.router.disconnected, true)
  assert.match(await f.run('/respond'), /响应：已暂停/)
  assert.match(await f.run('/respond on'), /已恢复响应/)
  assert.equal(f.router.disconnected, false)
  assert.match(await f.run('/respond maybe'), /用法：\/respond/)

  // 新开的对话默认不响应、不监听，并明确告诉用户怎么打开。
  const opened = await f.run('/new')
  assert.match(opened, /已开启新会话（默认不响应、不监听）/)
  assert.match(opened, /\/respond on 恢复响应，\/notify on 开启监听/)
  assert.equal(f.router.disconnected, true)
})

test('0.2.3-alpha.4 modelController.catalog 与旧版 sessionController.modelCatalog 均兼容', async () => {
  const catalog = {
    default: { provider: 'p4', model: 'm4', reasoningEffort: 'high' },
    groups: [{ id: 'p4', models: [{ id: 'm4', name: 'New Model', reasoning: { efforts: [{ id: 'high', name: '高' }] } }] }],
  }
  const f = fixture()
  delete f.services.sessionController.modelCatalog
  f.services.sessionController.follow = async function* () {
    yield { records: [], projections: { values: {} } }
  }
  f.services.modelController = { catalog: async () => catalog }
  assert.match(await f.run('/models'), /New Model/)
  assert.match(await f.run('/model'), /p4\/m4/)
  assert.match(await f.run('/reasoning'), /高/)
  assert.match(await f.run('/menu models'), /选择模型 · 1\/1/)
  assert.match(await f.run('/menu'), /操作菜单/)

  const scope = new AbortController()
  f.services.modelController = {
    catalog: async () => {
      scope.abort()
      return catalog
    },
  }
  await assert.rejects(f.runner.execute({ id: 'bot' }, { chatId: 'chat', userId: 'u', text: '/model p4/m4' }, scope.signal), { name: 'AbortError' })
  assert.equal(f.calls.some((call) => call[0] === 'model'), false)

  delete f.services.modelController
  await assert.rejects(f.run('/models'), /不支持 modelCatalog/)
})

test('0.3.0-alpha.1 origin=rewind 普通子会话可在 /menu sessions、/sessions 与 /session 中选择，附属 origin 仍被排除', async () => {
  const shown = []
  const f = fixture({ channel: { sendChoices() {}, choiceLimits: { maxButtons: 6, maxTextLength: 500 } }, showChoices: async (_ch, _msg, text, choices) => { shown.push({ text, choices }); return '' } })
  f.rows.splice(
    0,
    f.rows.length,
    { sessionId: 's1', cwd: 'D:\\one', running: false },
    { sessionId: 's-rewind', cwd: 'D:\\one', running: false, origin: 'rewind', projections: { values: { title: '回退后的对话' } } },
    { sessionId: 's-subagent', cwd: 'D:\\one', running: false, origin: 'subagent', projections: { values: { title: '子代理' } } },
    { sessionId: 's-side', cwd: 'D:\\one', running: false, origin: 'side', projections: { values: { title: '分支对话' } } },
    { sessionId: 's-other', cwd: 'D:\\one', running: false, origin: 'background', projections: { values: { title: '后台任务' } } },
  )
  f.services.workspaceController.follow = async function* () {
    yield { type: 'baseline', value: { items: [{ workspaceId: 'w1', path: 'D:\\one', sessionIds: ['s1', 's-rewind', 's-subagent', 's-side', 's-other'] }], archivedSessionIds: [] } }
  }

  await f.run('/menu sessions')
  assert.deepEqual(shown[0].choices.map(c => c.value).filter(v => v.startsWith('/session ')), ['/session s-rewind'])

  await f.run('/sessions')
  assert.deepEqual(shown[1].choices.map(c => c.value).filter(v => v.startsWith('/session ')), ['/session s-rewind'])
  assert.equal(shown[1].text, '选择会话 · 1/1')
  assert.ok(shown[1].choices.some(c => /回退后的对话/.test(c.label)))

  await assert.rejects(f.run('/session s-subagent'), /不是可接入的普通会话/)
  await assert.rejects(f.run('/session s-side'), /不是可接入的普通会话/)
  await assert.rejects(f.run('/session s-other'), /不是可接入的普通会话/)

  await f.run('/session s-rewind')
  assert.equal(f.calls.find(c => c[0] === 'bind')[4], 's-rewind')

  const plain = fixture()
  plain.rows.splice(0, plain.rows.length, ...f.rows)
  const textList = await plain.run('/sessions')
  assert.match(textList, /s-rewind/)
  assert.doesNotMatch(textList, /s-subagent|s-side|s-other/)
})

test('/steer 在已归档的当前会话上不提交补充指令，改为可操作提示', async () => {
  const f = fixture()
  f.services.workspaceRegistry = { archivedSessionIds: ['s1'] }
  const text = await f.run('/steer 只改登录页')
  assert.match(text, /归档|回退/)
  assert.match(text, /\/sessions/)
  assert.match(text, /\/new/)
  assert.equal(f.calls.some(call => call[0] === 'prompt'), false, '归档会话上不得再向宿主提交 steer 提示')
})

test('/steer 在未归档会话上保持原有提交行为', async () => {
  const f = fixture()
  f.services.workspaceRegistry = { archivedSessionIds: ['another-session'] }
  const text = await f.run('/steer 只改登录页')
  assert.match(text, /补充指令已提交/)
  assert.equal(f.calls.filter(call => call[0] === 'prompt').length, 1)
})
