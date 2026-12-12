import { useEffect, useEffectEvent } from 'react'

const openDialogs = []

export function useEscapeToClose(onClose, open = true) {
  const close = useEffectEvent(() => onClose?.())
  useEffect(() => {
    if (!open) return
    const dialog = {}
    openDialogs.push(dialog)
    const handleKey = (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented || openDialogs.at(-1) !== dialog) return
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) close()
    }
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('keydown', handleKey)
      openDialogs.splice(openDialogs.indexOf(dialog), 1)
    }
  }, [open])
}
