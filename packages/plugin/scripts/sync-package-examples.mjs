/** npm 包只附带可复制模板；大型演示与门户通过 GitHub 统一入口提供。
 *
 * 为彻底打破“包内置 pnpm-lock.yaml 需提前包含自身正式 tarball SHA-512”的密码学循环依赖：
 * - 包内模板所有子应用 package.json 均精确锁定当前发布版本；
 * - 包内不附带自指的 pnpm-lock.yaml，用户在新建目录执行 pnpm install（或 fulgurjs create --install）时
 *   由 pnpm 直接向 npm 官方 registry 校验真实 SHA-512 并生成可冻结安装的 pnpm-lock.yaml；
 * - GitHub 仓库 examples/templates/ 在正式版本发布到 npm 后立即同步真实 SHA-512 锁文件。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repositoryRoot = path.resolve(packageRoot, '../..')
const target = path.join(packageRoot, 'examples')
fs.rmSync(target, { recursive: true, force: true })
fs.mkdirSync(target, { recursive: true })
fs.cpSync(path.join(repositoryRoot, 'examples/templates'), path.join(target, 'templates'), {
  recursive: true,
  filter: (source) => {
    const name = path.basename(source)
    return !['node_modules', 'dist', '.vite', '.run', '.DS_Store', 'pnpm-lock.yaml'].includes(name) &&
      !name.endsWith('.log') &&
      !(name.startsWith('.fulgurjs-types-tsconfig-') && name.endsWith('.json'))
  },
})
fs.writeFileSync(path.join(target, 'README.md'), `# 可复制模板\n\n本 npm 包附带五个完整模板，见 [模板指南](templates/README.md)。复制整个模板目录，在模板根执行 \`pnpm install\`（自动校验 npm 官方 SHA-512 完整性并生成 \`pnpm-lock.yaml\`，后续可执行 \`pnpm install --frozen-lockfile\`），再执行 \`pnpm dev\`。\n\n功能演示、大型应用集成和展示门户见 [GitHub 统一示例入口](https://github.com/chenmingye/fulgurjs-federation/tree/master/examples)。\n`)

const templateGuide = path.join(target, 'templates/README.md')
fs.writeFileSync(templateGuide, fs.readFileSync(templateGuide, 'utf8')
  .replaceAll('(../demos/README.md)', '(https://github.com/chenmingye/fulgurjs-federation/tree/master/examples/demos)')
  .replaceAll('(../demos/)', '(https://github.com/chenmingye/fulgurjs-federation/tree/master/examples/demos)')
  .replaceAll('(../integrations/)', '(https://github.com/chenmingye/fulgurjs-federation/tree/master/examples/integrations)'))
