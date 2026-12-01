/**
 * 宿主类型同步引擎测试（注入 fetch；真实临时目录 IO）。
 * 覆盖：完整同步/unchanged/stale/absent/校验拒绝（摘要、越界、超限）/原子切换/
 * 孤儿清理/metadata 账本/并发取消边界。
 */
import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { getEventListeners } from 'node:events'
import { syncRemoteTypes, removeGeneratedTypes, manifestUrlFromEntry, readMetadata, startRemoteTypesSyncLoop } from '../src/dts-sync'
import { createDevTypesServer } from '../src/dts-serve'
import { runTypesCommand } from '../src/dts-cli'
import type { NormalizedOptions } from '../src/options'
import { TYPES_SCHEMA_VERSION } from '../src/dts-shared'

let tmp = ''
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-sync-'))
})
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

const sha = (t: string) => crypto.createHash('sha256').update(t, 'utf8').digest('hex')

function makeBundle(exposes: Record<string, string>, extra: Record<string, string> = {}) {
  const files: Record<string, string> = { ...extra }
  for (const [name, content] of Object.entries(exposes)) {
    files[`files/${name}.d.ts`] = content
  }
  const manifest = {
    schemaVersion: TYPES_SCHEMA_VERSION,
    name: 'provider',
    devServer: true,
    base: '/',
    entry: '/@fulgurjs-entry.js',
    types: { schemaVersion: 1, index: './@fulgurjs-types/index.json', revision: 'a1b2c3d4e5f60718' },
    exposes: Object.keys(exposes).map((n) => ({ name: `./${n}`, src: `./src/${n}.ts`, file: `/src/${n}.ts` })),
    shared: [],
    ...extra.manifestOverride,
  }
  const index = {
    schemaVersion: 1,
    generator: '@fulgurjs/federation',
    pluginVersion: '6.5.0',
    revision: 'a1b2c3d4e5f60718',
    exposes: Object.fromEntries(Object.keys(exposes).map((n) => [`./${n}`, { declaration: `files/${n}.d.ts` }])),
    externals: [],
    files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, sha(v)])),
  }
  return { manifest, index, files }
}

/** 注入 fetch：按 URL 后缀路由（manifest / index / bundle 文件），可注入故障 */
function fetchRouter(bundle: { manifest: unknown; index: unknown; files: Record<string, string> }, opts: { failIndex?: boolean; failFile?: string; tamper?: string } = {}) {
  return {
    json: async (url: string) => {
      if (url.includes('@fulgurjs-manifest.json')) return bundle.manifest
      if (url.includes('@fulgurjs-types/index.json')) {
        if (opts.failIndex) throw new Error('network down')
        return bundle.index
      }
      throw new Error(`unexpected json url ${url}`)
    },
    text: async (url: string) => {
      const rel = decodeURIComponent(url.split('/@fulgurjs-types/')[1] ?? '')
      if (opts.failFile && rel === opts.failFile) throw new Error('network down on file')
      const content = bundle.files[rel]
      if (content === undefined) throw new Error(`404 ${rel}`)
      if (opts.tamper && rel === opts.tamper) return content + ' '
      return content
    },
  }
}

const typesRoot = () => path.join(tmp, 'types')
const manifestUrl = 'http://remote.test/@fulgurjs-manifest.json'

describe('syncRemoteTypes', () => {

  it('完整同步：externals 含 *.vue 时 modules.d.ts 注入 SFC 通配声明（ISS-14 回归）', async () => {
    const bundle = makeBundle({ widget: 'export declare const w: number\n' })
    bundle.index.externals = ['*.vue', 'vue']
    const f = fetchRouter(bundle)
    const result = await syncRemoteTypes({ alias: 'wild', manifestUrl, typesRoot: typesRoot(), source: 'dev-entry', fetchJsonImpl: f.json, fetchTextImpl: f.text })
    expect(result.status).toBe('synced')
    const mod = fs.readFileSync(path.join(typesRoot(), 'wild/modules.d.ts'), 'utf8')
    expect(mod, 'modules.d.ts 应含注入的 SFC 通配声明').toContain("declare module '*.vue'")
  })

  it('完整同步：写入 modules/registry/metadata；revision 与来源入账本', async () => {
    const bundle = makeBundle({ math: 'export declare function sum(a: number, b: number): number\n' })
    const f = fetchRouter(bundle)
    const r = await syncRemoteTypes({ alias: 'lowcode', manifestUrl, typesRoot: typesRoot(), source: 'dev-entry', fetchJsonImpl: f.json, fetchTextImpl: f.text })
    expect(r.status).toBe('synced')
    const dir = path.join(typesRoot(), 'lowcode')
    expect(fs.existsSync(path.join(dir, 'modules.d.ts'))).toBe(true)
    expect(fs.existsSync(path.join(dir, 'registry.d.ts'))).toBe(true)
    const meta = readMetadata(dir)
    expect(meta?.revision).toBe('a1b2c3d4e5f60718')
    expect(meta?.files.sort()).toEqual(['modules.d.ts', 'registry.d.ts'].sort())
    expect((fs.readFileSync(path.join(dir, 'modules.d.ts'), 'utf8'))).toContain('declare module "lowcode/math"')
  })

  it('同 revision 重跑 → unchanged（不重写文件）', async () => {
    const bundle = makeBundle({ math: 'export declare function sum(a: number, b: number): number\n' })
    const f = fetchRouter(bundle)
    const first = await syncRemoteTypes({ alias: 'idem', manifestUrl, typesRoot: typesRoot(), source: 's', fetchJsonImpl: f.json, fetchTextImpl: f.text })
    expect(first.status).toBe('synced')
    const marker = path.join(typesRoot(), 'idem', 'modules.d.ts')
    const before = fs.statSync(marker).mtimeMs
    await new Promise((r2) => setTimeout(r2, 12))
    const second = await syncRemoteTypes({ alias: 'idem', manifestUrl, typesRoot: typesRoot(), source: 's', fetchJsonImpl: f.json, fetchTextImpl: f.text })
    expect(second.status).toBe('unchanged')
    expect(fs.statSync(marker).mtimeMs).toBe(before)
  })

  it('宿主声明格式变更时，同远程 revision 仍重新生成', async () => {
    const bundle = makeBundle({ math: 'declare const value: number; export default value;\n' })
    const f = fetchRouter(bundle)
    const input = { alias: 'format', manifestUrl, typesRoot: typesRoot(), source: 's', fetchJsonImpl: f.json, fetchTextImpl: f.text }
    await syncRemoteTypes(input)
    const dir = path.join(typesRoot(), 'format')
    const metadata = readMetadata(dir)!
    delete metadata.ambientFormat
    fs.writeFileSync(path.join(dir, 'metadata.json'), JSON.stringify(metadata))
    fs.writeFileSync(path.join(dir, 'modules.d.ts'), 'stale declaration')
    expect((await syncRemoteTypes(input)).status).toBe('synced')
    expect(fs.readFileSync(path.join(dir, 'modules.d.ts'), 'utf8')).toContain('const value: number')
    expect((await syncRemoteTypes(input)).status).toBe('unchanged')
  })
  it('提供方启动编译中保留已有声明，未同步过的工程不冒充成功', async () => {
    const bundle = makeBundle({ math: 'export declare const value: number\n' })
    const f = fetchRouter(bundle)
    const input = { alias: 'pending', manifestUrl, typesRoot: typesRoot(), source: 's', fetchJsonImpl: f.json, fetchTextImpl: f.text }
    await syncRemoteTypes(input)
    const before = fs.readFileSync(path.join(typesRoot(), 'pending', 'modules.d.ts'), 'utf8')
    const pending = async () => ({ ...bundle.manifest, types: undefined, typesPending: true })
    const result = await syncRemoteTypes({ ...input, fetchJsonImpl: pending })
    expect(result.status).toBe('stale')
    expect(fs.readFileSync(path.join(typesRoot(), 'pending', 'modules.d.ts'), 'utf8')).toBe(before)
    expect((await syncRemoteTypes({ ...input, alias: 'new-pending', fetchJsonImpl: pending })).status).toBe('failed')
    expect((await syncRemoteTypes(input)).status).toBe('unchanged')
  })

  it('manifest 无 types → absent（本地已有则清理账本内文件，用户文件保留）', async () => {
    const bundle = makeBundle({ math: 'export const x = 1\n' })
    const f = fetchRouter(bundle)
    await syncRemoteTypes({ alias: 'gone', manifestUrl, typesRoot: typesRoot(), source: 's', fetchJsonImpl: f.json, fetchTextImpl: f.text })
    const dir = path.join(typesRoot(), 'gone')
    expect(fs.existsSync(dir)).toBe(true)
    // 用户在同目录放了自己的文件
    fs.writeFileSync(path.join(dir, 'user-defined.d.ts'), 'declare module "user/thing" {}\n')
    const noTypes = JSON.parse(JSON.stringify(bundle.manifest)) as Record<string, unknown>
    delete noTypes.types
    const f2 = fetchRouter({ ...bundle, manifest: noTypes })
    const r = await syncRemoteTypes({ alias: 'gone', manifestUrl, typesRoot: typesRoot(), source: 's', fetchJsonImpl: f2.json, fetchTextImpl: f2.text })
    expect(r.status).toBe('absent')
    // 插件自有文件被清；用户文件保留
    expect(fs.existsSync(path.join(dir, 'modules.d.ts'))).toBe(false)
    expect(fs.existsSync(path.join(dir, 'user-defined.d.ts'))).toBe(true)
    expect(fs.existsSync(path.join(dir, 'metadata.json'))).toBe(false)
  })

  it('清单变化但文件下载失败 → stale（上一代完整保留，不落半套）', async () => {
    const bundle = makeBundle({ math: 'export declare const v1: 1\n' })
    const f = fetchRouter(bundle)
    await syncRemoteTypes({ alias: 'stale', manifestUrl, typesRoot: typesRoot(), source: 's', fetchJsonImpl: f.json, fetchTextImpl: f.text })
    // 远程更新 revision，但文件网络失败
    const bundle2 = makeBundle({ math: 'export declare const v2: 2\n' })
    bundle2.index.revision = 'b1b2c3d4e5f60718'
    bundle2.manifest = { ...(bundle2.manifest as Record<string, unknown>), types: { schemaVersion: 1, index: './@fulgurjs-types/index.json', revision: 'b1b2c3d4e5f60718' } }
    const fFail = fetchRouter(bundle2, { failFile: 'files/math.d.ts' })
    const r = await syncRemoteTypes({ alias: 'stale', manifestUrl, typesRoot: typesRoot(), source: 's', fetchJsonImpl: fFail.json, fetchTextImpl: fFail.text })
    expect(r.status).toBe('stale')
    expect(r.message).toContain('b1b2')
    // 上一代内容仍在（v1 声明完整，非半套）
    expect(fs.readFileSync(path.join(typesRoot(), 'stale', 'modules.d.ts'), 'utf8')).toContain('v1')
    const meta = readMetadata(path.join(typesRoot(), 'stale'))
    expect(meta?.revision).toBe('a1b2c3d4e5f60718')
  })

  it('摘要不符 → failed（拒绝更新）', async () => {
    const bundle = makeBundle({ math: 'export const x = 1\n' })
    const f = fetchRouter(bundle, { tamper: 'files/math.d.ts' })
    const r = await syncRemoteTypes({ alias: 'tamper', manifestUrl, typesRoot: typesRoot(), source: 's', fetchJsonImpl: f.json, fetchTextImpl: f.text })
    expect(r.status).toBe('failed')
    expect(r.message).toContain('摘要不符')
    expect(r.message).toContain('TYP-003')
    expect(fs.existsSync(path.join(typesRoot(), 'tamper'))).toBe(false)
  })

  it('manifest 与类型清单 revision 不同 → TYP-003 拒绝，保持上一代后可恢复', async () => {
    const bundle = makeBundle({ math: 'export declare const value: 1\n' })
    const valid = fetchRouter(bundle)
    const input = { alias: 'revision-boundary', manifestUrl, typesRoot: typesRoot(), source: 's' }
    await syncRemoteTypes({ ...input, fetchJsonImpl: valid.json, fetchTextImpl: valid.text })
    const changed = { ...bundle, manifest: { ...bundle.manifest, types: { ...bundle.manifest.types, revision: 'b1b2c3d4e5f60718' } } }
    const mismatched = fetchRouter(changed)
    const result = await syncRemoteTypes({ ...input, fetchJsonImpl: mismatched.json, fetchTextImpl: mismatched.text })
    expect(result.status).toBe('failed')
    expect(result.message).toMatch(/TYP-003[\s\S]*revision/)
    expect(readMetadata(path.join(input.typesRoot, input.alias))?.revision).toBe('a1b2c3d4e5f60718')
    const recovered = fetchRouter({ ...changed, index: { ...bundle.index, revision: 'b1b2c3d4e5f60718' } })
    expect((await syncRemoteTypes({ ...input, fetchJsonImpl: recovered.json, fetchTextImpl: recovered.text })).status).toBe('synced')
  })

  it.each(['index', 'file'])('首次声明%s下载失败 → failed/TYP-002，不冒称存在上一代', async stage => {
    const bundle = makeBundle({ math: 'export declare const value: 1\n' })
    const fail = fetchRouter(bundle, stage === 'index' ? { failIndex: true } : { failFile: 'files/math.d.ts' })
    const result = await syncRemoteTypes({ alias: `first-${stage}`, manifestUrl, typesRoot: typesRoot(), source: 's', fetchJsonImpl: fail.json, fetchTextImpl: fail.text })
    expect(result.status).toBe('failed')
    expect(result.message).toContain('TYP-002')
    expect(result.message).toContain('尚无本地声明')
  })

  it('清单含越界路径 → failed（拒绝下载）', async () => {
    const bundle = makeBundle({ math: 'export const x = 1\n' })
    const evil = { ...bundle.index, files: { '../escape.d.ts': 'a'.repeat(64), ...bundle.index.files } }
    const f = fetchRouter({ ...bundle, index: evil })
    const r = await syncRemoteTypes({ alias: 'evil', manifestUrl, typesRoot: typesRoot(), source: 's', fetchJsonImpl: f.json, fetchTextImpl: f.text })
    expect(r.status).toBe('failed')
    expect(r.message).toContain('不安全')
  })

  it('manifest 获取失败 → failed（无本地时明确说明）', async () => {
    const f = {
      json: async () => { throw new Error('ECONNREFUSED') },
      text: async () => { throw new Error('unreachable') },
    }
    const r = await syncRemoteTypes({ alias: 'down', manifestUrl, typesRoot: typesRoot(), source: 's', fetchJsonImpl: f.json as never, fetchTextImpl: f.text as never })
    expect(r.status).toBe('failed')
    expect(r.message).toContain('尚无本地声明')
    expect(r.message).toContain('TYP-002')
  })

  it('未提供声明时返回 TYP-004，启用声明后同一消费方自动恢复', async () => {
    const bundle = makeBundle({ math: 'export declare const ready: true\n' })
    const noTypes = { ...bundle.manifest, types: undefined }
    const absent = fetchRouter({ ...bundle, manifest: noTypes })
    const input = { alias: 'types-restored', manifestUrl, typesRoot: typesRoot(), source: 's' }
    const result = await syncRemoteTypes({ ...input, fetchJsonImpl: absent.json, fetchTextImpl: absent.text })
    expect(result.status).toBe('absent')
    expect(result.message).toContain('TYP-004')
    const enabled = fetchRouter(bundle)
    expect((await syncRemoteTypes({ ...input, fetchJsonImpl: enabled.json, fetchTextImpl: enabled.text })).status).toBe('synced')
    expect(fs.readFileSync(path.join(input.typesRoot, input.alias, 'modules.d.ts'), 'utf8')).toContain('ready')
  })

  it('removeGeneratedTypes 只清账本内文件；无账本不动', () => {
    const dir = path.join(typesRoot(), 'owned')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'modules.d.ts'), 'x')
    fs.writeFileSync(path.join(dir, 'user.d.ts'), 'y')
    fs.writeFileSync(path.join(dir, 'metadata.json'), JSON.stringify({
      generator: '@fulgurjs/federation', alias: 'owned', source: 's', revision: 'r',
      files: ['modules.d.ts'], externals: [], syncedAt: 1,
    }))
    expect(removeGeneratedTypes(typesRoot(), 'owned')).toBe(true)
    expect(fs.existsSync(path.join(dir, 'modules.d.ts'))).toBe(false)
    expect(fs.existsSync(path.join(dir, 'user.d.ts'))).toBe(true)
    // 无账本：不动
    const dir2 = path.join(typesRoot(), 'not-owned')
    fs.mkdirSync(dir2, { recursive: true })
    fs.writeFileSync(path.join(dir2, 'anything.d.ts'), 'x')
    expect(removeGeneratedTypes(typesRoot(), 'not-owned')).toBe(false)
    expect(fs.existsSync(path.join(dir2, 'anything.d.ts'))).toBe(true)
  })

  it('上游具名类型迟到：同步后自动恢复本地声明生成，同代次轮询不反复生成', async () => {
    const root = path.join(tmp, 'late-public-contract')
    const output = path.join(root, 'src/fulgurjs/types')
    fs.mkdirSync(path.join(root, 'src'), { recursive: true })
    fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true })
    fs.symlinkSync(path.resolve(__dirname, '../node_modules/typescript'), path.join(root, 'node_modules/typescript'), 'dir')
    fs.writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: {
      target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true, skipLibCheck: true, types: [],
    }, include: ['src'] }))
    fs.writeFileSync(path.join(root, 'src/entry.ts'), `import type { Contract } from 'upstream/contract';
export interface Result { value: Contract }`)
    const warnings: string[] = []
    const messages: string[] = []
    const provider = createDevTypesServer({ root, exposes: [{ name: './result', import: './src/entry.ts' }], pluginVersion: 'test' } as NormalizedOptions,
      { warn: message => warnings.push(message), log: message => messages.push(message) })
    let stop: (() => void) | undefined
    let notifications = 0
    let manifestRequests = 0
    const bundle = makeBundle({ contract: 'export interface Contract { readonly id: string }\n' })
    const router = fetchRouter(bundle)
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input)
      if (url.includes('@fulgurjs-manifest.json')) manifestRequests++
      const isJson = url.endsWith('.json')
      return new Response(isJson ? JSON.stringify(await router.json(url)) : await router.text(url), { status: 200 })
    })
    try {
      await vi.waitFor(() => expect(warnings.join('\n')).toContain('upstream/contract'), { timeout: 10000 })
      expect(provider.revision()).toBeNull()
      stop = startRemoteTypesSyncLoop({ root, typesRoot: output,
        remotes: [{ key: 'upstream', devEntry: 'http://remote.test/@fulgurjs-entry.js' }], pollMs: 20,
        log: () => {}, warn: () => {}, onSynced: () => { notifications++; provider.invalidate() },
      })
      await vi.waitFor(() => expect(provider.revision(), warnings.join('\n')+'\n'+messages.join('\n')).not.toBeNull(), { timeout: 5000 })
      expect(provider.servePath('/@fulgurjs-types/files/entry.d.ts')?.body).toContain('value: Contract')
      await vi.waitFor(() => expect(manifestRequests).toBeGreaterThanOrEqual(3))
      expect(notifications).toBe(1)
      expect(messages.filter(message => message.includes('类型资源已生成'))).toHaveLength(1)
      // 实际新代次会再次通知；失败/陈旧状态不触发重新编译。
      bundle.index.revision = 'b1b2c3d4e5f60718'
      bundle.manifest.types.revision = bundle.index.revision
      await vi.waitFor(() => expect(notifications).toBe(2), { timeout: 5000 })
      await vi.waitFor(() => expect(provider.isGenerating()).toBe(false), { timeout: 10000 })
      const snapshot = notifications
      fetchMock.mockImplementation(async () => { throw new Error('受控断网') })
      await new Promise(resolve => setTimeout(resolve, 70))
      expect(notifications).toBe(snapshot)
      stop()
      const afterStop = notifications
      await new Promise(resolve => setTimeout(resolve, 70))
      expect(notifications).toBe(afterStop)
    } finally {
      stop?.()
      provider.dispose()
      fetchMock.mockRestore()
    }
  }, 15000)

  it('manifestUrlFromEntry：dev 入口换 manifest 端点；prod 入口取同目录', () => {
    expect(manifestUrlFromEntry('http://h:5101/base/@fulgurjs-entry.js')).toBe('http://h:5101/base/@fulgurjs-manifest.json')
    expect(manifestUrlFromEntry('http://h/remote-a/fulgurjs-remoteEntry.js')).toBe('http://h/remote-a/fulgurjs-manifest.json')
    expect(manifestUrlFromEntry('not a url')).toBe(null)
  })
})

it('同步半成品和备份放在src之外，切换完成前不污染源目录扫描',async()=>{
  const bundle=makeBundle({widget:'export declare const value:number'});const fetch=fetchRouter(bundle)
  const root=path.join(tmp,'outside-src');const output=path.join(root,'src/fulgurjs/types'),stagingRoot=path.join(root,'node_modules/.cache/fulgurjs/types/sync')
  const rename=fs.renameSync;const moves:Array<[string,string]>=[]
  const spy=vi.spyOn(fs,'renameSync').mockImplementation((from,to)=>{moves.push([String(from),String(to)]);if(String(from).includes('.fg-staging-')){expect(String(from).startsWith(stagingRoot)).toBe(true);expect(fs.readdirSync(output).filter(name=>name.startsWith('.fg-'))).toEqual([])}return rename(from,to)})
  try{expect((await syncRemoteTypes({alias:'remote',manifestUrl,typesRoot:output,stagingRoot,source:'dev',fetchJsonImpl:fetch.json,fetchTextImpl:fetch.text})).status).toBe('synced');expect(moves.length).toBeGreaterThan(0);expect(readMetadata(path.join(output,'remote'))?.revision).toBe(bundle.index.revision)}finally{spy.mockRestore()}
})

it('临时缓存不可写与跨卷切换均回退同目录原子更新，真实写失败保留完整旧声明',async()=>{
  const root=path.join(tmp,'stage-fallback');const output=path.join(root,'src/fulgurjs/types'),cache=path.join(root,'cache');fs.mkdirSync(root,{recursive:true});fs.writeFileSync(cache,'not a directory')
  const bundle=makeBundle({widget:'export declare const value:number'}),fetch=fetchRouter(bundle)
  const input={alias:'fallback',manifestUrl,typesRoot:output,stagingRoot:cache,source:'s',fetchJsonImpl:fetch.json,fetchTextImpl:fetch.text}
  expect((await syncRemoteTypes(input)).status).toBe('synced')
  const newer=makeBundle({widget:'export declare const value:string'});newer.index.revision='bbbbbbbbbbbbbbbb';(newer.manifest as any).types.revision=newer.index.revision;const next=fetchRouter(newer)
  fs.unlinkSync(cache);fs.mkdirSync(cache)
  const rename=fs.renameSync;let crossed=false
  const spy=vi.spyOn(fs,'renameSync').mockImplementation((from,to)=>{if(!crossed&&String(to).startsWith(cache)&&String(to).includes('.fg-trash-')){crossed=true;throw Object.assign(new Error('cross device'),{code:'EXDEV'})}return rename(from,to)})
  try{expect((await syncRemoteTypes({...input,fetchJsonImpl:next.json,fetchTextImpl:next.text})).status).toBe('synced');expect(crossed).toBe(true);expect(readMetadata(path.join(output,'fallback'))?.revision).toBe(newer.index.revision)}finally{spy.mockRestore()}
  const third=makeBundle({widget:'export declare const value:boolean'});third.index.revision='cccccccccccccccc';(third.manifest as any).types.revision=third.index.revision;const last=fetchRouter(third)
  const fail=vi.spyOn(fs,'renameSync').mockImplementation((from,to)=>{if(String(from).includes('.fg-staging-'))throw Object.assign(new Error('write rejected'),{code:'EACCES'});return rename(from,to)})
  try{expect((await syncRemoteTypes({...input,fetchJsonImpl:last.json,fetchTextImpl:last.text})).status).toBe('failed');expect(readMetadata(path.join(output,'fallback'))?.revision).toBe(newer.index.revision);expect(fs.readFileSync(path.join(output,'fallback/modules.d.ts'),'utf8')).toContain('value:string')}finally{fail.mockRestore()}
})

it('共享缓存不清扫另一个活跃实例的临时目录，只清理已退出进程目录',async()=>{
  const root=path.join(tmp,'active-staging'),output=path.join(root,'src/types'),stagingRoot=path.join(root,'cache');const base=path.join(stagingRoot,sha(path.resolve(output)).slice(0,12))
  const alive=path.join(base,`.fg-staging-active-${process.pid}-live`),dead=path.join(base,'.fg-staging-active-99999999-dead');fs.mkdirSync(alive,{recursive:true});fs.mkdirSync(dead);fs.writeFileSync(path.join(alive,'owner.txt'),'active')
  const bundle=makeBundle({widget:'export declare const value:number'}),fetch=fetchRouter(bundle)
  expect((await syncRemoteTypes({alias:'active',manifestUrl,typesRoot:output,stagingRoot,source:'dev',fetchJsonImpl:fetch.json,fetchTextImpl:fetch.text})).status).toBe('synced')
  expect(fs.readFileSync(path.join(alive,'owner.txt'),'utf8')).toBe('active');expect(fs.existsSync(dead)).toBe(false)
})


describe('本地消费声明的账本与实际文件一致', () => {
  it('CLI离线检查拒绝被修改的声明，显式同步能修复同revision缓存', async () => {
    const root = path.join(tmp, 'local-proof-command')
    fs.mkdirSync(path.join(root, 'src'), { recursive: true })
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'proof-consumer', type: 'module' }))
    fs.writeFileSync(path.join(root, 'fulgurjs.config.ts'), `export default {name:'proof-consumer',remotes:{peer:'http://remote.test/'}}`)
    const bundle = makeBundle({ math: 'export declare const value: string\n' })
    const fetch = fetchRouter(bundle)
    const input = { alias: 'peer', manifestUrl, typesRoot: path.join(root, 'src/fulgurjs/types'), source: 'test', fetchJsonImpl: fetch.json, fetchTextImpl: fetch.text }
    await syncRemoteTypes(input)
    expect((await runTypesCommand({ cwd: root, check: true })).exitCode).toBe(0)
    const file = path.join(input.typesRoot, 'peer/modules.d.ts')
    const original = fs.readFileSync(file, 'utf8')
    fs.appendFileSync(file, '\nexport this is invalid\n')
    const bad = await runTypesCommand({ cwd: root, check: true })
    expect(bad.exitCode).toBe(1)
    expect(bad.lines.join('\n')).toContain('TYP-003')
    expect(bad.lines.join('\n')).toContain('modules.d.ts')
    expect((await syncRemoteTypes({ ...input, verifyLocal: true })).status).toBe('synced')
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
    expect((await runTypesCommand({ cwd: root, check: true })).exitCode).toBe(0)
  })

  it('只删某个声明而保留metadata，正常开发同步也自动补齐', async () => {
    const bundle = makeBundle({ math: 'export declare const value: string\n' })
    const fetch = fetchRouter(bundle)
    const input = { alias: 'partial-delete', manifestUrl, typesRoot: typesRoot(), source: 'test', fetchJsonImpl: fetch.json, fetchTextImpl: fetch.text }
    await syncRemoteTypes(input)
    const file = path.join(input.typesRoot, input.alias, 'registry.d.ts')
    fs.unlinkSync(file)
    expect((await syncRemoteTypes(input)).status).toBe('synced')
    expect(fs.existsSync(file)).toBe(true)
  })

  it('缺少本地摘要的既有账本自动重建证明，不需手工命令', async () => {
    const bundle = makeBundle({ math: 'export declare const value: string\n' })
    const fetch = fetchRouter(bundle)
    const input = { alias: 'missing-local-proof', manifestUrl, typesRoot: typesRoot(), source: 'test', fetchJsonImpl: fetch.json, fetchTextImpl: fetch.text }
    await syncRemoteTypes(input)
    const file = path.join(input.typesRoot, input.alias, 'metadata.json')
    const metadata = JSON.parse(fs.readFileSync(file, 'utf8'))
    delete metadata.fileHashes
    fs.writeFileSync(file, JSON.stringify(metadata))
    expect((await syncRemoteTypes(input)).status).toBe('synced')
    expect(readMetadata(path.dirname(file))?.fileHashes?.['modules.d.ts']).toMatch(/^[a-f0-9]{64}$/)
  })
})


it('同步换代保留账本外的用户声明，未登记的同名文件冲突时不覆盖', async () => {
  const bundle = makeBundle({ math: 'export declare const value: string\n' })
  const fetch = fetchRouter(bundle)
  const input = { alias: 'user-files', manifestUrl, typesRoot: typesRoot(), source: 'test', fetchJsonImpl: fetch.json, fetchTextImpl: fetch.text }
  await syncRemoteTypes(input)
  const userFile = path.join(input.typesRoot, input.alias, 'custom.d.ts')
  fs.writeFileSync(userFile, 'declare const userOwned: string\n')
  bundle.manifest.types.revision = bundle.index.revision = 'b1b2c3d4e5f60718'
  expect((await syncRemoteTypes(input)).status).toBe('synced')
  expect(fs.readFileSync(userFile, 'utf8')).toBe('declare const userOwned: string\n')
  expect(readMetadata(path.dirname(userFile))?.files).not.toContain('custom.d.ts')
  const other = { ...input, alias: 'user-conflict' }
  fs.mkdirSync(path.join(other.typesRoot, other.alias))
  const conflict = path.join(other.typesRoot, other.alias, 'modules.d.ts')
  fs.writeFileSync(conflict, 'declare const manualFile: string\n')
  const rejected = await syncRemoteTypes(other)
  expect(rejected.status).toBe('failed')
  expect(rejected.message).toContain('TYP-003')
  expect(fs.readFileSync(conflict, 'utf8')).toBe('declare const manualFile: string\n')
})

it('多轮类型轮询只用一个取消监听，停止清理定时器，重启仍能同步', async () => {
  const root = path.join(tmp, 'poll-lifecycle')
  const typesRoot = path.join(root, 'types')
  const signals: AbortSignal[] = []
  const Abort = globalThis.AbortController
  vi.stubGlobal('AbortController', class extends Abort {
    constructor() { super(); signals.push(this.signal) }
  })
  vi.useFakeTimers()
  const router = fetchRouter(makeBundle({ value: 'export type Value = string\n' }))
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = String(input)
    return new Response(url.endsWith('.json') ? JSON.stringify(await router.json(url)) : await router.text(url))
  })
  const onSynced = vi.fn()
  const warn = vi.fn()
  const opts = { root, typesRoot, remotes: [{ key: 'remote', devEntry: 'http://remote.test/@fulgurjs-entry.js' }], pollMs: 10, onSynced, warn, log: vi.fn() }
  let stop: (() => void) | undefined
  try {
    stop = startRemoteTypesSyncLoop(opts)
    const signal = signals[0]
    await vi.advanceTimersByTimeAsync(180)
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('manifest')).length).toBeGreaterThan(10)
    expect(getEventListeners(signal, 'abort')).toHaveLength(1)
    expect(onSynced).toHaveBeenCalledTimes(1)
    stop()
    const fetches = fetchMock.mock.calls.length
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetchMock).toHaveBeenCalledTimes(fetches)
    expect(warn).not.toHaveBeenCalled()

    const preAborted = startRemoteTypesSyncLoop({ ...opts, signal: AbortSignal.abort() })
    expect(vi.getTimerCount()).toBe(0)
    expect(fetchMock).toHaveBeenCalledTimes(fetches)
    preAborted()

    fs.rmSync(typesRoot, { recursive: true })
    stop = startRemoteTypesSyncLoop(opts)
    await vi.advanceTimersByTimeAsync(20)
    expect(onSynced).toHaveBeenCalledTimes(2)
  } finally {
    stop?.()
    vi.useRealTimers()
    fetchMock.mockRestore()
    vi.unstubAllGlobals()
  }
})
