import io

path = 'tests/channel-sessions.test.mjs'
text = io.open(path, encoding='utf-8').read()
old = "    notifySessions: { get: () => undefined },"
assert text.count(old) == 1
text = text.replace(old, "    notifySessions: { get: () => undefined },\n    // 默认监听开关由账号配置决定；这个桩没有配置，按「监听中」算。\n    sessionNotifyEnabled: () => true,")
io.open(path, 'w', encoding='utf-8', newline='\n').write(text)
print('ok')
