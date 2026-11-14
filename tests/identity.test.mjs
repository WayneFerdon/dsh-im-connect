// fork 身份一致性：服务端常量、构建脚本、包清单、profile 补丁与客户端产物必须同名。
// 换名时只改 src/identity.ts 与 scripts/fork-identity.mjs，这个文件会挡住漏改。
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { IDENTITY, renameClientBundle } from '../scripts/fork-identity.mjs'
import { API_BASE, API_PREFIX, EFFECT_PREFIX, PACKAGE_NAME, PLUGIN_NAME, STATE_DIR } from '../lib/identity.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')

test('服务端常量与构建脚本使用同一组身份', () => {
  assert.deepEqual(
    { packageName: PACKAGE_NAME, pluginName: PLUGIN_NAME, stateDir: STATE_DIR, apiBase: API_BASE, apiPrefix: API_PREFIX, effectPrefix: EFFECT_PREFIX },
    IDENTITY,
  )
})

test('包名、插件名与 profile 补丁三处一致，且不与上游重名', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.name, IDENTITY.packageName)
  assert.notEqual(pkg.name, '@michengai/dsh-im-connect', '包名必须与上游区分，否则加载器只认一个')
  const patch = read('cordis.patch.yml')
  assert.match(patch, new RegExp(`name: '${IDENTITY.pluginName}'`))
  assert.match(patch, /id: im-connect-fork/)
  assert.doesNotMatch(patch, /'@michengai\/dsh-im-connect'/, '补丁不能仍指向上游包，否则装的是上游')
})

test('状态目录与上游分开，两边不会写同一份 channels.json', () => {
  assert.equal(IDENTITY.stateDir, IDENTITY.packageName)
  assert.notEqual(IDENTITY.stateDir, 'dsh-im-connect')
  assert.doesNotMatch(read('src/index.ts'), /'dsh-im-connect'\)/, '默认状态目录必须走常量')
})

test('客户端产物改写成 fork 身份，加载器 id、API 前缀、语言命名空间都不重名', () => {
  const client = read('lib/client.js')
  assert.ok(client.startsWith(`window.__ModuleLoader__.load({ id: "${IDENTITY.packageName}", factory:`), '加载器 id 必须是包名')
  assert.ok(client.includes(`const API_BASE = "${IDENTITY.apiBase}";`))
  assert.ok(client.includes('const IM_LOCALE_NS = "im-connect-fork";'))
  assert.ok(client.includes('id: "im-assistant-fork",'))
  assert.ok(client.includes('id: "im-connect-channels-fork",'))
  assert.ok(client.includes('id: "channels-fork",'))
  for (const forbidden of ['"@michengai/dsh-im-connect"', '"/api/dsh-im-connect"', '"/api/michengai/dsh-im-connect"', 'const IM_LOCALE_NS = "im-connect";', 'id: "im-assistant",']) {
    assert.ok(!client.includes(forbidden), `客户端仍残留上游标识：${forbidden}`)
  }
})

test('源码 client.js 保持上游原样，身份只在构建期改写', () => {
  const upstream = read('client.js')
  assert.ok(upstream.includes('id: "@michengai/dsh-im-connect"'), '上游产物应保留原名，方便下次直接替换')
  assert.ok(!upstream.includes('id: "dsh-im-connect-fork"'))
})

test('身份改写遇到上游锚点变化会明确报错，而不是产出半改的包', () => {
  assert.throws(() => renameClientBundle('const x = 1'), /client\.js 身份改写失败/)
  const warnings = []
  const renamed = renameClientBundle(
    'id: "@michengai/dsh-im-connect"; const API_BASE = "/api/michengai/dsh-im-connect"; '
    + 'const IM_LOCALE_NS = "im-connect"; id: "im-assistant",; id: "im-connect-channels",; '
    + 'id: "im-connect-session-channel",; item.id === "im-connect"; id: "im-connect",\n            order: 20,; '
    + 'item.id === "channels"; id: "channels",\n              label: t("rail.channels"),; '
    + 'matched.id !== "schedule" && matched.id !== "channels"; '
    + 'const hasChannelTab = extraTabs.some((item) => item.id === "channels"); '
    + 'const itemLabel = item.id === "channels"; '
    + 'registry.getTabs().some((item) => item.id === "channels"); '
    + '"dsh-im-connect:x"; "dsh-im-connect.y"; [dsh-im-connect]; '
    + 'https://github.com/MichengAI/dsh-im-connect/issues; https://github.com/MichengAI/dsh-im-connect',
    { onWarning: (message) => warnings.push(message) },
  )
  assert.ok(renamed.includes('id: "dsh-im-connect-fork"'))
  assert.ok(renamed.includes('https://github.com/WayneFerdon/dsh-im-connect/issues'))
  assert.ok(!renamed.includes('https://github.com/MichengAI/dsh-im-connect'))
  assert.equal(warnings.length, 4, '四条可选文案（设置页标签/标题）未命中只应告警')
})
