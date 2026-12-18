
import { useState, useEffect } from 'react'
import { apiFetch } from './api.js'
import { createLruCache } from './virtualWindow.js'
import { waitUnlessAborted } from './waitUnlessAborted.js'

// Keep a bounded cache of blobs. Only mounted avatars own object URLs.
const avatarCache = createLruCache(128)
const inflight = new Map()

export function getAvatarInitials(name, email) {
    if (name) {
        const words = name.trim().split(/\s+/)
        if (words.length >= 2) {
            return (words[0][0] + words[words.length - 1][0]).toUpperCase()
        }
        return name.substring(0, 2).toUpperCase()
    }
    if (email) return email.substring(0, 2).toUpperCase()
    return '??'
}

const AVATAR_PALETTE = [
    '#E53935', 
    '#8E24AA', 
    '#1E88E5', 
    '#00897B', 
    '#43A047', 
    '#F4511E', 
    '#6D4C41', 
    '#00ACC1', 
    '#7CB342', 
    '#FFB300', 
    '#5E35B1', 
    '#039BE5', 
    '#3949AB', 
    '#C0CA33', 
    '#EF6C00', 
]

export function getAvatarColor(nameOrDomain) {
    let seed = nameOrDomain || 'unknown'
    
    if (seed.includes('@')) {
        seed = seed.split('@')[1] || seed
    }
    let hash = 0
    for (let i = 0; i < seed.length; i++) {
        hash = seed.charCodeAt(i) + ((hash << 5) - hash)
    }
    return AVATAR_PALETTE[Math.abs(hash) % AVATAR_PALETTE.length]
}

async function fetchAvatar(email, accountId, signal) {
    const url = `/api/avatar/${accountId}?email=${encodeURIComponent(email)}`
    const delays = [1000, 2000, 4000]
    try {
        for (const delay of [...delays, null]) {
            if (signal.aborted) return null
            const response = await apiFetch(url, { cache: 'no-store', signal })
            if (response.status === 200) {
                const blob = await response.blob()
                return blob.size > 0 ? blob : null
            }
            if (response.status !== 202 || delay === null || !await waitUnlessAborted(delay, signal)) break
        }
    } catch {
        // The sender initials remain available when there is no avatar.
    }
    return null
}

function requestAvatar(cacheKey, email, accountId) {
    const existing = inflight.get(cacheKey)
    if (existing) return existing

    const controller = new AbortController()
    const request = { controller, subscribers: 0, promise: null }
    request.promise = fetchAvatar(email, accountId, controller.signal).then((blob) => {
        if (controller.signal.aborted) return null
        if (blob) avatarCache.set(cacheKey, blob)
        return blob
    }).finally(() => {
        if (inflight.get(cacheKey) === request) inflight.delete(cacheKey)
    })
    inflight.set(cacheKey, request)
    return request
}

export function useAvatar(email, name, accountId) {
    const initials = getAvatarInitials(name, email)
    const domain = email?.includes('@') ? email.split('@')[1] : email
    const color = getAvatarColor(domain || name)
    const cacheKey = `${accountId}:${(email || '').toLowerCase()}`

    const [loaded, setLoaded] = useState(null)
    const src = email && accountId && loaded?.key === cacheKey ? loaded.src : null

    useEffect(() => {
        setLoaded(null)
        if (!email || !accountId) return

        let cancelled = false
        let url = null
        const show = (blob) => {
            if (cancelled || !blob) return
            try {
                url = URL.createObjectURL(blob)
                setLoaded({ key: cacheKey, src: url })
            } catch {
                // Keep the initials when the image cannot be displayed.
            }
        }

        const cached = avatarCache.get(cacheKey)
        const request = cached ? null : requestAvatar(cacheKey, email, accountId)
        if (request) {
            request.subscribers += 1
            void request.promise.then(show)
        } else {
            show(cached)
        }

        return () => {
            cancelled = true
            if (url) URL.revokeObjectURL(url)
            if (request && --request.subscribers === 0 && inflight.get(cacheKey) === request) {
                inflight.delete(cacheKey)
                request.controller.abort()
            }
        }
    }, [email, accountId, cacheKey])

    return { src, initials, color, cacheKey }
}
