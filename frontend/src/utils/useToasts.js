import { useCallback, useEffect, useRef, useState } from 'react'

export function useToasts(duration) {
  const [toasts, setToasts] = useState([])
  const timersRef = useRef(null)

  useEffect(() => {
    const timers = new Map()
    timersRef.current = timers
    return () => {
      timers.forEach((timer) => clearTimeout(timer))
      timersRef.current = null
    }
  }, [])

  const dismissToast = useCallback((id) => {
    const timers = timersRef.current
    if (!timers) return
    clearTimeout(timers.get(id))
    timers.delete(id)
    setToasts((current) => current.filter((toast) => toast.id !== id))
  }, [])

  const pushToast = useCallback((text, type = 'info') => {
    const timers = timersRef.current
    if (!timers) return
    const id = `${Date.now()}-${Math.random()}`
    setToasts((current) => [...current, { id, text, type }])
    timers.set(id, setTimeout(() => dismissToast(id), type === 'error' ? 5000 : duration))
  }, [dismissToast, duration])

  return { toasts, pushToast, dismissToast }
}
