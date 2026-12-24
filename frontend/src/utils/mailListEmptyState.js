/**
 * Which message an empty mail list should show. Pure so it can be unit-tested.
 *
 * - 'none': a failed search (the search banner already explains it)
 * - 'no-results': a search that matched nothing
 * - 'downloading': the folder is empty only because mail is still arriving
 *   (the first sync of a new account, or a sync in progress)
 * - 'empty': the folder really is empty
 */
export function mailListEmptyKind({ listMode, searchFailed = false, downloading = false, syncing = false } = {}) {
    if (listMode === 'search') return searchFailed ? 'none' : 'no-results'
    return downloading || syncing ? 'downloading' : 'empty'
}
