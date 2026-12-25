/**
 * 跨平台同步发包所需的 README / CHANGELOG / 公开参考文档到 packages/plugin/。
 * 替代 build 脚本中的 cp / rm -rf / mkdir -p，保证 Windows / macOS / Linux 构建一致。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = path.resolve(pluginDir, '../..')

const filesToCopy = [
  ['README.md', 'README.md'],
  ['README.en.md', 'README.en.md'],
  ['CHANGELOG.md', 'CHANGELOG.md'],
  ['docs/zh/reference/api.md', 'docs/zh/reference/api.md'],
  ['docs/zh/reference/cli.md', 'docs/zh/reference/cli.md'],
  ['docs/zh/reference/configuration.md', 'docs/zh/reference/configuration.md'],
  ['docs/zh/reference/errors.md', 'docs/zh/reference/errors.md'],
  ['docs/zh/reference/test-coverage.md', 'docs/zh/reference/test-coverage.md'],
  ['docs/zh/reference/types.md', 'docs/zh/reference/types.md'],
  ['docs/en/reference/api.md', 'docs/en/reference/api.md'],
  ['docs/en/reference/cli.md', 'docs/en/reference/cli.md'],
  ['docs/en/reference/configuration.md', 'docs/en/reference/configuration.md'],
  ['docs/en/reference/errors.md', 'docs/en/reference/errors.md'],
  ['docs/en/reference/test-coverage.md', 'docs/en/reference/test-coverage.md'],
  ['docs/en/reference/types.md', 'docs/en/reference/types.md'],
]

fs.rmSync(path.join(pluginDir, 'docs'), { recursive: true, force: true })

for (const [srcRel, dstRel] of filesToCopy) {
  const src = path.join(repoRoot, srcRel)
  const dst = path.join(pluginDir, dstRel)
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  fs.copyFileSync(src, dst)
}
