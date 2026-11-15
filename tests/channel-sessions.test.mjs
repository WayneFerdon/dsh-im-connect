import assert from 'node:assert/strict'
import test from 'node:test'
import { ChannelManager } from '../lib/manager.js'
import { CHANNEL_META } from '../lib/channels/meta.js'

test('渠道分组保留归档映射供频道树识别，并保持渠道顺序和会话顺序', () => {
  const records = [
    { channel: 'telegram-a', sessionId: 'tg-new' },
    { channel: 'weixin-a', sessionId: 'wx-new' },
    { channel: 'weixin-b', sessionId: 'archived' },
    { channel: 'weixin-b', sessionId: 'wx-old' },
    { channel: 'telegram-b', sessionId: 'tg-old' },
  ]
  let lists = 0, platforms = 0
  const channels = { 'weixin-a': { platform: 'weixin' }, 'weixin-b': { platform: 'weixin' },
    'telegram-a': { platform: 'telegram' }, 'telegram-b': { platform: 'telegram' } }
  const manager = {
    archivedSessionIds: () => new Set(['archived']), store: { channels },
    // `/notify` 的会话级名单：这里没有显式开关，全部跟随全局。
    notifySessions: { get: () => undefined },
    // 账号默认监听由配置决定；这个桩没有配置，按「监听中」算。
    sessionNotifyEnabled: () => true,
    sessions: { list: () => { lists++; return records } },
    platformOf: (id, config) => { platforms++; assert.equal(config, channels[id]); return config.platform },
  }
  const groups = ChannelManager.prototype.channelSessions.call(manager)
  assert.equal(lists, 1)
  assert.equal(platforms, 5)
  // 侧栏图标用的两个状态：测试桩没有 engine、也不开全局监听 → 全部算监听+响应。
  const withState = (record) => ({ ...record, listening: true, responding: true, notify: true })
  assert.deepEqual(groups, [
    { id: 'weixin', label: CHANNEL_META.weixin.label, sessions: [records[1], records[2], records[3]].map(withState) },
    { id: 'telegram', label: CHANNEL_META.telegram.label, sessions: [records[0], records[4]].map(withState) },
  ])
  assert.equal(records.length, 5)
})

test('空会话列表只枚举一次，不返回空渠道', () => {
  let lists = 0
  const manager = {
    archivedSessionIds: () => new Set(), store: { channels: {} },
    notifySessions: { get: () => undefined },
    sessions: { list: () => { lists++; return [] } }, platformOf: () => { throw new Error('no records') },
  }
  assert.deepEqual(ChannelManager.prototype.channelSessions.call(manager), [])
  assert.equal(lists, 1)
})
