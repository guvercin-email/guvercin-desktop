import { useId, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { finishPrompt, getActivePrompt, subscribeToPrompts } from '../utils/dialog.js'
import { createFocusTrap } from '../utils/focusTrap.js'
import './PromptModal.css'

export default function PromptModal() {
  const prompt = useSyncExternalStore(subscribeToPrompts, getActivePrompt)
  const dialogRef = useRef(null)
  const inputRef = useRef(null)
  const labelId = useId()
  const { t } = useTranslation()

  useLayoutEffect(() => {
    if (!prompt) return
    const dialog = dialogRef.current
    if (!dialog.open) dialog.showModal()
    const releaseTrap = createFocusTrap(dialog, {
      onEscape: () => {
        if (dialog.open) dialog.close()
        finishPrompt(prompt.id, null)
      },
    })
    inputRef.current?.focus()
    inputRef.current?.select()
    return () => {
      releaseTrap()
      if (dialog.open) dialog.close()
    }
  }, [prompt])

  if (!prompt) return null

  const finish = (value) => {
    dialogRef.current.close()
    finishPrompt(prompt.id, value)
  }

  return (
    <dialog
      ref={dialogRef}
      className="prompt-modal"
      aria-labelledby={labelId}
      onKeyDown={(event) => {
        if (event.key !== 'Tab' && event.key !== 'Escape') {
          event.stopPropagation()
        }
      }}
      onCancel={(event) => {
        event.preventDefault()
        finish(null)
      }}
    >
      <form key={prompt.id} onSubmit={(event) => {
        event.preventDefault()
        finish(inputRef.current.value)
      }}>
        <label id={labelId} htmlFor={`${labelId}-input`}>{prompt.message}</label>
        <input
          id={`${labelId}-input`}
          ref={inputRef}
          type="text"
          defaultValue={prompt.defaultValue}
        />
        <div className="prompt-modal__actions">
          <button type="button" onClick={() => finish(null)}>{t('Cancel')}</button>
          <button type="submit">{t('OK')}</button>
        </div>
      </form>
    </dialog>
  )
}
