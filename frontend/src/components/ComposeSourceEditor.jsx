import Editor, { loader } from '@monaco-editor/react'
import * as monaco from 'monaco-editor/editor.js'
import 'monaco-editor/features/register.all.js'
import 'monaco-editor/languages/definitions/html/register.js'
import 'monaco-editor/language/html/monaco.contribution.js'
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker'
import HtmlWorker from 'monaco-editor/language/html/html.worker.js?worker'

globalThis.MonacoEnvironment = {
    getWorker(_moduleId, label) {
        return label === 'html' ? new HtmlWorker() : new EditorWorker()
    },
}

loader.config({ monaco })

export default Editor
