import { onScopeDispose, ref } from 'vue'
import QRCode from 'qrcode'
import { monitorApi } from '../api/monitor'
import type { BindingWaitResult } from '../types/monitor'

type State = 'preparing' | BindingWaitResult['state']
type Session = { id: string; controller: AbortController; qrUrl: string }
const renderQr = (value: string) => value.startsWith('data:image/')
  ? value
  : QRCode.toDataURL(value, { width: 248, margin: 1, errorCorrectionLevel: 'M' })

export const useQrBinding = (channel: string, changed: () => void, cancelFailed: () => void) => {
  const state = ref<State>('preparing')
  const message = ref('')
  const qrImage = ref('')
  let active: Session | undefined
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined

  const stop = (cancel: boolean) => {
    const session = active
    if (!session) return
    active = undefined
    clearTimeout(pollTimer)
    clearTimeout(deadline)
    session.controller.abort()
    qrImage.value = ''
    if (cancel) void monitorApi.cancelBinding(channel, session.id).catch(cancelFailed)
  }

  const cancel = () => {
    if (!active) return
    stop(true)
    state.value = 'cancelled'
    changed()
  }
  onScopeDispose(cancel)

  const fail = (reason: unknown) => {
    stop(true)
    state.value = 'failed'
    message.value = reason instanceof Error ? reason.message : '无法确认绑定状态，请刷新后重试'
    changed()
  }

  const display = async (session: Session, url: string) => {
    if (!url) throw new Error('没有收到二维码，请重试')
    if (url === session.qrUrl) return
    const image = await renderQr(url)
    if (session !== active) return
    session.qrUrl = url
    qrImage.value = image
  }

  const poll = async (session: Session) => {
    try {
      const result = await monitorApi.waitBinding(channel, session.id, session.controller.signal)
      if (session !== active) return
      if (result.state === 'pending' || result.state === 'awaiting_context') {
        if (result.state === 'pending' && result.qrUrl) await display(session, result.qrUrl)
        if (session !== active) return
        if (result.state === 'awaiting_context') qrImage.value = ''
        state.value = result.state
        message.value = result.message
        pollTimer = setTimeout(() => void poll(session), 2_000)
        return
      }
      const saved = result.state === 'bound' && result.bound === true
      if (!saved && !['failed', 'expired', 'cancelled'].includes(result.state)) {
        throw new Error('无法确认绑定结果，请刷新通道状态')
      }
      stop(false)
      state.value = result.state
      message.value = result.message
      changed()
    } catch (error) {
      if (session === active) fail(error)
    }
  }

  const start = async () => {
    stop(true)
    // Assign the session before requesting the QR so closing a slow start can cancel it by ID.
    const session = {
      id: Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join(''),
      controller: new AbortController(),
      qrUrl: '',
    }
    active = session
    state.value = 'preparing'
    message.value = '正在获取二维码'
    deadline = setTimeout(() => {
      if (session !== active) return
      stop(true)
      state.value = 'expired'
      message.value = '等待超时，请刷新通道状态后重试'
      changed()
    }, 5 * 60_000)
    try {
      const result = await monitorApi.startBinding(channel, session.id, session.controller.signal)
      if (session !== active) return
      if (result.mode !== 'qr' || result.sessionId !== session.id) throw new Error('二维码会话无效，请重试')
      await display(session, result.qrUrl)
      if (session !== active) return
      state.value = 'pending'
      message.value = result.message
      void poll(session)
    } catch (error) {
      if (session === active) fail(error)
    }
  }

  return { state, message, qrImage, start, cancel }
}
