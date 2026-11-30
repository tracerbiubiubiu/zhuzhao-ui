/**
 * TokenStorage 单测（01 §3.3）——device_id 首次生成并持久化 + AT/RT set/get/clear。
 *
 * 用 vi.resetModules() + 动态 import 拿到干净的模块态（模块内有内存缓存）。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const freshTokenStorage = async () => {
  vi.resetModules()
  return import('@/common/auth/tokenStorage')
}

describe('tokenStorage', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('device_id 首次生成并持久化，白名单字符集合规，二次读取稳定', async () => {
    const mod = await freshTokenStorage()
    const id = mod.getDeviceId()
    expect(id).toMatch(/^[a-zA-Z0-9_-]{1,64}$/)
    expect(localStorage.getItem('zhuzhao_device_id')).toBe(id)
    expect(mod.getDeviceId()).toBe(id) // 内存缓存命中同一值
  })

  it('device_id 已存在时沿用持久化值', async () => {
    localStorage.setItem('zhuzhao_device_id', 'existing-device-id')
    const mod = await freshTokenStorage()
    expect(mod.getDeviceId()).toBe('existing-device-id')
  })

  it('set / get / clear TokenPair', async () => {
    const mod = await freshTokenStorage()
    expect(mod.isLoggedIn()).toBe(false)

    mod.setTokens({ access_token: 'AT', refresh_token: 'RT', expires_in: 3600 })
    expect(mod.getAccessToken()).toBe('AT')
    expect(mod.getRefreshToken()).toBe('RT')
    expect(mod.isLoggedIn()).toBe(true)

    mod.clearTokens()
    expect(mod.getAccessToken()).toBeNull()
    expect(mod.getRefreshToken()).toBeNull()
    expect(mod.isLoggedIn()).toBe(false)
    expect(localStorage.getItem('zhuzhao_tokens')).toBeNull()
  })

  it('冷启动从 localStorage 反序列化缓存', async () => {
    localStorage.setItem('zhuzhao_tokens', JSON.stringify({ access_token: 'A2', refresh_token: 'R2' }))
    const mod = await freshTokenStorage()
    expect(mod.getAccessToken()).toBe('A2')
    expect(mod.getRefreshToken()).toBe('R2')
  })

  it('损坏的存储数据视为未登录（不抛）', async () => {
    localStorage.setItem('zhuzhao_tokens', '{not-json')
    const mod = await freshTokenStorage()
    expect(mod.getAccessToken()).toBeNull()
  })

  // m55 接缝：身份会话代次变更的可观察信号。仅拆除（clearTokens）触发，
  // 同主体续期（setTokens）不触发；退订后不再通知。
  it('clearTokens 同步通知订阅者，setTokens 续期不通知，退订生效', async () => {
    const mod = await freshTokenStorage()
    const seen: number[] = []
    const stop = mod.onSessionGenerationChange(() => seen.push(mod.getSessionGeneration()))
    mod.setTokens({ access_token: 'AT-1', refresh_token: 'RT-1' })
    expect(seen).toEqual([])
    mod.clearTokens()
    expect(seen).toEqual([mod.getSessionGeneration()])
    expect(seen[0]).toBeGreaterThan(0)
    mod.setTokens({ access_token: 'AT-2', refresh_token: 'RT-2' })
    expect(seen).toHaveLength(1)
    stop()
    mod.clearTokens()
    expect(seen).toHaveLength(1)
  })

  it('单点订阅者异常不阻断通知与其他订阅者', async () => {
    const mod = await freshTokenStorage()
    const seen: number[] = []
    const stopBroken = mod.onSessionGenerationChange(() => { throw new Error('合成订阅异常') })
    const stop = mod.onSessionGenerationChange(() => seen.push(mod.getSessionGeneration()))
    mod.clearTokens()
    expect(seen).toEqual([mod.getSessionGeneration()])
    stopBroken()
    stop()
  })
})

// m55 补齐：接缝通知顺序——订阅回调读到的是清理完成后的会话态
// （新代际 + 无旧 token + 存储已清），不得让订阅者观察到新代际配旧 token。
it('clearTokens 在缓存与存储清理完成后才同步通知订阅者', async () => {
  const mod = await freshTokenStorage()
  mod.setTokens({ access_token: 'AT-live', refresh_token: 'RT-live' })
  const observed: { generation: number, token: string | null, storageCleared: boolean }[] = []
  const stop = mod.onSessionGenerationChange(() => {
    observed.push({
      generation: mod.getSessionGeneration(),
      token: mod.getAccessToken(),
      storageCleared: localStorage.getItem('zhuzhao_tokens') === null,
    })
  })
  mod.clearTokens()
  stop()
  expect(observed).toEqual([{ generation: 1, token: null, storageCleared: true }])
})
