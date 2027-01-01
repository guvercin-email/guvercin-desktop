// @vitest-environment jsdom
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import ScheduledSendDrawer from '../components/ScheduledSendDrawer.jsx'
import { DAY_MS, HOUR_MS, MINUTE_MS } from '../utils/scheduledSendManager.js'
import { button, changeValue, click, render } from './render.jsx'

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key, vars) => {
            if (!vars) return key
            return Object.entries(vars).reduce(
                (acc, [name, value]) => acc.replaceAll(`{{${name}}}`, String(value)),
                key,
            )
        },
    }),
}))

// Wednesday, 2027-01-06 10:00:00 UTC
const NOW_MS = Date.UTC(2027, 0, 6, 10, 0, 0)

function sampleItems() {
    return [
        {
            id: 'later-1',
            subject: 'Quarterly review',
            to: ['finance@example.test'],
            scheduledAt: NOW_MS + 14 * DAY_MS,
            status: 'scheduled',
        },
        {
            id: 'due-1',
            subject: 'Overdue follow-up',
            recipients: 'alex@example.test',
            scheduledAt: NOW_MS - 5 * MINUTE_MS,
            status: 'scheduled',
        },
        {
            id: 'today-1',
            subject: 'Afternoon update',
            to: ['team@example.test'],
            scheduledAt: NOW_MS + 3 * HOUR_MS,
            recipientTzOffsetMin: -300,
            status: 'scheduled',
        },
        {
            id: 'week-1',
            subject: 'Friday check-in',
            to: ['lead@example.test'],
            scheduledAt: NOW_MS + 2 * DAY_MS,
            status: 'scheduled',
        },
    ]
}

const dialog = () => document.querySelector('[role="dialog"]')
const press = (key, shiftKey = false) =>
    act(async () => {
        document.activeElement.dispatchEvent(
            new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }),
        )
    })

test('renders nothing when closed, exposes accessible drawer semantics, and keeps guvercin lowercase', async () => {
    const trigger = document.createElement('button')
    trigger.textContent = 'Open queue'
    document.body.append(trigger)
    trigger.focus()

    await render(<ScheduledSendDrawer open={false} items={sampleItems()} nowMs={NOW_MS} userTzOffsetMin={0} />)
    expect(dialog()).toBeNull()

    const onClose = vi.fn()
    await render(
        <ScheduledSendDrawer
            open
            items={sampleItems()}
            nowMs={NOW_MS}
            userTzOffsetMin={180}
            onClose={onClose}
        />,
    )

    const drawer = dialog()
    expect(drawer).not.toBeNull()
    expect(drawer.getAttribute('aria-modal')).toBe('true')
    expect(document.getElementById(drawer.getAttribute('aria-labelledby')).textContent).toBe('Scheduled send queue')
    expect(document.getElementById(drawer.getAttribute('aria-describedby')).textContent).toContain('guvercin')
    expect(drawer.textContent).not.toMatch(/Guvercin|Güvercin/)
    expect(drawer.textContent).toContain('UTC+03:00')

    // Escape closes drawer and restores focus on unmount
    expect(document.activeElement).toBe(drawer.querySelector('button[aria-label="Close"]'))
    await press('Escape')
    expect(onClose).toHaveBeenCalledOnce()

    await render(null)
    expect(document.activeElement).toBe(trigger)
})

test('partitions messages chronologically across all four groups and shows empty state when empty', async () => {
    await render(<ScheduledSendDrawer open items={[]} nowMs={NOW_MS} userTzOffsetMin={0} />)
    expect(dialog().textContent).toContain('No scheduled messages')

    await render(<ScheduledSendDrawer open items={sampleItems()} nowMs={NOW_MS} userTzOffsetMin={0} />)
    const headings = [...dialog().querySelectorAll('h3')].map((h) => h.textContent)
    expect(headings).toEqual(['Due now', 'Today', 'This week', 'Later'])

    const subjects = [...dialog().querySelectorAll('.scheduled-send-drawer__subject')].map((n) => n.textContent)
    expect(subjects).toEqual([
        'Overdue follow-up',
        'Afternoon update',
        'Friday check-in',
        'Quarterly review',
    ])

    // Recipient local time is shown when recipient timezone differs
    expect(dialog().textContent).toContain('Recipient local time')
    expect(dialog().textContent).toContain('UTC-05:00')
})

test('displays offline-risk warning banner when offline or overdue and info notice when online', async () => {
    const healthyItem = [
        { id: 'h1', subject: 'Tomorrow note', to: ['a@example.test'], scheduledAt: NOW_MS + DAY_MS, status: 'scheduled' },
    ]

    await render(
        <ScheduledSendDrawer open items={healthyItem} isOnline nowMs={NOW_MS} userTzOffsetMin={0} />,
    )
    expect(dialog().querySelector('[role="alert"]')).toBeNull()
    expect(dialog().querySelector('[role="note"]').textContent).toContain(
        'guvercin must be open and online at the scheduled time to dispatch local queued mail.',
    )

    // Offline disables Send now and elevates risk banner
    await render(
        <ScheduledSendDrawer open items={healthyItem} isOnline={false} nowMs={NOW_MS} userTzOffsetMin={0} />,
    )
    const offlineAlert = dialog().querySelector('[role="alert"]')
    expect(offlineAlert).not.toBeNull()
    expect(offlineAlert.textContent).toContain('You are offline')
    expect(offlineAlert.textContent).toContain('guvercin')
    expect(button('Send now').disabled).toBe(true)

    // Online with overdue item shows overdue warning banner
    await render(
        <ScheduledSendDrawer open items={sampleItems()} isOnline nowMs={NOW_MS} userTzOffsetMin={0} />,
    )
    const overdueAlert = dialog().querySelector('[role="alert"]')
    expect(overdueAlert.textContent).toContain('overdue')
    expect(overdueAlert.textContent).toContain('guvercin')
})

test('quick-reschedule presets include recipient morning and apply immutable reschedule', async () => {
    const onAction = vi.fn()
    const onReschedule = vi.fn()
    const items = [
        {
            id: 'tz-1',
            subject: 'Cross-timezone proposal',
            to: ['partner@example.test'],
            scheduledAt: NOW_MS + 2 * HOUR_MS,
            recipientTzOffsetMin: -300,
            status: 'scheduled',
        },
    ]

    await render(
        <ScheduledSendDrawer
            open
            items={items}
            isOnline
            nowMs={NOW_MS}
            userTzOffsetMin={180}
            onAction={onAction}
            onReschedule={onReschedule}
        />,
    )

    await click('Reschedule')
    const presetGroup = dialog().querySelector('[aria-label="Quick reschedule presets"]')
    expect(presetGroup).not.toBeNull()
    const presetLabels = [...presetGroup.querySelectorAll('.scheduled-send-drawer__preset-label')].map(
        (n) => n.textContent,
    )
    expect(presetLabels).toEqual([
        'In 1 hour',
        'Later today 17:00',
        'Tomorrow morning 09:00',
        'Monday morning 09:00',
        'Recipient morning 09:00',
    ])

    const recipientBtn = [...presetGroup.querySelectorAll('button')].find((b) =>
        b.textContent.includes('Recipient morning 09:00'),
    )
    await act(async () => recipientBtn.click())

    // 09:00 UTC-05:00 on 2027-01-06 = 14:00 UTC
    const expectedMs = Date.UTC(2027, 0, 6, 14, 0, 0)
    expect(onReschedule).toHaveBeenCalledOnce()
    expect(onReschedule.mock.calls[0][1]).toBe(expectedMs)
    expect(onAction).toHaveBeenCalledWith(
        expect.objectContaining({
            id: 'tz-1',
            action: 'reschedule',
            nextItems: [expect.objectContaining({ id: 'tz-1', scheduledAt: expectedMs })],
        }),
    )
    expect(dialog().querySelector('[role="status"]').textContent).toContain('Rescheduled to')
})

test('custom date/time picker validates past, too-soon, and too-far inputs before applying', async () => {
    const onReschedule = vi.fn()
    const items = [
        {
            id: 'custom-1',
            subject: 'Board deck',
            to: ['board@example.test'],
            scheduledAt: NOW_MS + 2 * HOUR_MS,
            status: 'scheduled',
        },
    ]

    await render(
        <ScheduledSendDrawer
            open
            items={items}
            isOnline
            nowMs={NOW_MS}
            userTzOffsetMin={0}
            onReschedule={onReschedule}
        />,
    )

    await click('Reschedule')
    const picker = dialog().querySelector('input[type="datetime-local"]')
    expect(picker.labels[0].textContent).toBe('Custom date and time')

    // Past timestamp rejected
    await act(async () => changeValue(picker, '2027-01-06T09:00'))
    await click('Apply schedule')
    expect(picker.getAttribute('aria-invalid')).toBe('true')
    expect(dialog().querySelector('.scheduled-send-drawer__validation-error').textContent).toBe(
        'Scheduled time must be in the future.',
    )
    expect(onReschedule).not.toHaveBeenCalled()

    // Too far (>365 days) rejected
    await act(async () => changeValue(picker, '2029-01-06T12:00'))
    await click('Apply schedule')
    expect(dialog().querySelector('.scheduled-send-drawer__validation-error').textContent).toBe(
        'Scheduled time cannot be more than 365 days ahead.',
    )
    expect(onReschedule).not.toHaveBeenCalled()

    // Valid future timestamp succeeds
    await act(async () => changeValue(picker, '2027-01-07T15:30'))
    await click('Apply schedule')
    expect(onReschedule).toHaveBeenCalledOnce()
    expect(onReschedule.mock.calls[0][1]).toBe(Date.UTC(2027, 0, 7, 15, 30, 0))
})

test('Send now, Pause/Resume, and Move to drafts dispatch immutable actions', async () => {
    const onAction = vi.fn()
    const onSendNow = vi.fn()
    const onCancelToDraft = vi.fn()
    const onTogglePause = vi.fn()

    const item = {
        id: 'act-1',
        subject: 'Contract',
        to: ['legal@example.test'],
        scheduledAt: NOW_MS + HOUR_MS,
        status: 'scheduled',
        paused: false,
    }

    await render(
        <ScheduledSendDrawer
            open
            items={[item]}
            isOnline
            nowMs={NOW_MS}
            userTzOffsetMin={0}
            onAction={onAction}
            onSendNow={onSendNow}
            onCancelToDraft={onCancelToDraft}
            onTogglePause={onTogglePause}
        />,
    )

    // Pause
    await click('Pause')
    expect(onTogglePause).toHaveBeenCalledWith(
        item,
        true,
        [expect.objectContaining({ id: 'act-1', status: 'paused', paused: true })],
    )

    // Re-render paused state and Resume
    const pausedItem = { ...item, status: 'paused', paused: true }
    await render(
        <ScheduledSendDrawer
            open
            items={[pausedItem]}
            isOnline
            nowMs={NOW_MS}
            userTzOffsetMin={0}
            onAction={onAction}
            onTogglePause={onTogglePause}
        />,
    )
    expect(button('Resume').getAttribute('aria-pressed')).toBe('true')
    await click('Resume')
    expect(onTogglePause).toHaveBeenLastCalledWith(
        pausedItem,
        false,
        [expect.objectContaining({ id: 'act-1', status: 'scheduled', paused: false })],
    )

    // Send now
    await render(
        <ScheduledSendDrawer
            open
            items={[item]}
            isOnline
            nowMs={NOW_MS}
            userTzOffsetMin={0}
            onSendNow={onSendNow}
            onCancelToDraft={onCancelToDraft}
        />,
    )
    await click('Send now')
    expect(onSendNow).toHaveBeenCalledWith(
        item,
        [expect.objectContaining({ id: 'act-1', status: 'sending', sendImmediately: true })],
    )

    // Move to drafts
    await click('Move to drafts')
    expect(onCancelToDraft).toHaveBeenCalledWith(item, [])
})

test('supports embedded panel mode without modal backdrop', async () => {
    await render(
        <ScheduledSendDrawer open mode="panel" items={[]} nowMs={NOW_MS} userTzOffsetMin={0} />,
    )
    expect(document.querySelector('.scheduled-send-drawer__backdrop')).toBeNull()
    const region = document.querySelector('[role="region"]')
    expect(region).not.toBeNull()
    expect(region.getAttribute('aria-modal')).toBeNull()
})
