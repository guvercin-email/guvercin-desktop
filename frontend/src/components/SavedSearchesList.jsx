import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { createSavedSearch, deleteSavedSearch, listSavedSearches } from '../utils/savedSearchesApi.js'
import { confirmDialog } from '../utils/dialog.js'
import './SavedSearchesList.css'

/**
 * Sidebar list of saved searches.
 *
 * `currentQuery` is the advanced-search request body of the search on screen,
 * or null when there is none to save. `onApply(query, savedSearch)` runs one.
 */
export default function SavedSearchesList({ accountId, currentQuery, onApply }) {
  // Keyed by account so that nothing loaded for one is ever shown for another.
  return accountId
    ? <AccountSearches key={accountId} accountId={accountId} currentQuery={currentQuery} onApply={onApply} />
    : null
}

function AccountSearches({ accountId, currentQuery, onApply }) {
  const { t } = useTranslation()
  const [searches, setSearches] = useState(null)
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let cancelled = false
    listSavedSearches(accountId)
      .then((data) => { if (!cancelled) setSearches(data) })
      .catch((failure) => { if (!cancelled) setError(failure.message) })
    return () => { cancelled = true }
  }, [accountId])

  async function change(work) {
    setBusy(true)
    setError('')
    try {
      await work()
      setSearches(await listSavedSearches(accountId))
    } catch (failure) {
      setError(failure.message)
    }
    setBusy(false)
  }

  const save = (event) => {
    event.preventDefault()
    if (busy || !name.trim() || !currentQuery) return
    void change(async () => {
      await createSavedSearch(accountId, name.trim(), currentQuery)
      setName('')
    })
  }

  const remove = async (search) => {
    if (!await confirmDialog(t('Delete the saved search “{{name}}”?', { name: search.name }))) return
    await change(() => deleteSavedSearch(accountId, search.id))
  }

  return (
    <nav className="saved-searches" aria-label={t('Saved searches')}>
      <h3>{t('Saved searches')}</h3>
      {error && <p role="alert" className="saved-searches__error">{error}</p>}
      {!searches && !error && <p role="status">{t('Loading…')}</p>}
      {searches && !searches.length && <p className="saved-searches__empty">{t('No saved searches.')}</p>}
      <ul>
        {(searches || []).map((search) => (
          <li key={search.id}>
            <button type="button" className="saved-searches__apply" title={search.name}
              onClick={() => onApply?.(search.query, search)}>{search.name}</button>
            <button type="button" className="saved-searches__delete" disabled={busy}
              aria-label={t('Delete {{name}}', { name: search.name })} onClick={() => void remove(search)}>×</button>
          </li>
        ))}
      </ul>
      {currentQuery && (
        <form onSubmit={save}>
          <input value={name} maxLength={100} placeholder={t('Name this search')}
            aria-label={t('Name this search')} onChange={(event) => setName(event.target.value)} />
          <button type="submit" disabled={busy || !name.trim()}>{t('Save search')}</button>
        </form>
      )}
    </nav>
  )
}
