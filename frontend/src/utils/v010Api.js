import { apiFetch } from './api.js'
import { isDesktopRuntime } from './runtime.js'

/**
 * @typedef {Record<string, unknown>} Fields
 * @typedef {{signal?: AbortSignal}} Options
 * @typedef {{start:string,end:string}} Interval
 * @typedef {{sessionUrl:string,token:string}} Session
 * @typedef {{accessToken:string,scopes?:string[]}} Graph
 * @typedef {{ok:true,data:unknown}|{ok:false,reason:'demo'|'offline'}} Result
 */
/**
 * @template T
 * @typedef {(input:T, options?:Options)=>Promise<Result>} Post
 */

// Demo views must never send mail, tokens or keys to the loopback fallback.
// Keep validation errors and cancellation distinct from backend unavailability.
/** @param {string} route @returns {Post<unknown>} */
function post(route) {
    return async (input, { signal } = {}) => {
        signal?.throwIfAborted()
        if (!isDesktopRuntime()) return { ok: false, reason: 'demo' }
        const body = JSON.stringify(input)
        let response
        try {
            response = await apiFetch(`/api/${route}`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body, signal, cache: 'no-store', redirect: 'error',
            })
        } catch (error) {
            if (signal?.aborted || error?.name === 'AbortError') throw error
            return { ok: false, reason: 'offline' }
        }
        if (!response.ok) {
            const details = await response.json().catch(() => null)
            throw Object.assign(new Error(details?.message || `Request failed (${response.status})`),
                { status: response.status, details })
        }
        return { ok: true, data: await response.json() }
    }
}

/** @type {Post<{sessionUrl:string,apiUrl?:string}>} */
export const validateJmapUrl = post('jmap/validate-url')
/** @type {Post<{sessionUrl:string,token?:string,sessionDocument?:Fields}>} */
export const discoverJmap = post('jmap/discover')
/** @type {Post<Session>} */
export const listJmapMailboxes = post('jmap/mailboxes')
/** @type {Post<Session & {sinceState:string,maxChanges?:number}>} */
export const syncJmapChanges = post('jmap/sync/changes')
/** @type {Post<Session & {mailboxId?:string,position?:number,limit?:number,ids?:string[]}>} */
export const previewJmapMessages = post('jmap/messages/preview')
/** @type {Post<Fields & {operation:string,accountId:string}>} */
export const buildJmapRequest = post('jmap/requests/build')
/** @type {Post<Fields & {operation:string,accountId:string,response:Fields}>} */
export const validateJmapResponse = post('jmap/responses/validate')

/** @type {Post<Partial<Graph> & {operation?:string,cursorUrl?:string,resourceId?:string}>} */
export const validateGraph = post('ms-graph/validate')
/** @type {Post<Graph & {parentId?:string,folderId?:string,nextLink?:string}>} */
export const listGraphFolders = post('ms-graph/folders')
/** @type {Post<{payload:Fields}>} */
export const parseGraphFolders = post('ms-graph/folders/parse')
/** @type {Post<Graph & {folderId?:string,cursorUrl?:string}>} */
export const syncGraphDelta = post('ms-graph/delta')
/** @type {Post<{payload:Fields}>} */
export const parseGraphDelta = post('ms-graph/delta/parse')
/** @type {Post<Graph & {messageId:string,includeMime?:boolean,maxMimeBytes?:number}>} */
export const fetchGraphMessage = post('ms-graph/messages/fetch')
/** @type {Post<{payload:Fields}>} */
export const parseGraphMessage = post('ms-graph/messages/parse')

/** @type {Post<{rangeStart:string,rangeEnd:string,busy:Interval[],workingHours:Fields,durationMinutes:number,maxResults:number,bufferMinutes?:number,timezoneOffsetMinutes?:number}>} */
export const findSlots = post('calendar/slots/find')
/** @type {Post<{proposed:Interval,busy:Interval[]}>} */
export const checkSlotConflicts = post('calendar/slots/conflicts')
/** @type {Post<{slots:Interval[],locale:string,timezoneOffsetMinutes?:number}>} */
export const summarizeSlots = post('calendar/slots/summary')
/** @type {Post<{ics:string}>} */
export const parseIcs = post('calendar/ics/parse')
/** @type {Post<{ics:string,attendeeEmail:string,partstat:string,comment?:string}>} */
export const replyIcs = post('calendar/ics/reply')

/** @type {Post<{contacts:Fields[]}>} */
export const scanContactDuplicates = post('contacts/dedupe/scan')
/** @type {Post<{contacts:Fields[]}>} */
export const previewContactMerge = post('contacts/dedupe/merge-preview')
/** @type {Post<{rule:Fields}>} */
export const validateRule = post('rules/v2/validate')
/** @type {Post<{rule:Fields,messages:Fields[]}>} */
export const dryRunRule = post('rules/v2/dry-run')
/** @type {Post<{attachments:Fields[]}>} */
export const summarizeAttachments = post('attachments/index/summarize')
/** @type {Post<{attachments:Fields[]}>} */
export const findDuplicateAttachments = post('attachments/index/duplicates')
/** @type {Post<{rawHeaders:string}>} */
export const analyzeHeaders = post('security/headers/analyze')
/** @type {Post<{manifest:Fields,actualChecksums:Record<string,string>}>} */
export const verifyManifest = post('backup/verify-manifest')
/** @type {Post<{key:Fields,now?:number}>} */
export const evaluatePgpKey = post('pgp/health/evaluate')
/** @type {Post<{keys:Fields[],now?:number}>} */
export const summarizeKeyring = post('pgp/health/keyring-summary')

/** @type {Post<{signature?:Fields,html?:string,text?:string,context?:Record<string,string>}>} */
export const renderSignature = post('signatures/render')
/** @type {Post<{signatures:Fields[],accountId?:string|number,recipientDomains?:string[],isReply?:boolean}>} */
export const selectSignature = post('signatures/select')
/** @type {Post<{nowMs:number,targetMs:number,userTzOffsetMin?:number,recipientTzOffsetMin?:number,minLeadMs?:number,maxHorizonDays?:number}>} */
export const validateSchedule = post('compose/schedule/validate')
/** @type {Post<{nowMs:number,items:Fields[],userTzOffsetMin?:number,isOnline?:boolean}>} */
export const groupSchedule = post('compose/schedule/group')
/** @type {Post<{samples:Fields[]}>} */
export const summarizePrivacyReport = post('privacy/report/summarize')
/** @type {Post<{messages:Fields[],current_index?:number}>} */
export const buildThreadTimeline = post('mail/thread/timeline')
/** @type {Post<{messages:Fields[],options?:Fields}>} */
export const buildPrintView = post('mail/print/build')
/** @type {Post<{body:string,shortcut?:string,context?:Fields}>} */
export const expandSnippet = post('snippets/expand')
/** @type {Post<{text:string,cursorPos:number,shortcuts?:string[]}>} */
export const matchSnippets = post('snippets/match')
/** @type {Post<{files:Fields[],available_bytes?:number}>} */
export const planMigration = post('import/migration/plan')
/** @type {Post<{bindings:Fields[],version?:number}>} */
export const validateShortcuts = post('shortcuts/validate')
