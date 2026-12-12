// Browser stand-in for `@tauri-apps/api/event`.
//
// Events are backed by a plain in-page bus so cross-window messaging degrades
// to same-window messaging rather than failing.

const listeners = new Map()

export async function listen(event, handler) {
  if (!listeners.has(event)) listeners.set(event, new Set())
  listeners.get(event).add(handler)
  return () => {
    listeners.get(event)?.delete(handler)
  }
}

export async function once(event, handler) {
  const unlisten = await listen(event, (payload) => {
    unlisten()
    handler(payload)
  })
  return unlisten
}

export async function emit(event, payload) {
  for (const handler of listeners.get(event) || []) {
    try {
      handler({ event, payload })
    } catch {
      // A misbehaving listener must not break the emitter.
    }
  }
}

export const emitTo = async (_target, event, payload) => emit(event, payload)

export const TauriEvent = {}

export default { listen, once, emit, emitTo, TauriEvent }
