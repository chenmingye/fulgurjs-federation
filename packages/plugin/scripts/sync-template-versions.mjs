#!/usr/bin/env node
/**
 * 自动同步五套正式模板全部子应用的 @fulgurjs/federation 依赖版本至 packages/plugin/package.json 目标版本。
 *
 * 用法：node packages/plugin/scripts/sync-template-versions.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = path.resolve(packageRoot, '../..')
const pluginPkg = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'))
const targetVersion = pluginPkg.version

if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(targetVersion)) {
  console.error(`[sync-template-versions] 非法插件版本号：${targetVersion}`)
  process.exit(1)
}

const TEMPLATES = ['vue-vue', 'react-react', 'vue-host-react-remote', 'react-host-vue-remote', 'showcase']
let updatedCount = 0
let totalSubapps = 0

for (const template of TEMPLATES) {
  const tplDir = path.join(repoRoot, 'examples/templates', template)
  const devConfigPath = path.join(tplDir, 'scripts/dev.config.json')
  const devConfig = JSON.parse(fs.readFileSync(devConfigPath, 'utf8'))
  for (const app of devConfig.apps ?? []) {
    totalSubapps++
    const pkgPath = path.join(tplDir, app.dir, 'package.json')
    const raw = fs.readFileSync(pkgPath, 'utf8')
    const pkg = JSON.parse(raw)
    let changed = false
    for (const field of ['dependencies', 'devDependencies']) {
      if (pkg[field]?.['@fulgurjs/federation'] && pkg[field]['@fulgurjs/federation'] !== targetVersion) {
        pkg[field]['@fulgurjs/federation'] = targetVersion
        changed = true
      }
    }
    if (changed) {
      fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
      updatedCount++
      console.log(`[sync-template-versions] ${template}/${app.dir}/package.json -> ${targetVersion}`)
    }
  }
}

console.log(`[sync-template-versions] 完成：共检查 ${totalSubapps} 个模板子应用，更新 ${updatedCount} 个至 ${targetVersion}。`)
