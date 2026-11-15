import io

path = 'tests/gateway-access.test.mjs'
text = io.open(path, encoding='utf-8').read().replace('\r\n', '\n')

old = """    send('/workspace chosen')
    await waitFor(() => f.sent.some(item => item.text.includes('开启新会话')))
    send('你好')"""
assert text.count(old) == 1, 'workspace first'
text = text.replace(old, """    send('/workspace chosen')
    await waitFor(() => f.sent.some(item => item.text.includes('开启新会话')))
    send('/respond on')
    send('你好')""")

old = """    send('/new')
    await waitFor(() => f.sent.some(item => item.text.includes('已开启新会话'))).catch((error) => {
      console.log('DEBUG new sent:', JSON.stringify(f.sent.map(i => i.text)))
      throw error
    })
    send('继续')"""
assert text.count(old) == 1, 'new second'
text = text.replace(old, """    send('/new')
    await waitFor(() => f.sent.some(item => item.text.includes('已开启新会话')))
    send('/respond on')
    send('继续')""")

old = """    // /new 恢复接入。
    send('/new')
    await waitFor(() => f.sent.some(item => item.text.includes('已开启新会话')))
    assert.equal(f.engine.router.isDisconnected('telegram', 'dm', 'user-1'), false)"""
assert text.count(old) == 1, 'disconnect new'
text = text.replace(old, """    // /respond on 恢复响应（/new 现在默认暂停，不再顺带恢复）。
    send('/respond on')
    await waitFor(() => f.sent.some(item => item.text.includes('已恢复响应')))
    assert.equal(f.engine.router.isDisconnected('telegram', 'dm', 'user-1'), false)""")
text = text.replace("test('/disconnect 断开会话接入：普通消息不提交，命令仍可用，/new 恢复'",
                    "test('/disconnect 断开会话接入：普通消息不提交，命令仍可用，/respond on 恢复'")
io.open(path, 'w', encoding='utf-8', newline='\n').write(text)

path = 'tests/notify-sessions.test.mjs'
text = io.open(path, encoding='utf-8').read().replace('\r\n', '\n')
old = """  // 默认跟随全局：谁都能推。
  assert.ok(manager.notifyTarget('s1'), '默认全局开着，任何会话都有目标')

  assert.deepEqual(manager.setNotifySession('qq_1', 's1', { enabled: true }, { exclusive: true }), { ok: true })"""
assert text.count(old) == 1, 'notify default'
text = text.replace(old, """  // 新会话默认不监听：没有任何显式开关时谁都不推。
  assert.equal(manager.notifyTarget('s1'), undefined, '默认不监听')
  manager.toggleNotifyAll('qq_1')
  assert.ok(manager.notifyTarget('s1'), '全部开启后才会推')

  assert.deepEqual(manager.setNotifySession('qq_1', 's1', { enabled: true }, { exclusive: true }), { ok: true })""")
io.open(path, 'w', encoding='utf-8', newline='\n').write(text)
print('ok')
