#!/usr/bin/env node
/**
 * 正式模板版本同步与打包内容永久发版门禁（纳入 packages/plugin build 与 CI publish）。
 *
 * 强制校验：
 * 1. 五套模板全部子应用（12 个）的 @fulgurjs/federation 依赖必须精确等于 packages/plugin/package.json 版本；
 * 2. 禁止任何子应用遗漏、禁止 file:/link:/workspace:/本机绝对路径依赖；
 * 3. 源模板与包内同步模板（packages/plugin/examples/templates）依赖和源码一致；
 * 4. 包内模板不得携带自指的 pnpm-lock.yaml（避免与自身 tarball SHA-512 构成密码学循环依赖，由 fulgurjs create 安装时实时校验 npm SHA-512 并生成真实锁文件）；
 * 5. 传入 --check-repo-lockfile 时额外校验仓库 examples/templates/* 的 pnpm-lock.yaml 均锁定当前版本且具备真实 sha512 integrity。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = path.resolve(packageRoot, '../..')
const checkRepoLockfile = process.argv.includes('--check-repo-lockfile')

export const OFFICIAL_TEMPLATES = [
  'vue-vue',
  'react-react',
  'vue-host-react-remote',
  'react-host-vue-remote',
  'showcase',
]

const FORBIDDEN_SPEC_RE = /^(?:file:|link:|workspace:|\/|[A-Za-z]:\\)/i

export function auditTemplateVersions({
  repoRootDir = repoRoot,
  packageRootDir = packageRoot,
  verifyRepoLockfile = false,
} = {}) {
  const errors = []
  const pluginPkg = JSON.parse(fs.readFileSync(path.join(packageRootDir, 'package.json'), 'utf8'))
  const expectedVersion = pluginPkg.version
  const sourceTemplatesRoot = path.join(repoRootDir, 'examples/templates')
  const packagedTemplatesRoot = path.join(packageRootDir, 'examples/templates')

  const subapps = []

  for (const template of OFFICIAL_TEMPLATES) {
    const srcTplDir = path.join(sourceTemplatesRoot, template)
    const pkgTplDir = path.join(packagedTemplatesRoot, template)

    if (!fs.existsSync(srcTplDir)) {
      errors.push(`[source] 缺少模板目录：${template}`)
      continue
    }
    if (!fs.existsSync(pkgTplDir)) {
      errors.push(`[packaged] 缺少同步模板目录：${template}（请先执行 sync-package-examples.mjs）`)
      continue
    }

    // 规则 4：包内模板不得携带自指 pnpm-lock.yaml
    if (fs.existsSync(path.join(pkgTplDir, 'pnpm-lock.yaml'))) {
      errors.push(`[packaged] ${template} 含有自指 pnpm-lock.yaml，会导致 npm tarball SHA-512 循环依赖`)
    }

    const devCfgPath = path.join(srcTplDir, 'scripts/dev.config.json')
    if (!fs.existsSync(devCfgPath)) {
      errors.push(`[source] ${template} 缺少 scripts/dev.config.json`)
      continue
    }
    const devCfg = JSON.parse(fs.readFileSync(devCfgPath, 'utf8'))
    const apps = devCfg.apps ?? []
    if (apps.length === 0) {
      errors.push(`[source] ${template} 的 dev.config.json 未声明任何子应用`)
      continue
    }

    for (const app of apps) {
      const relPkg = path.join(template, app.dir, 'package.json')
      const srcPkgPath = path.join(srcTplDir, app.dir, 'package.json')
      const pkgPkgPath = path.join(pkgTplDir, app.dir, 'package.json')

      if (!fs.existsSync(srcPkgPath)) {
        errors.push(`[source] 缺少子应用 package.json：${relPkg}`)
        continue
      }
      if (!fs.existsSync(pkgPkgPath)) {
        errors.push(`[packaged] 缺少子应用 package.json：${relPkg}`)
        continue
      }

      const srcRaw = fs.readFileSync(srcPkgPath, 'utf8')
      const pkgRaw = fs.readFileSync(pkgPkgPath, 'utf8')
      if (srcRaw !== pkgRaw) {
        errors.push(`[drift] 源模板与包内模板不一致：${relPkg}`)
      }

      const srcJson = JSON.parse(srcRaw)
      const allDeps = { ...(srcJson.dependencies || {}), ...(srcJson.devDependencies || {}) }
      const fedVer = allDeps['@fulgurjs/federation']
      subapps.push({ template, app: app.dir, version: fedVer || null })

      if (!fedVer) {
        errors.push(`[missing-dep] ${relPkg} 未声明 @fulgurjs/federation 依赖`)
      } else if (fedVer !== expectedVersion) {
        errors.push(`[version-mismatch] ${relPkg} 依赖版本为 ${fedVer}，必须同步为 ${expectedVersion}`)
      }

      for (const [depName, spec] of Object.entries(allDeps)) {
        if (typeof spec === 'string' && FORBIDDEN_SPEC_RE.test(spec.trim())) {
          errors.push(`[forbidden-dep] ${relPkg} 的 ${depName} 使用了禁止的本地/协议依赖：${spec}`)
        }
      }
    }

    // 可选：发布后校验仓库根锁文件是否锁定目标版本且含真实 sha512 integrity
    if (verifyRepoLockfile) {
      const lockPath = path.join(srcTplDir, 'pnpm-lock.yaml')
      if (!fs.existsSync(lockPath)) {
        errors.push(`[repo-lock] ${template} 缺少仓库 pnpm-lock.yaml`)
      } else {
        const lockContent = fs.readFileSync(lockPath, 'utf8')
        const pkgKey = `'@fulgurjs/federation@${expectedVersion}':`
        if (!lockContent.includes(pkgKey)) {
          errors.push(`[repo-lock] ${template}/pnpm-lock.yaml 未锁定 @fulgurjs/federation@${expectedVersion}`)
        } else {
          const idx = lockContent.indexOf(pkgKey)
          const block = lockContent.slice(idx, idx + 320)
          if (!/resolution:\s*\{integrity:\s*sha512-[A-Za-z0-9+/=]{40,}\}/.test(block)) {
            errors.push(`[repo-lock] ${template}/pnpm-lock.yaml 中 @fulgurjs/federation@${expectedVersion} 缺少有效 sha512 integrity`)
          }
        }
        if (/(?:\b(?:file|link|workspace):|\/Users\/|\/private\/tmp\/)/i.test(lockContent)) {
          errors.push(`[repo-lock] ${template}/pnpm-lock.yaml 含有禁止的本地/协议路径`)
        }
      }
    }
  }

  return { ok: errors.length === 0, expectedVersion, subappCount: subapps.length, subapps, errors }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirectRun) {
  const result = auditTemplateVersions({ verifyRepoLockfile: checkRepoLockfile })
  if (!result.ok) {
    console.error(`[check-template-versions] 门禁失败（目标版本 ${result.expectedVersion}）：\n` + result.errors.map((e) => `  - ${e}`).join('\n'))
    process.exit(1)
  }
  console.log(`[check-template-versions] 门禁通过：5 套模板 ${result.subappCount} 个子应用全部同步至 ${result.expectedVersion}（零旧版、零本地依赖、零自指锁文件）。`)
}
