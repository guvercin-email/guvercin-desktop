// Browser stand-in for `@tauri-apps/api/window`.

const noop = async () => {}

const appWindow = {
  label: 'main',
  async isFocused() {
    return document.hasFocus()
  },
  async isVisible() {
    return document.visibilityState === 'visible'
  },
  async isMaximized() {
    return false
  },
  async isFullscreen() {
    return !!document.fullscreenElement
  },
  async setTitle(title) {
    document.title = title
  },
  async onCloseRequested() {
    return noop
  },
  async onFocusChanged() {
    return noop
  },
  async listen() {
    return noop
  },
  show: noop,
  hide: noop,
  close: noop,
  destroy: noop,
  minimize: noop,
  maximize: noop,
  unmaximize: noop,
  setFocus: noop,
  setFullscreen: noop,
  setSize: noop,
  setPosition: noop,
  center: noop,
}

export function getCurrentWindow() {
  return appWindow
}

export const getCurrent = getCurrentWindow
export const appWindowStub = appWindow

export class Window {
  constructor(label) {
    this.label = label
  }
}

export const LogicalSize = class { constructor(width, height) { this.width = width; this.height = height } }
export const LogicalPosition = class { constructor(x, y) { this.x = x; this.y = y } }
export const PhysicalSize = LogicalSize
export const PhysicalPosition = LogicalPosition

export default { getCurrentWindow, getCurrent, Window }
