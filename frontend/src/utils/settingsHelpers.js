/** GET /api/account/:id/settings uses camelCase (AccountSettingsResponse). */
export function parseSavedOrderFromSettings(setData, camelKey, snakeKey) {
    const raw = setData?.[camelKey] ?? setData?.[snakeKey]
    if (raw == null || raw === '') return []
    try {
        const parsed = JSON.parse(raw)
        return Array.isArray(parsed) ? parsed : []
    } catch (error) {
        console.debug('[settingsHelpers] Failed to parse saved order from settings:', error)
        return []
    }
}

export function setsEqual(a, b) {
    if (a.size !== b.size) return false
    for (const x of a) {
        if (!b.has(x)) return false
    }
    return true
}

export function cloneOfflineBaseline(src) {
    return {
        offlineEnabled: src.offlineEnabled,
        selectedPrefixes: new Set(src.selectedPrefixes),
        excludedExact: new Set(src.excludedExact),
        policyMode: src.policyMode,
        policyValue: src.policyValue,
        cacheRawRfc822: src.cacheRawRfc822,
    }
}

export function offlineStateEquals(a, b) {
    return (
        a.offlineEnabled === b.offlineEnabled
        && a.policyMode === b.policyMode
        && String(a.policyValue) === String(b.policyValue)
        && a.cacheRawRfc822 === b.cacheRawRfc822
        && setsEqual(a.selectedPrefixes, b.selectedPrefixes)
        && setsEqual(a.excludedExact, b.excludedExact)
    )
}

export function normalizeFolderPath(path) {
    if (path.startsWith('Folders/')) return path.slice('Folders/'.length)
    return path
}

export function normalizeLabelPath(path) {
    if (path.startsWith('Labels/')) return path.slice('Labels/'.length)
    return path
}

export function buildTreeNodes(paths, nodeType) {
    const root = []
    const insert = (parts) => {
        let level = root
        for (let i = 0; i < parts.length; i += 1) {
            const part = parts[i]
            const nodePath = parts.slice(0, i + 1).join('/')
            const key = `${nodeType}:${nodePath}`
            let node = level.find((n) => n.key === key)
            if (!node) {
                node = { key, name: part, nodeType, valuePath: nodePath, children: [], real: true }
                level.push(node)
            }
            level = node.children
        }
    }
    paths
        .filter(Boolean)
        .map((p) => p.trim())
        .filter(Boolean)
        .forEach((path) => {
            const normalized = nodeType === 'folder' ? normalizeFolderPath(path) : normalizeLabelPath(path)
            const parts = normalized.split('/').filter(Boolean)
            if (parts.length) insert(parts)
        })
    const sortNodes = (nodes) => {
        nodes.sort((a, b) => a.name.localeCompare(b.name))
        nodes.forEach((n) => sortNodes(n.children))
    }
    sortNodes(root)
    return root
}

export function blockedRuleToActionKey(rule) {
    if (rule.action_type === 'delete') return 'Delete'
    const f = (rule.target_folder || '').trim()
    const tail = f.split('/').pop() || f
    if (tail === 'Trash' || f === 'Trash') return 'Trash'
    if (tail === 'Spam' || f === 'Spam') return 'Spam'
    if (tail === 'Archive' || f === 'Archive') return 'Archive'
    return 'Folder'
}

/** @returns {{ action_type: string, target_folder: string | null } | null} */
export function buildBlockedSenderActionPayload(actionKey, folderWhenFolderOption) {
    let targetFolder = null
    let actionEnum = 'move'
    if (actionKey === 'Delete') actionEnum = 'delete'
    else if (actionKey === 'Archive') targetFolder = 'Archive'
    else if (actionKey === 'Spam') targetFolder = 'Spam'
    else if (actionKey === 'Folder') {
        if (!folderWhenFolderOption) return null
        targetFolder = folderWhenFolderOption
    } else {
        targetFolder = 'Trash'
    }
    return { action_type: actionEnum, target_folder: targetFolder }
}
