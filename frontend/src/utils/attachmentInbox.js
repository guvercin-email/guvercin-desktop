import { invoke } from '@tauri-apps/api/core'

let initialized = false

// The native side owns the launch queue and handles protocol links.
export async function initAttachmentInbox() {
  if (initialized || typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return
  initialized = true

  try {
    await invoke('attach_files_to_compose')
  } catch (error) {
    console.error('Failed to read the launch attachments:', error)
  }
}
