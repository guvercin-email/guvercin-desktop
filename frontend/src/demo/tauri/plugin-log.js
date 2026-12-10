// Browser stand-in for `@tauri-apps/plugin-log`. The console already is the
// terminal here, so forwarding would only duplicate every line.

const noop = async () => {}

export const trace = noop
export const debug = noop
export const info = noop
export const warn = noop
export const error = noop
export const attachConsole = async () => async () => {}
export const attachLogger = async () => async () => {}

export default { trace, debug, info, warn, error, attachConsole, attachLogger }
