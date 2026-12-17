// Shared plumbing for the settings panels: the draft and nested-modal
// contexts provided by SettingsPage, their hooks, and search highlighting.
import { createContext, useContext, useEffect, useRef } from 'react'
import { createFocusTrap } from '../../utils/focusTrap.js'

export const SettingsDraftContext = createContext(null)
export const SettingsNestedModalContext = createContext(null)

export function useNestedFocusTrap(ref, active, onEscape) {
    const nestedModalCtx = useContext(SettingsNestedModalContext)
    const onEscapeRef = useRef(onEscape)
    useEffect(() => {
        onEscapeRef.current = onEscape
    })

    useEffect(() => {
        if (!active || !ref.current) return undefined
        nestedModalCtx?.enter()
        const release = createFocusTrap(ref.current, {
            onEscape: () => onEscapeRef.current?.(),
        })
        return () => {
            release()
            nestedModalCtx?.leave()
        }
    }, [active, ref, nestedModalCtx])
}

export function useSettingsDraft(id, label, { isDirty, save, revert }) {
    const ctx = useContext(SettingsDraftContext)
    const saveRef = useRef(save)
    const revertRef = useRef(revert)
    // Latest-ref pattern. Assigning during render trips react-hooks/refs and is
    // unsafe under concurrent rendering; both refs are only ever read from the
    // effect below and from the registered callbacks, so committing them here
    // is equivalent and legal.
    useEffect(() => {
        saveRef.current = save
        revertRef.current = revert
    })

    useEffect(() => {
        if (!ctx) return undefined
        if (!isDirty) {
            ctx.unregister(id)
            return undefined
        }
        ctx.register(id, {
            label,
            save: async () => {
                await saveRef.current()
            },
            revert: () => {
                revertRef.current()
            },
        })
        return () => ctx.unregister(id)
    }, [ctx, id, label, isDirty])
}

function escapeRegex(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function HighlightMatch({ text, query }) {
    if (!query || !text) return text
    const escaped = escapeRegex(query)
    const parts = String(text).split(new RegExp(`(${escaped})`, 'gi'))
    return parts.map((part, i) =>
        part.toLowerCase() === query.toLowerCase() ? (
            <mark key={i} className="sp-search-highlight">{part}</mark>
        ) : (
            part
        )
    )
}
