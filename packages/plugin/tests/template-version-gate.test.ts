import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { auditTemplateVersions, OFFICIAL_TEMPLATES } from '../scripts/check-template-versions.mjs'
import { createProject, installCommandText } from '../src/create'

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = path.resolve(pkgRoot, '../..')

function cloneMiniEnv(version = '6.17.2') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-tpl-gate-'))
  const fakePkgRoot = path.join(tmp, 'packages/plugin')
  fs.mkdirSync(fakePkgRoot, { recursive: true })
  fs.writeFileSync(path.join(fakePkgRoot, 'package.json'), JSON.stringify({ name: '@fulgurjs/federation', version }))

  for (const tpl of OFFICIAL_TEMPLATES) {
    for (const base of [path.join(tmp, 'examples/templates', tpl), path.join(fakePkgRoot, 'examples/templates', tpl)]) {
      fs.mkdirSync(path.join(base, 'scripts'), { recursive: true })
      fs.mkdirSync(path.join(base, 'host'), { recursive: true })
      fs.writeFileSync(path.join(base, 'package.json'), JSON.stringify({ name: tpl, private: true }))
      fs.writeFileSync(path.join(base, 'pnpm-workspace.yaml'), 'packages:\n  - host\n')
      fs.writeFileSync(path.join(base, 'scripts/dev.mjs'), '// dev\n')
      fs.writeFileSync(path.join(base, 'scripts/dev.config.json'), JSON.stringify({ apps: [{ name: 'host', dir: 'host', port: 5100, host: true }] }))
      fs.writeFileSync(path.join(base, 'host/package.json'), JSON.stringify({ name: 'host', dependencies: { '@fulgurjs/federation': version } }, null, 2) + '\n')
    }
  }
  return { tmp, fakePkgRoot }
}

describe('正式模板版本同步与发版永久门禁', () => {
  it('真实仓库 5 套模板 12 个子应用全部精确同步至当前 packages/plugin 版本', () => {
    const res = auditTemplateVersions({ repoRootDir: repoRoot, packageRootDir: pkgRoot, verifyRepoLockfile: false })
    expect(res.errors).toEqual([])
    expect(res.ok).toBe(true)
    expect(res.subappCount).toBe(12)
  })

  it('反例：任一模板仍引用旧版本时拒绝发布', () => {
    const { tmp, fakePkgRoot } = cloneMiniEnv('6.17.2')
    try {
      const stalePkg = JSON.stringify({ name: 'host', dependencies: { '@fulgurjs/federation': '6.16.26' } }, null, 2) + '\n'
      fs.writeFileSync(path.join(tmp, 'examples/templates/vue-vue/host/package.json'), stalePkg)
      fs.writeFileSync(path.join(fakePkgRoot, 'examples/templates/vue-vue/host/package.json'), stalePkg)
      const res = auditTemplateVersions({ repoRootDir: tmp, packageRootDir: fakePkgRoot })
      expect(res.ok).toBe(false)
      expect(res.errors.some((e) => e.includes('[version-mismatch]') && e.includes('6.16.26'))).toBe(true)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('反例：存在 file:/link:/workspace: 本地依赖时拒绝发布', () => {
    const { tmp, fakePkgRoot } = cloneMiniEnv('6.17.2')
    try {
      const localPkg = JSON.stringify({ name: 'host', dependencies: { '@fulgurjs/federation': '6.17.2', foo: 'file:../foo' } }, null, 2) + '\n'
      fs.writeFileSync(path.join(tmp, 'examples/templates/react-react/host/package.json'), localPkg)
      fs.writeFileSync(path.join(fakePkgRoot, 'examples/templates/react-react/host/package.json'), localPkg)
      const res = auditTemplateVersions({ repoRootDir: tmp, packageRootDir: fakePkgRoot })
      expect(res.ok).toBe(false)
      expect(res.errors.some((e) => e.includes('[forbidden-dep]') && e.includes('file:'))).toBe(true)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('反例：源模板与包内同步模板不一致时拒绝发布', () => {
    const { tmp, fakePkgRoot } = cloneMiniEnv('6.17.2')
    try {
      fs.writeFileSync(path.join(fakePkgRoot, 'examples/templates/showcase/host/package.json'), '{"name":"host","dependencies":{"@fulgurjs/federation":"6.17.1"}}\n')
      const res = auditTemplateVersions({ repoRootDir: tmp, packageRootDir: fakePkgRoot })
      expect(res.ok).toBe(false)
      expect(res.errors.some((e) => e.includes('[drift]'))).toBe(true)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('反例：包内模板携带自指 pnpm-lock.yaml 时拒绝发布', () => {
    const { tmp, fakePkgRoot } = cloneMiniEnv('6.17.2')
    try {
      fs.writeFileSync(path.join(fakePkgRoot, 'examples/templates/vue-vue/pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
      const res = auditTemplateVersions({ repoRootDir: tmp, packageRootDir: fakePkgRoot })
      expect(res.ok).toBe(false)
      expect(res.errors.some((e) => e.includes('自指 pnpm-lock.yaml'))).toBe(true)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('CLI create 使用无自指锁文件的包内模板可正常创建并提示 pnpm install', async () => {
    const { tmp, fakePkgRoot } = cloneMiniEnv('6.17.2')
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-create-nolock-'))
    try {
      const logs: string[] = []
      const res = await createProject(
        { template: 'vue-vue', dir: 'app', install: false, templatesRoot: path.join(fakePkgRoot, 'examples/templates'), cwd },
        { log: (m) => logs.push(m), out: (m) => logs.push(m), error: (m) => logs.push(m), prompt: async () => '', install: async () => 0 },
      )
      expect(res.pluginVersion).toBe('6.17.2')
      expect(installCommandText(res.target)).toBe('pnpm install')
      expect(logs.join('\n')).toContain('pnpm install')
      expect(logs.join('\n')).not.toContain('--frozen-lockfile')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })
})
