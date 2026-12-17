import { effectScope } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { monitorApi } from '../api/monitor'
import type { BindingStartResult, BindingWaitResult } from '../types/monitor'
import { useQrBinding } from './useQrBinding'

const render = vi.hoisted(() => vi.fn<(url: string) => Promise<string>>())
vi.mock('qrcode', () => ({ default: { toDataURL: render } }))
vi.mock('../api/monitor', () => ({
  monitorApi: { startBinding: vi.fn(), waitBinding: vi.fn(), cancelBinding: vi.fn() },
}))

const weixin = 'openclaw-weixin'
const qr = (sessionId: string): BindingStartResult => ({ mode: 'qr', qrUrl: 'fake', sessionId, message: '等待扫码' })
const result = (state: BindingWaitResult['state']): BindingWaitResult => ({
  state, bound: state === 'bound', connected: state === 'bound' || state === 'awaiting_context', message: state,
})

describe('QR binding sessions', () => {
  let scope: ReturnType<typeof effectScope>
  let view: ReturnType<typeof useQrBinding>
  const changed = vi.fn()
  const cancelFailed = vi.fn()
  beforeEach(() => {
    vi.useFakeTimers()
    render.mockImplementation(async url => 'image-' + url)
    vi.mocked(monitorApi.startBinding).mockImplementation(async (_, id) => qr(id!))
    vi.mocked(monitorApi.cancelBinding).mockResolvedValue({})
    scope = effectScope()
    view = scope.run(() => useQrBinding(weixin, changed, cancelFailed))!
  })

  afterEach(() => {
    scope.stop()
    vi.useRealTimers()
    vi.resetAllMocks()
  })

  it('waits for the first Weixin message after login, then saves exactly once', async () => {
    vi.mocked(monitorApi.waitBinding)
      .mockResolvedValueOnce({ ...result('pending'), qrUrl: 'rotated' })
      .mockResolvedValueOnce(result('awaiting_context'))
      .mockResolvedValueOnce(result('bound'))
    await view.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(view.qrImage.value).toBe('image-rotated')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(view.state.value).toBe('awaiting_context')
    expect(view.qrImage.value).toBe('')
    expect(changed).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(400_000)
    expect(view.state.value).toBe('bound')
    expect(changed).toHaveBeenCalledOnce()
    expect(monitorApi.waitBinding).toHaveBeenCalledTimes(3)
    view.cancel()
    expect(monitorApi.cancelBinding).not.toHaveBeenCalled()
  })

  it.each(['failed', 'expired', 'cancelled'] as const)('stops on a disconnected %s result', async state => {
    vi.mocked(monitorApi.waitBinding).mockResolvedValue(result(state))
    await view.start()
    await vi.advanceTimersByTimeAsync(400_000)
    expect(view.state.value).toBe(state)
    expect(view.qrImage.value).toBe('')
    expect(monitorApi.waitBinding).toHaveBeenCalledOnce()
    expect(monitorApi.cancelBinding).not.toHaveBeenCalled()
  })

  it('fails closed on an unrecognized or inconsistent response', async () => {
    vi.mocked(monitorApi.waitBinding)
      .mockResolvedValueOnce({ ...result('bound'), bound: false })
      .mockResolvedValueOnce({ ...result('failed'), state: undefined } as unknown as BindingWaitResult)
    for (let i = 0; i < 2; i++) {
      await view.start()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(view.state.value).toBe('failed')
    }
    expect(monitorApi.waitBinding).toHaveBeenCalledTimes(2)
  })

  it('refuses to poll a different session and drops the QR on a transport failure', async () => {
    vi.mocked(monitorApi.startBinding).mockResolvedValueOnce(qr('different'))
    await view.start()
    expect(view.state.value).toBe('failed')
    expect(monitorApi.waitBinding).not.toHaveBeenCalled()
    vi.mocked(monitorApi.waitBinding).mockRejectedValueOnce(new Error('断开连接'))
    await view.start()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(view.state.value).toBe('failed')
    expect(view.qrImage.value).toBe('')
    expect(monitorApi.waitBinding).toHaveBeenCalledOnce()
    expect(monitorApi.cancelBinding).toHaveBeenCalledTimes(2)
  })

  it('cancels before the QR arrives and ignores delayed startup', async () => {
    let finish!: () => void
    vi.mocked(monitorApi.startBinding).mockImplementationOnce((_, id) =>
      new Promise(resolve => { finish = () => resolve(qr(id!)) }))
    const pending = view.start()
    const [, id, signal] = vi.mocked(monitorApi.startBinding).mock.calls[0]!
    view.cancel()
    expect(signal?.aborted).toBe(true)
    expect(monitorApi.cancelBinding).toHaveBeenCalledWith(weixin, id)
    finish()
    await pending
    expect(view.state.value).toBe('cancelled')
    expect(changed).not.toHaveBeenCalled()
    expect(render).not.toHaveBeenCalled()
    expect(monitorApi.waitBinding).not.toHaveBeenCalled()
  })

  it('ignores a late completion after refresh and cancels only the corresponding session', async () => {
    let finish!: () => void
    vi.mocked(monitorApi.waitBinding)
      .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(result('bound')) }))
      .mockResolvedValueOnce(result('pending'))
    await view.start()
    await view.start()
    const calls = vi.mocked(monitorApi.waitBinding).mock.calls
    const [, previous, signal] = calls[0]!
    const [, next] = calls[1]!
    expect(previous).not.toBe(next)
    expect(signal.aborted).toBe(true)
    expect(monitorApi.cancelBinding).toHaveBeenCalledWith(weixin, previous)
    finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(view.state.value).toBe('pending')
    expect(changed).not.toHaveBeenCalled()
    scope.stop()
    expect(monitorApi.cancelBinding).toHaveBeenLastCalledWith(weixin, next)
    await vi.advanceTimersByTimeAsync(400_000)
    expect(monitorApi.waitBinding).toHaveBeenCalledTimes(2)
  })

  it('discards a QR rendered after a session was replaced', async () => {
    let finish!: () => void
    render.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve('stale') }))
    vi.mocked(monitorApi.waitBinding).mockResolvedValue(result('pending'))
    const first = view.start()
    await vi.advanceTimersByTimeAsync(0)
    await view.start()
    finish()
    await first
    expect(view.qrImage.value).toBe('image-fake')
    expect(monitorApi.waitBinding).toHaveBeenCalledOnce()
  })

  it('expires a hung request and reports a failed remote cancellation', async () => {
    vi.mocked(monitorApi.waitBinding).mockImplementation(() => new Promise(() => {}))
    vi.mocked(monitorApi.cancelBinding).mockRejectedValue(new Error('network'))
    await view.start()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(view.state.value).toBe('expired')
    expect(view.qrImage.value).toBe('')
    expect(monitorApi.cancelBinding).toHaveBeenCalledOnce()
    expect(cancelFailed).toHaveBeenCalledOnce()
  })
})
