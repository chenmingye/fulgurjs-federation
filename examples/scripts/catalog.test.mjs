import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { appLocation, loadScenarios, runCommand, ensureInstalled } from './lib.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

test('干净检出所需的工程与锁文件完整，校验不依赖调用目录', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fulgurjs-catalog-'))
  try {
    const output = execFileSync(process.execPath, [path.join(root, 'examples/scripts/check-catalog.mjs')], { cwd: dir, encoding: 'utf8' })
    assert.match(output, /场景目录核对通过/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('模板宿主与远程在同一 workspace 安装；Jeecg 保留 pnpm，功能演示保留 npm', () => {
  const scenarios = loadScenarios()
  const basic = scenarios.find((scenario) => scenario.id === 'vue-basic')
  assert.equal(appLocation(basic.apps[0]).installDir, appLocation(basic.apps[1]).installDir)
  assert.equal(appLocation(basic.apps[0]).packageManager, 'pnpm')
  assert.equal(appLocation(scenarios.find((scenario) => scenario.id === 'shared-runtime').apps[0]).packageManager, 'npm')
  assert.equal(appLocation(scenarios.find((scenario) => scenario.id === 'jeecg').apps.find((app) => app.name === 'jeecg-a')).packageManager, 'pnpm')
})

test('失败命令必须拒绝，不能用安装残留继续启动', async () => {
  await assert.rejects(runCommand(process.execPath, ['-e', 'process.exit(7)'], root, () => {}), /退出码 7/)
  await assert.rejects(runCommand('__fulgurjs_missing_command__', [], root, () => {}), { code: 'ENOENT' })
})

test('无 package.json 的演示数据服务不执行包安装', async () => {
  const app = loadScenarios().find((scenario) => scenario.id === 'jeecg').apps.find((item) => item.role === 'service')
  const messages = []
  await ensureInstalled(app, (message) => messages.push(message))
  assert.deepEqual(messages, [])
})


test('npm 示例同步只收录完整模板，不收录大型集成、门户、自指锁文件或依赖缓存', () => {
  execFileSync(process.execPath, [path.join(root, 'packages/plugin/scripts/sync-package-examples.mjs')], { cwd: root })
  const output = path.join(root, 'packages/plugin/examples')
  assert.deepEqual(readdirSync(output).sort(), ['README.md', 'templates'])
  for (const template of ['vue-vue', 'react-react', 'vue-host-react-remote', 'react-host-vue-remote', 'showcase']) {
    // 仓库模板保留 pnpm-lock.yaml；npm 包内置模板刻意排除自指 pnpm-lock.yaml，避免 SHA-512 循环依赖
    assert.ok(existsSync(path.join(root, 'examples/templates', template, 'pnpm-lock.yaml')), `仓库 ${template} 缺 pnpm-lock.yaml`)
    assert.ok(!existsSync(path.join(output, 'templates', template, 'pnpm-lock.yaml')), `包内 ${template} 不应携带自指 pnpm-lock.yaml`)
    // create/dev 依赖的模板资产：统一启动器副本 + 启动清单必须随包附带
    assert.ok(existsSync(path.join(output, 'templates', template, 'scripts', 'dev.mjs')), `${template} 缺 scripts/dev.mjs`)
    assert.ok(existsSync(path.join(output, 'templates', template, 'scripts', 'dev.config.json')), `${template} 缺 scripts/dev.config.json`)
  }
  const inspect = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      assert.ok(!['node_modules', 'dist', '.vite'].includes(entry.name), `包内缓存：${entry.name}`)
      if (entry.isDirectory()) inspect(path.join(directory, entry.name))
    }
  }
  inspect(output)
})


test('模板整目录独立复制后，Markdown 相对链接不越出模板且目标存在', () => {
  const templates = path.join(root, 'examples/templates')
  for (const name of ['vue-vue', 'react-react', 'vue-host-react-remote', 'react-host-vue-remote', 'showcase']) {
    const group = path.join(templates, name)
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (['node_modules', 'dist', '.vite', '.run'].includes(entry.name)) continue
        const file = path.join(dir, entry.name)
        if (entry.isDirectory()) { walk(file); continue }
        if (!file.endsWith('.md')) continue
        for (const match of readFileSync(file, 'utf8').matchAll(/\]\(([^\s)]+)\)/g)) {
          const link = match[1]
          if (/^(?:https?:|mailto:|#)/.test(link)) continue
          const target = path.resolve(path.dirname(file), link.split('#')[0])
          assert.ok(target === group || target.startsWith(group + path.sep), `${file}: 链接越出独立模板 ${link}`)
          assert.ok(existsSync(target), `${file}: 链接目标不存在 ${link}`)
        }
      }
    }
    walk(group)
  }
})
