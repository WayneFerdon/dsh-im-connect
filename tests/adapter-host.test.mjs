// 适配测试：用真实的 @deepseek-ai/cordis Context 启动插件 apply()，
// 只替换宿主服务，验证 0.2.1-rc.3 这一代宿主 API 能把这个 fork 装起来、路由挂对、
// 状态目录分开、卸载不抛。这里的 Context 与生产宿主是同一个包。
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { Config, name, apply } from '../lib/index.js'
import { API_BASE, PACKAGE_NAME } from '../lib/identity.js'

const readJson = (relative) => JSON.parse(readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8'))
const exists = (path) => import('node:fs/promises').then(fs => fs.access(path).then(() => true, () => false))

test('构建与测试用的宿主版本就是 0.2.1-rc.3 这一代', () => {
  const pkg = readJson('package.json')
  const installed = readJson('node_modules/@deepseek-ai/dsh-agent/package.json').version
  assert.equal(installed, pkg.devDependencies['@deepseek-ai/dsh-agent'], 'devDependencies 必须钉住被测宿主版本')
  assert.match(installed, /^0\.2\./, `当前适配 0.2.x；换到 0.3 时需同步 engines.dsh 与 peerDependencies`)
  assert.match(pkg.engines.dsh, /<0\.3\.0-0/, 'engines 上界要与被测宿主对齐')
})

test('插件身份是 fork 自己的，不会被上游覆盖', () => {
  assert.equal(name, PACKAGE_NAME)
  assert.notEqual(name, 'dsh-im-connect')
})

test('真实 Cordis Context 下能 apply：挂上 fork 的 API 前缀、建自己的状态目录', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'im-fork-host-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const stateDir = join(dir, 'state')
  const routes = []
  const logs = []
  const ctx = new Context()
  for (const service of ['webServer', 'credentials', 'agents', 'agentPresets', 'agentDefaultModel', 'llm', 'permissionPresets']) {
    ctx.provide(service)
  }
  ctx.set('webServer', {
    register(route) {
      routes.push(route)
      return () => { routes.splice(routes.indexOf(route), 1) }
    },
  })
  ctx.set('permissionPresets', { names: ['standard'], defaultPreset: 'standard' })
  ctx.set('agentPresets', { async mount() {} })
  ctx.set('agentDefaultModel', { currentSelection: () => ({ provider: 'p', model: 'm' }) })
  ctx.set('llm', {})
  ctx.set('agents', {})

  // apply 的返回值会被宿主丢弃，卸载走 ctx.effect 的副作用；这里只验证启动。
  apply(ctx, Config({ stateDir, notifyNonIm: false }))

  // 静态路由：在线更新；前缀路由：管理 API。
  const exact = routes.filter(route => route.kind === 'exact').map(route => route.path)
  const prefixes = routes.filter(route => route.kind === 'prefix').map(route => route.path)
  assert.deepEqual(prefixes, [API_BASE], '管理 API 必须挂在 fork 自己的前缀上')
  assert.ok(exact.includes(`/api/michengai/${PACKAGE_NAME}/update`), '更新端点也要用 fork 包名')
  assert.ok(!routes.some(route => String(route.path).includes('dsh-im-connect') && !String(route.path).includes(PACKAGE_NAME)), '不能残留上游路径')

  // 日志由异步队列追加，两行可能先后落盘：等「apply 完成」出现，而不是只等文件存在。
  const logFile = join(stateDir, 'gateway.log')
  const deadline = Date.now() + 3_000
  let log = ''
  while (Date.now() < deadline) {
    log = await readFile(logFile, 'utf8').catch(() => '')
    if (log.includes('[boot] apply 完成')) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(await exists(logFile), '启动日志应写在 fork 自己的状态目录')
  assert.match(log, /\[boot\] apply 完成/)
  assert.ok(!(await exists(join(dir, 'dsh-im-connect'))), '不得写到上游的目录名')
})
