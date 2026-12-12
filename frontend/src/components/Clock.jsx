import { useEffect, useMemo, useState } from 'react'
import { systemHour12Preference } from '../utils/timeFormat.js'

export default function Clock({ stacked }) {
  const [now, setNow] = useState(() => new Date())

  useEffect(() => {
    let timer
    function schedule() {
      timer = setTimeout(() => {
        setNow(new Date())
        schedule()
      }, 60_000 - (Date.now() % 60_000))
    }
    schedule()
    return () => clearTimeout(timer)
  }, [])

  const formatters = useMemo(() => {
    const dayMonth = { day: '2-digit', month: '2-digit' }
    return {
      time: new Intl.DateTimeFormat(undefined, {
        hour: '2-digit', minute: '2-digit', hour12: systemHour12Preference(),
      }),
      dayMonth: new Intl.DateTimeFormat(undefined, dayMonth),
      year: new Intl.DateTimeFormat(undefined, { year: 'numeric' }),
      date: new Intl.DateTimeFormat(undefined, { ...dayMonth, year: 'numeric' }),
    }
  }, [])
  const time = formatters.time.format(now)
  const date = stacked
    ? `${formatters.dayMonth.format(now).replace(/[/-]/g, '.')} ${formatters.year.format(now)}`
    : formatters.date.format(now)
  const itemClass = stacked ? 'db-clock-item db-clock-item--stack' : 'db-clock-item'

  return (
    <div className={stacked ? 'db-clock db-clock--stack' : 'db-clock'}>
      <span className={itemClass}>{stacked ? time.replace(':', ' ') : time}</span>
      <span className={itemClass}>{date}</span>
    </div>
  )
}
