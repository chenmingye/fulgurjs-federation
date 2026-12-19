/**
 * F05: 通用桥接路由路径解析工具（resolveBridgeRoutePath）单元测试。
 */
import { describe, expect, it } from 'vitest'
import { resolveBridgeRoutePath } from '../src/bridge-route-path'

describe('F05: resolveBridgeRoutePath', () => {
  it('按最长路径段前缀优先匹配宿主路径与独立部署路径，不误裁相似前缀', () => {
    const prefixes = ['/lowcode', '/main/lowcode']
    expect(resolveBridgeRoutePath('/main/lowcode/form/123', { prefixes })).toEqual({
      matched: true,
      matchedPrefix: '/main/lowcode',
      external: false,
      pathname: '/form/123',
      search: '',
      hash: '',
      fullPath: '/form/123',
    })
    expect(resolveBridgeRoutePath('/lowcode/form/123', { prefixes })).toEqual({
      matched: true,
      matchedPrefix: '/lowcode',
      external: false,
      pathname: '/form/123',
      search: '',
      hash: '',
      fullPath: '/form/123',
    })
    // 不误裁相似前缀 /lowcode-v2
    expect(resolveBridgeRoutePath('/lowcode-v2/form/123', { prefixes })).toEqual({
      matched: false,
      matchedPrefix: null,
      external: false,
      pathname: '/lowcode-v2/form/123',
      search: '',
      hash: '',
      fullPath: '/lowcode-v2/form/123',
    })
  })

  it('只剥离一次前缀，避免子应用自身含同名路径段时被过度裁剪', () => {
    const res = resolveBridgeRoutePath('/main/lowcode/lowcode/detail', {
      prefixes: ['/main/lowcode', '/lowcode'],
    })
    expect(res.matched).toBe(true)
    expect(res.matchedPrefix).toBe('/main/lowcode')
    expect(res.pathname).toBe('/lowcode/detail')
    expect(res.fullPath).toBe('/lowcode/detail')
  })

  it('完整保留中文编码 query、重复键与 hash', () => {
    const res = resolveBridgeRoutePath('/main/app/list?tag=a&tag=b&name=%E6%B5%8B%E8%AF%95#sec-1', {
      prefixes: ['/main/app'],
    })
    expect(res.pathname).toBe('/list')
    expect(res.search).toBe('?tag=a&tag=b&name=%E6%B5%8B%E8%AF%95')
    expect(res.hash).toBe('#sec-1')
    expect(res.fullPath).toBe('/list?tag=a&tag=b&name=%E6%B5%8B%E8%AF%95#sec-1')
  })

  it('命中前缀恰好等于根路径时归一为 /，并支持可选去尾斜杠', () => {
    expect(resolveBridgeRoutePath('/main/app', { prefixes: ['/main/app/'] }).pathname).toBe('/')
    expect(resolveBridgeRoutePath('/main/app/detail/', { prefixes: ['/main/app'], stripTrailingSlash: true }).pathname).toBe('/detail')
    expect(resolveBridgeRoutePath('/main/app/', { prefixes: ['/main/app'], stripTrailingSlash: true }).pathname).toBe('/')
  })

  it('带域名的历史完整地址受 allowedOrigins 校验，外部域名不被误裁', () => {
    const originA = 'http://localhost:5100'
    const originB = 'http://localhost:5200'
    const allowed = resolveBridgeRoutePath(`${originA}/main/sub/order/9?x=1#top`, {
      prefixes: ['/main/sub'],
      allowedOrigins: [originA],
    })
    expect(allowed.external).toBe(false)
    expect(allowed.matched).toBe(true)
    expect(allowed.fullPath).toBe('/order/9?x=1#top')

    const external = resolveBridgeRoutePath(`${originB}/main/sub/order/9?x=1`, {
      prefixes: ['/main/sub'],
      allowedOrigins: [originA],
    })
    expect(external.external).toBe(true)
    expect(external.matched).toBe(false)
    expect(external.pathname).toBe('/main/sub/order/9')
  })

  it('支持协议相对 URL（//host/path）与非法 URL 安全降级', () => {
    const allowedOrigin = 'http://localhost:8772'
    const protoRel = resolveBridgeRoutePath('//localhost:8772/main/lowcode/form/external/fillout/1991476997793333250?a=1', {
      prefixes: ['/main/lowcode', '/lowcode'],
      allowedOrigins: [allowedOrigin],
    })
    expect(protoRel.external).toBe(false)
    expect(protoRel.matched).toBe(true)
    expect(protoRel.fullPath).toBe('/form/external/fillout/1991476997793333250?a=1')

    const blockedProtoRel = resolveBridgeRoutePath('//evil.example/main/lowcode/form/1', {
      prefixes: ['/main/lowcode'],
      allowedOrigins: [allowedOrigin],
    })
    expect(blockedProtoRel.external).toBe(true)
    expect(blockedProtoRel.matched).toBe(false)

    const malformed = resolveBridgeRoutePath('http://[::1', {
      prefixes: ['/main/lowcode'],
      allowedOrigins: [allowedOrigin],
    })
    expect(malformed.external).toBe(true)
    expect(malformed.matched).toBe(false)
    expect(malformed.fullPath).toBe('/')
  })

  it('空串、相对路径及未提供前缀时安全返回', () => {
    expect(resolveBridgeRoutePath('').fullPath).toBe('/')
    expect(resolveBridgeRoutePath('detail/1?a=1').fullPath).toBe('/detail/1?a=1')
    expect(resolveBridgeRoutePath('/a/b', { prefixes: ['/', ''] }).matched).toBe(false)
  })
})
