// Browser stand-in for `@tauri-apps/api/webviewWindow`.
//
// The label decides which shell App.jsx renders. On the web everything lives in
// the one page, so the label is always the main window's.

import { getCurrentWindow } from './window.js'

export function getCurrentWebviewWindow() {
  return getCurrentWindow()
}

export class WebviewWindow {
  constructor(label) {
    this.label = label
  }

  static getByLabel() {
    return null
  }

  async listen() {
    return async () => {}
  }

  async close() {}
  async setFocus() {}
}

export default { getCurrentWebviewWindow, WebviewWindow }
