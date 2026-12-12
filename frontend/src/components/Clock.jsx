import { useEffect, useState } from 'react'
import { systemHour12Preference } from '../utils/timeFormat.js'

export default function Clock({ stacked }) {
  const [now, setNow] = useState(() => new Date())

  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 1000)
    return () => clearInterval(timer)
  }, [])

  const time = new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: systemHour12Preference(),
  }).format(now)
  const dayMonth = { day: '2-digit', month: '2-digit' }
  const date = stacked
    ? `${new Intl.DateTimeFormat(undefined, dayMonth).format(now).replace(/[/-]/g, '.')} ${new Intl.DateTimeFormat(undefined, { year: 'numeric' }).format(now)}`
    : new Intl.DateTimeFormat(undefined, { ...dayMonth, year: 'numeric' }).format(now)
  const itemClass = stacked ? 'db-clock-item db-clock-item--stack' : 'db-clock-item'

  return (
    <div className={stacked ? 'db-clock db-clock--stack' : 'db-clock'}>
      <span className={itemClass}>{stacked ? time.replace(':', ' ') : time}</span>
      <span className={itemClass}>{date}</span>
    </div>
  )
}
