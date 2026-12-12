// Stands in for monaco-editor's `internal/common/workers.js` in production
// builds (see vite.config.js). The original also imports every editor feature,
// so the HTML language service alone would undo the trimmed list in
// ComposeSourceEditor.jsx.
import { editor } from 'monaco-editor/editor.js'

export function createWebWorker({ label = 'monaco-editor-worker', createData, host, keepIdleModels }) {
    const worker = Promise.resolve(globalThis.MonacoEnvironment.getWorker('workerMain.js', label)).then((instance) => {
        instance.postMessage('ignore')
        instance.postMessage(createData)
        return instance
    })
    return editor.createWebWorker({ worker, host, keepIdleModels })
}
