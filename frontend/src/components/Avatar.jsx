import React, { useState } from 'react'
import { useAvatar } from '../utils/avatar.js'

const Avatar = React.memo(function Avatar({ email, name, accountId, size = 36, className = '' }) {
    const { src, initials, tone, cacheKey } = useAvatar(email, name, accountId)
    const [image, setImage] = useState({ src, cacheKey, failed: false })
    const isCurrentImage = image.src === src && image.cacheKey === cacheKey
    if (!isCurrentImage) setImage({ src, cacheKey, failed: false })
    const showImage = src && !(isCurrentImage && image.failed)

    return (
        <div
            className={`gv-avatar ${className}`}
            style={{
                width: size,
                height: size,
                minWidth: size,
                minHeight: size,
                borderRadius: '50%',
                overflow: 'hidden',
                display: 'grid',
                placeItems: 'center',
                fontFamily: 'var(--font-sans)',
                fontSize: Math.max(10, Math.round(size * 0.36)),
                fontWeight: 600,
                lineHeight: 1,
                userSelect: 'none',
                flexShrink: 0,
                backgroundColor: showImage ? 'transparent' : `var(--avatar-${tone}-bg, #e6f0f5)`,
                color: `var(--avatar-${tone}-text, #185a75)`,
            }}
            title={name || email || ''}
        >
            {showImage ? (
                <img
                    key={src}
                    src={src}
                    loading="lazy"
                    decoding="async"
                    alt={name || email || 'avatar'}
                    onError={() => setImage({ src, cacheKey, failed: true })}
                    style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                />
            ) : initials}
        </div>
    )
})

export default Avatar
