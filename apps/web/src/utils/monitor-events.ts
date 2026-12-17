import type { Delivery, MonitorEvent } from '../types/monitor'

export const EVENT_LIMIT = 100
export const DELIVERY_LIMIT = 200

export const withDeliveries = (nextEvents: MonitorEvent[], nextDeliveries: Delivery[]): MonitorEvent[] => {
  const deliveryByEvent = new Map<number, Delivery[]>()
  for (const delivery of nextDeliveries) {
    deliveryByEvent.set(delivery.event_id, [...(deliveryByEvent.get(delivery.event_id) || []), delivery])
  }
  return nextEvents.map(event => {
    const deliveries = deliveryByEvent.get(event.id) || []
    const deliveryState = deliveries.some(item => item.state === 'unconfirmed') ? 'unconfirmed'
      : deliveries.some(item => item.state === 'dead') ? 'dead'
      : deliveries.some(item => item.state === 'retrying') ? 'retrying'
        : deliveries.some(item => item.state === 'claimed') ? 'claimed'
        : deliveries.some(item => item.state === 'pending') ? 'pending'
          : deliveries.some(item => item.state === 'archived') ? 'archived'
            : deliveries.length && deliveries.every(item => item.state === 'sent') ? 'sent' : 'not_configured'
    const deliveryTime = deliveries
      .map(item => item.sent_at || item.next_attempt_at)
      .filter((value): value is string => Boolean(value))
      .sort().at(-1) || null
    return {
      ...event,
      deliveries,
      delivery_state: deliveryState,
      delivery_time: deliveryTime,
    }
  })
}
