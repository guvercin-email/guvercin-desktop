// Browser stand-in for `@tauri-apps/plugin-process`.
export async function relaunch() {
  window.location.reload()
}

export async function exit() {}

export default { relaunch, exit }
