use crate::offline_search_helpers::fold_for_search;
use std::{
    collections::{HashMap, VecDeque},
    io::{self, BufRead, BufReader, Read, Write},
    net::TcpStream,
    sync::{Arc, Mutex},
};

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use chrono::{DateTime, Datelike, Duration, NaiveDate};
use native_tls::TlsConnector;
use tracing::{info, warn};

use crate::mail_models::{
    merge_mailbox_label_into_preview, AdvancedSearchRequest, AttachmentInfo, MailContent,
    MailPreview, MailSearchPreview, MailboxEntry, ReadStatus, SearchScope,
};
use mailparse::{
    addrparse_header, parse_headers, parse_mail, DispositionType, MailAddr, MailHeaderMap,
    ParsedMail,
};

fn parse_threading_headers(headers: &[mailparse::MailHeader<'_>]) -> (String, String, String) {
    let message_id = headers
        .get_first_value("Message-ID")
        .unwrap_or_default()
        .trim()
        .to_string();
    let in_reply_to = headers
        .get_first_value("In-Reply-To")
        .unwrap_or_default()
        .trim()
        .to_string();
    let references = headers
        .get_first_value("References")
        .unwrap_or_default()
        .trim()
        .to_string();
    (message_id, in_reply_to, references)
}

type SharedSession = Arc<Mutex<ImapSession>>;

struct Connection {
    session: SharedSession,
    socket: Option<TcpStream>,
}

impl Connection {
    fn interrupt(&self) {
        if let Some(socket) = &self.socket {
            let _ = socket.shutdown(std::net::Shutdown::Both);
        }
    }
}

pub struct ImapState {
    sessions: Mutex<HashMap<i64, Connection>>,
}

impl ImapState {
    pub fn new() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
        }
    }

    fn insert_session_with_socket(
        &self,
        account_id: i64,
        session: ImapSession,
        socket: Option<TcpStream>,
    ) {
        let previous = self
            .sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(
                account_id,
                Connection {
                    session: Arc::new(Mutex::new(session)),
                    socket,
                },
            );
        if let Some(previous) = previous {
            previous.interrupt();
        }
    }

    fn session(&self, account_id: i64) -> Option<SharedSession> {
        self.sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&account_id)
            .map(|connection| connection.session.clone())
    }

    fn interrupt_session(&self, account_id: i64, expected: Option<&SharedSession>) {
        let sessions = self
            .sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(connection) = sessions.get(&account_id) {
            if expected.is_none_or(|expected| Arc::ptr_eq(&connection.session, expected)) {
                connection.interrupt();
            }
        }
    }

    fn discard_session(&self, account_id: i64, failed: &SharedSession) {
        let mut sessions = self
            .sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if sessions
            .get(&account_id)
            .is_some_and(|connection| Arc::ptr_eq(&connection.session, failed))
        {
            if let Some(connection) = sessions.remove(&account_id) {
                connection.interrupt();
            }
        }
    }

    #[cfg(test)]
    fn insert_session(&self, account_id: i64, session: ImapSession) {
        self.insert_session_with_socket(account_id, session, None);
    }
}

const UTF8_UID_SEARCH: &str = "UID SEARCH CHARSET UTF-8 ";

/// The IMAP client accepts a complete SEARCH command but provides no API for
/// synchronizing its literals. Buffer that generated command at the write
/// boundary and prepare IDLE continuations for the library's IDLE handler.
#[derive(Debug)]
pub(crate) struct ImapTransport<T> {
    io: BufReader<T>,
    search: Vec<u8>,
    responses: VecDeque<u8>,
    exchange_failed: bool,
    idle_starting: bool,
}

impl<T: Read + Write> ImapTransport<T> {
    fn new(io: T) -> Self {
        Self {
            io: BufReader::new(io),
            search: Vec::new(),
            responses: VecDeque::new(),
            exchange_failed: false,
            idle_starting: false,
        }
    }

    fn read_idle_continuation(&mut self) -> io::Result<()> {
        let mut line = Vec::new();
        loop {
            line.clear();
            self.io.by_ref().take(65_536).read_until(b'\n', &mut line)?;
            if !line.ends_with(b"\r\n") {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Incomplete IMAP IDLE response",
                ));
            }
            if line.starts_with(b"+") {
                // The imap crate requires the continuation first. Preserve
                // unsolicited changes that arrived before it for wait_while.
                for byte in line.into_iter().rev() {
                    self.responses.push_front(byte);
                }
                return Ok(());
            }
            if !line.starts_with(b"* ")
                || line
                    .get(2..6)
                    .is_some_and(|status| status.eq_ignore_ascii_case(b"BYE "))
                || self.responses.len() + line.len() > 1024 * 1024
            {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "IMAP IDLE ended before its continuation",
                ));
            }
            self.responses.extend(&line);
        }
    }

    fn flush_search(&mut self, search: &[u8]) -> io::Result<()> {
        let tag = search
            .split(|byte| *byte == b' ')
            .next()
            .unwrap_or_default();
        let mut lines = search.split_inclusive(|byte| *byte == b'\n').peekable();
        let mut response = Vec::new();

        while let Some(line) = lines.next() {
            self.io.get_mut().write_all(line)?;
            self.io.get_mut().flush()?;
            if lines.peek().is_none() {
                break;
            }

            loop {
                response.clear();
                self.io
                    .by_ref()
                    .take(65_536)
                    .read_until(b'\n', &mut response)?;
                if !response.ends_with(b"\r\n") {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "Incomplete IMAP literal continuation",
                    ));
                }
                if response.starts_with(b"+") {
                    break;
                }

                // Pass unsolicited responses and any tagged rejection to the
                // IMAP parser. No literal follows a tagged rejection.
                if self.responses.len() + response.len() > 1024 * 1024 {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "Too much IMAP data before the literal continuation",
                    ));
                }
                self.responses.extend(&response);
                if response.split(|byte| *byte == b' ').next() == Some(tag)
                    || response.starts_with(b"* BYE")
                {
                    return Ok(());
                }
            }
        }
        Ok(())
    }
}

impl<T: Read> Read for ImapTransport<T> {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        if self.responses.is_empty() {
            self.io.read(output)
        } else {
            self.responses.read(output)
        }
    }
}

impl<T: Read + Write> Write for ImapTransport<T> {
    fn write(&mut self, input: &[u8]) -> io::Result<usize> {
        if self.exchange_failed {
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "IMAP exchange was interrupted",
            ));
        }
        let mut words = input.splitn(2, |byte| *byte == b' ');
        let tagged = words
            .next()
            .and_then(|tag| tag.strip_prefix(b"a"))
            .is_some_and(|digits| !digits.is_empty() && digits.iter().all(u8::is_ascii_digit));
        let command = tagged.then(|| words.next()).flatten();
        let utf8_search =
            command.is_some_and(|command| command.starts_with(UTF8_UID_SEARCH.as_bytes()));
        self.idle_starting |= command == Some(b"IDLE\r\n");
        if !self.search.is_empty() || utf8_search {
            self.search.extend_from_slice(input);
            Ok(input.len())
        } else {
            self.io.get_mut().write(input)
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        if std::mem::take(&mut self.idle_starting) {
            let result = self
                .io
                .get_mut()
                .flush()
                .and_then(|()| self.read_idle_continuation());
            self.exchange_failed = result.is_err();
            result
        } else if self.search.is_empty() {
            self.io.get_mut().flush()
        } else {
            let search = std::mem::take(&mut self.search);
            let result = self.flush_search(&search);
            self.exchange_failed = result.is_err();
            result
        }
    }
}

impl imap::extensions::idle::SetReadTimeout for ImapTransport<TcpStream> {
    fn set_read_timeout(
        &mut self,
        timeout: Option<std::time::Duration>,
    ) -> imap::error::Result<()> {
        TcpStream::set_read_timeout(
            self.io.get_mut(),
            timeout.or(Some(std::time::Duration::from_secs(15))),
        )
        .map_err(imap::Error::Io)
    }
}

impl imap::extensions::idle::SetReadTimeout for ImapTransport<native_tls::TlsStream<TcpStream>> {
    fn set_read_timeout(
        &mut self,
        timeout: Option<std::time::Duration>,
    ) -> imap::error::Result<()> {
        self.io
            .get_mut()
            .get_ref()
            .set_read_timeout(timeout.or(Some(std::time::Duration::from_secs(15))))
            .map_err(imap::Error::Io)
    }
}

/// Result of one RFC 2177 IDLE round on a dedicated connection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum IdleWait {
    /// The server reported EXISTS, EXPUNGE, FETCH, RECENT or VANISHED, or the
    /// message count changed since the previous round.
    Changed,
    /// The refresh interval elapsed without a change. The caller re-IDLEs.
    TimedOut,
    /// The server does not advertise IDLE. The caller stays on polling.
    Unsupported,
}

/// Whether an unsolicited response received while idling means the mailbox
/// content changed and an incremental sync is due.
pub(crate) fn is_mailbox_change(response: &imap::types::UnsolicitedResponse) -> bool {
    use imap::types::UnsolicitedResponse as R;
    matches!(
        response,
        R::Exists(_) | R::Expunge(_) | R::Fetch { .. } | R::Recent(_) | R::Vanished { .. }
    )
}

// The upstream parser can panic on a malformed unsolicited response. Catch
// that inside the session lock so cleanup can interrupt and discard the socket.
fn guard_idle_parser<T>(read: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(read))
        .unwrap_or_else(|_| Err("IMAP server sent an invalid IDLE response".into()))
}

/// UIDVALIDITY and message count last seen on a watched mailbox.
pub(crate) type IdleMailboxState = Option<(Option<u32>, u32)>;

/// Run one IDLE round on `mailbox`: check CAPABILITY, EXAMINE, IDLE until a
/// change or `refresh` elapses, then DONE. Track both UIDVALIDITY and message
/// count across rounds so changes between rounds trigger a refresh.
///
/// A blocked round is ended from another thread with [`interrupt`].
pub(crate) fn idle_wait(
    state: &Arc<ImapState>,
    account_id: i64,
    mailbox: &str,
    refresh: std::time::Duration,
    known_mailbox: &mut IdleMailboxState,
) -> Result<IdleWait, String> {
    use imap::extensions::idle::{SetReadTimeout, WaitOutcome};
    use imap::types::UnsolicitedResponse;

    fn wait<T: Read + Write + SetReadTimeout>(
        session: &mut imap::Session<T>,
        mailbox: &str,
        refresh: std::time::Duration,
        known_mailbox: &mut IdleMailboxState,
    ) -> Result<IdleWait, String> {
        let capabilities = session.capabilities().map_err(|error| error.to_string())?;
        if !capabilities.has_str("IDLE") {
            return Ok(IdleWait::Unsupported);
        }
        let selected = session
            .examine(crate::imap_utf7::encode(mailbox))
            .map_err(|error| error.to_string())?;
        let current = (selected.uid_validity, selected.exists);
        let previous = known_mailbox.replace(current);
        let unsolicited_change = session
            .take_all_unsolicited()
            .any(|response| is_mailbox_change(&response));
        if unsolicited_change || previous.is_some_and(|known| known != current) {
            return Ok(IdleWait::Changed);
        }
        let mut closed = false;
        let mut exists = selected.exists;
        let outcome = session
            .idle()
            .timeout(refresh)
            .keepalive(false)
            .wait_while(|response| {
                if let UnsolicitedResponse::Exists(count) = response {
                    exists = count;
                }
                if matches!(response, UnsolicitedResponse::Bye { .. }) {
                    closed = true;
                    return false;
                }
                !is_mailbox_change(&response)
            })
            .map_err(|error| error.to_string())?;
        *known_mailbox = Some((selected.uid_validity, exists));
        if closed {
            return Err("IMAP server closed the IDLE connection".into());
        }
        Ok(match outcome {
            WaitOutcome::MailboxChanged => IdleWait::Changed,
            WaitOutcome::TimedOut => IdleWait::TimedOut,
        })
    }

    let shared = state.session(account_id).ok_or("No IMAP session")?;
    let mut session = shared.lock().map_err(|error| error.to_string())?;
    let outcome = guard_idle_parser(|| match &mut *session {
        ImapSession::Plain(session) => wait(session, mailbox, refresh, known_mailbox),
        ImapSession::Tls(session) => wait(session, mailbox, refresh, known_mailbox),
    });
    if outcome.is_err() {
        state.interrupt_session(account_id, Some(&shared));
    }
    outcome
}

/// Unblock any read in progress on the account's connection, such as an IDLE
/// wait, by shutting its socket down. The session must then be discarded.
pub(crate) fn interrupt(state: &Arc<ImapState>, account_id: i64) {
    state.interrupt_session(account_id, None);
}

enum ImapSession {
    Plain(imap::Session<ImapTransport<TcpStream>>),
    Tls(imap::Session<ImapTransport<native_tls::TlsStream<TcpStream>>>),
}

pub struct MoveError {
    pub message: String,
    pub outcome_uncertain: bool,
}

impl From<String> for MoveError {
    fn from(message: String) -> Self {
        Self {
            message,
            outcome_uncertain: false,
        }
    }
}

impl MoveError {
    fn after_mutation(error: imap::Error) -> Self {
        let outcome_uncertain = !matches!(
            error,
            imap::Error::No(_) | imap::Error::Bad(_) | imap::Error::Validate(_)
        );
        Self {
            message: error.to_string(),
            outcome_uncertain,
        }
    }
}

fn move_uid<T: Read + Write>(
    session: &mut imap::Session<T>,
    uid: &str,
    destination: &str,
) -> Result<(), MoveError> {
    let capabilities = session.capabilities().map_err(|error| error.to_string())?;
    if capabilities.has_str("MOVE") || capabilities.has_str("IMAP4rev2") {
        return session
            .uid_mv(uid, destination)
            .map_err(MoveError::after_mutation);
    }
    if !capabilities.has_str("UIDPLUS") {
        return Err(
            "Server does not support UID MOVE or UIDPLUS for a targeted move"
                .to_string()
                .into(),
        );
    }

    session
        .uid_copy(uid, quote_imap_string(destination))
        .map_err(MoveError::after_mutation)?;
    let finish = session
        .uid_store(uid, "+FLAGS.SILENT (\\Deleted)")
        .and_then(|_| session.uid_expunge(uid));
    finish.map_err(|error| MoveError {
        message: format!(
            "IMAP copied the message, but source removal could not be confirmed: {error}"
        ),
        outcome_uncertain: true,
    })?;
    Ok(())
}

/// Permanently removes one message with a targeted `UID EXPUNGE`.
///
/// This is irreversible. Clients must route a normal "Delete" through a move
/// to the Trash folder (`move_uid`) and only queue `QueuedMailAction::Delete`
/// after an explicit, confirmed "Permanent Delete" (typically for messages
/// already in Trash/Spam). The expunge is always scoped to `uid` so other
/// `\Deleted` messages in the mailbox are never purged as a side effect.
fn delete_uid<T: Read + Write>(session: &mut imap::Session<T>, uid: &str) -> Result<(), String> {
    let capabilities = session.capabilities().map_err(|error| error.to_string())?;
    if !capabilities.has_str("UIDPLUS") && !capabilities.has_str("IMAP4rev2") {
        return Err("Server does not support targeted UID EXPUNGE".to_string());
    }

    session
        .uid_store(uid, "+FLAGS.SILENT (\\Deleted)")
        .map_err(|error| error.to_string())?;
    session
        .uid_expunge(uid)
        .map_err(|error| error.to_string())?;
    Ok(())
}

impl ImapSession {
    fn noop(&mut self) -> Result<(), String> {
        let result = match self {
            ImapSession::Plain(s) => s.noop(),
            ImapSession::Tls(s) => s.noop(),
        };
        result.map(|_| ()).map_err(|e| format!("{e}"))
    }

    fn list_mailboxes(&mut self) -> Vec<String> {
        self.list_mailboxes_detailed()
            .into_iter()
            .map(|entry| entry.name)
            .collect()
    }

    /// List mailboxes together with their SPECIAL-USE role and selectability,
    /// so the UI can present Gmail's special folders like a native client does.
    fn list_mailboxes_detailed(&mut self) -> Vec<MailboxEntry> {
        match self.list_folder_entries() {
            Ok(entries) => entries.into_iter().map(|(entry, _)| entry).collect(),
            Err(e) => {
                warn!("list_mailboxes error: {e}");
                vec![]
            }
        }
    }

    fn list_folder_entries(&mut self) -> imap::Result<Vec<(MailboxEntry, Option<String>)>> {
        let names = match self {
            ImapSession::Plain(s) => s.list(Some(""), Some("*")),
            ImapSession::Tls(s) => s.list(Some(""), Some("*")),
        }?;
        Ok(names
            .iter()
            .map(|n| {
                let name = crate::imap_utf7::decode(n.name());
                let name = crate::mail_models::mailbox_identity(&name).to_string();
                let mut role = None;
                let mut selectable = true;
                for attr in n.attributes() {
                    match attr {
                        imap_proto::NameAttribute::NoSelect => selectable = false,
                        imap_proto::NameAttribute::All => role = Some("all".to_owned()),
                        imap_proto::NameAttribute::Archive => role = Some("archive".to_owned()),
                        imap_proto::NameAttribute::Drafts => role = Some("drafts".to_owned()),
                        imap_proto::NameAttribute::Flagged => role = Some("flagged".to_owned()),
                        imap_proto::NameAttribute::Junk => role = Some("junk".to_owned()),
                        imap_proto::NameAttribute::Sent => role = Some("sent".to_owned()),
                        imap_proto::NameAttribute::Trash => role = Some("trash".to_owned()),
                        imap_proto::NameAttribute::Extension(value) if role.is_none() => {
                            role = special_use_role(value);
                        }
                        _ => {}
                    }
                }
                // INBOX has no SPECIAL-USE flag but is always the inbox.
                if role.is_none() && name.eq_ignore_ascii_case("INBOX") {
                    role = Some("inbox".to_string());
                }
                (
                    MailboxEntry {
                        name,
                        role,
                        selectable,
                    },
                    n.delimiter().map(str::to_owned),
                )
            })
            .collect())
    }

    fn select_mailbox_info(&mut self, name: &str) -> Result<imap::types::Mailbox, String> {
        self.select_mailbox_response(name)
            .map_err(|error| error.to_string())
    }

    fn select_mailbox_response(&mut self, name: &str) -> imap::error::Result<imap::types::Mailbox> {
        let name = crate::imap_utf7::encode(name);
        match self {
            ImapSession::Plain(s) => s.select(&name),
            ImapSession::Tls(s) => s.select(&name),
        }
    }

    fn fetch_headers(
        &mut self,
        sequence: &str,
        uid_validity: Option<u32>,
    ) -> Result<Vec<MailPreview>, String> {
        let data = match self {
            ImapSession::Plain(s) => s.fetch(
                sequence,
                "(BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID IN-REPLY-TO REFERENCES CONTENT-TYPE IMPORTANCE X-PRIORITY KEYWORDS X-CATEGORY)] FLAGS UID RFC822.SIZE)",
            ),
            ImapSession::Tls(s) => s.fetch(
                sequence,
                "(BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID IN-REPLY-TO REFERENCES CONTENT-TYPE IMPORTANCE X-PRIORITY KEYWORDS X-CATEGORY)] FLAGS UID RFC822.SIZE)",
            ),
        };

        let fetches = data.map_err(|error| format!("IMAP FETCH failed: {error}"))?;

        let mut previews = Vec::new();
        for msg in fetches.iter() {
            let Some(uid) = msg.uid else {
                warn!("fetch_headers returned a message without UID");
                continue;
            };
            let uid = uid.to_string();
            let seen = msg
                .flags()
                .iter()
                .any(|f| matches!(f, imap::types::Flag::Seen));
            let flagged = msg
                .flags()
                .iter()
                .any(|f| matches!(f, imap::types::Flag::Flagged));

            let mut labels = Vec::new();
            for f in msg.flags().iter() {
                if let imap::types::Flag::Custom(s) = f {
                    let keyword = s.to_string();
                    if !labels.contains(&keyword) {
                        labels.push(keyword);
                    }
                }
            }

            if let Some(header_bytes) = msg.header() {
                let parsed_headers = match parse_headers(header_bytes) {
                    Ok((headers, _)) => headers,
                    Err(_) => Vec::new(),
                };

                let subject = parsed_headers
                    .get_first_value("Subject")
                    .unwrap_or_default();
                let from_raw = parsed_headers.get_first_value("From").unwrap_or_default();
                let recipient_to = parsed_headers.get_first_value("To").unwrap_or_default();
                let date = parsed_headers.get_first_value("Date").unwrap_or_default();
                let (message_id, in_reply_to, references) =
                    parse_threading_headers(&parsed_headers);
                let content_type = parse_content_type(
                    &parsed_headers
                        .get_first_value("Content-Type")
                        .unwrap_or_default(),
                );
                let importance = parse_importance_from_headers(&parsed_headers);
                let category = parse_category_from_headers(&parsed_headers);

                for h_label in parse_labels_from_headers(&parsed_headers) {
                    if !labels.contains(&h_label) {
                        labels.push(h_label);
                    }
                }
                let (name, address) = split_from(&from_raw);

                previews.push(MailPreview {
                    uid_validity,
                    id: uid,
                    message_id,
                    in_reply_to,
                    references,
                    name,
                    address,
                    subject,
                    date,
                    seen,
                    flagged,
                    recipient_to,
                    size: msg.size.unwrap_or(0) as usize,
                    importance,
                    content_type,
                    category,
                    labels,
                    preview_snippet: None,
                });
            }
        }
        Ok(previews)
    }

    fn uid_fetch_raw_body(
        &mut self,
        uid: u32,
        query: &str,
    ) -> Result<Option<Vec<u8>>, BodyFetchError> {
        let uid_set = uid.to_string();
        let fetches = match self {
            ImapSession::Plain(s) => s.uid_fetch(&uid_set, query),
            ImapSession::Tls(s) => s.uid_fetch(&uid_set, query),
        }?;
        for msg in fetches.iter().filter(|msg| msg.uid == Some(uid)) {
            if let Some(body) = msg.body() {
                if msg.size.is_some_and(|size| size as usize != body.len()) {
                    return Err(BodyFetchError::Incomplete);
                }
                return Ok(Some(body.to_vec()));
            }
        }
        Ok(None)
    }

    fn fetch_mail_raw(&mut self, uid: &str) -> Option<Vec<u8>> {
        let uid = uid.parse().ok()?;
        self.fetch_body(uid)
            .ok()
            .flatten()
            .filter(|raw| !raw.is_empty())
    }

    fn fetch_body(&mut self, uid: u32) -> Result<Option<Vec<u8>>, BodyFetchError> {
        match self.uid_fetch_raw_body(uid, "(UID BODY.PEEK[] RFC822.SIZE)") {
            Ok(Some(body)) => Ok(Some(body)),
            Ok(None) | Err(BodyFetchError::Imap(imap::Error::Bad(_) | imap::Error::No(_))) => {
                self.uid_fetch_raw_body(uid, "(UID BODY.PEEK[])")
            }
            Err(error) => Err(error),
        }
    }

    fn uid_store_flag(&mut self, uid: &str, flag: &str, add: bool) -> Result<(), String> {
        let op = if add {
            format!("+FLAGS ({flag})")
        } else {
            format!("-FLAGS ({flag})")
        };
        let res = match self {
            ImapSession::Plain(s) => s.uid_store(uid, &op),
            ImapSession::Tls(s) => s.uid_store(uid, &op),
        };
        res.map(|_| ()).map_err(|e| format!("{e}"))
    }

    fn uid_store_keyword(&mut self, uid: &str, keyword: &str, add: bool) -> Result<(), String> {
        let keyword = keyword.trim();
        if !is_imap_keyword(keyword) {
            return Err(format!(
                "Label \"{keyword}\" contains characters not supported by IMAP keywords"
            ));
        }

        let op = if add {
            format!("+FLAGS ({keyword})")
        } else {
            format!("-FLAGS ({keyword})")
        };
        let res = match self {
            ImapSession::Plain(s) => s.uid_store(uid, &op),
            ImapSession::Tls(s) => s.uid_store(uid, &op),
        };
        res.map(|_| ()).map_err(|e| format!("{e}"))
    }

    fn uid_move_to(&mut self, uid: &str, folder: &str) -> Result<(), MoveError> {
        let folder = crate::imap_utf7::encode(folder);
        match self {
            ImapSession::Plain(session) => move_uid(session, uid, &folder),
            ImapSession::Tls(session) => move_uid(session, uid, &folder),
        }
    }

    fn uid_delete(&mut self, uid: &str) -> Result<(), String> {
        match self {
            ImapSession::Plain(session) => delete_uid(session, uid),
            ImapSession::Tls(session) => delete_uid(session, uid),
        }
    }

    fn search_new_uids(&mut self, since_uid: u32) -> Result<Vec<u32>, String> {
        let Some(first_uid) = since_uid.checked_add(1) else {
            return Ok(vec![]);
        };
        let mut uids = self.uid_search_query(&format!("UID {first_uid}:*"))?;
        // IMAP sequence ranges are bidirectional. '*' can match the last
        // message even when first_uid is beyond the highest UID.
        uids.retain(|uid| *uid >= first_uid);
        uids.reverse();
        Ok(uids)
    }

    fn uid_search_query(&mut self, query: &str) -> Result<Vec<u32>, String> {
        let result = match self {
            ImapSession::Plain(s) => s.uid_search(query),
            ImapSession::Tls(s) => s.uid_search(query),
        };
        match result {
            Ok(set) => {
                let mut v: Vec<u32> = set.into_iter().collect();
                v.sort_unstable();
                Ok(v)
            }
            Err(e) => Err(format!("{e}")),
        }
    }

    fn fetch_headers_by_uid_set(
        &mut self,
        uid_set: &str,
        uid_validity: Option<u32>,
        account_id: i64,
        mailbox: &str,
    ) -> Result<Vec<MailPreview>, String> {
        let data = match self {
            ImapSession::Plain(s) => s.uid_fetch(
                uid_set,
                "(BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID IN-REPLY-TO REFERENCES CONTENT-TYPE IMPORTANCE X-PRIORITY KEYWORDS X-CATEGORY)] FLAGS UID RFC822.SIZE)",
            ),
            ImapSession::Tls(s) => s.uid_fetch(
                uid_set,
                "(BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID IN-REPLY-TO REFERENCES CONTENT-TYPE IMPORTANCE X-PRIORITY KEYWORDS X-CATEGORY)] FLAGS UID RFC822.SIZE)",
            ),
        };

        let fetches = data.map_err(|error| format!("UID FETCH failed in {mailbox}: {error}"))?;

        let requested: std::collections::HashSet<_> = uid_set.split(',').collect();
        let mut previews = Vec::new();
        for msg in fetches.iter() {
            let Some(uid) = msg.uid else {
                warn!(
                    "uid_fetch returned message without UID (account_id={}, mailbox={}, uid_set={}, seq={})",
                    account_id,
                    mailbox,
                    uid_set,
                    msg.message
                );
                continue;
            };
            let uid = uid.to_string();
            if !requested.contains(uid.as_str()) {
                continue;
            }
            let seen = msg
                .flags()
                .iter()
                .any(|f| matches!(f, imap::types::Flag::Seen));
            let flagged = msg
                .flags()
                .iter()
                .any(|f| matches!(f, imap::types::Flag::Flagged));

            let mut labels = Vec::new();
            for f in msg.flags().iter() {
                if let imap::types::Flag::Custom(s) = f {
                    let keyword = s.to_string();
                    if !labels.contains(&keyword) {
                        labels.push(keyword);
                    }
                }
            }

            if let Some(header_bytes) = msg.header() {
                let parsed_headers = match parse_headers(header_bytes) {
                    Ok((headers, _)) => headers,
                    Err(_) => Vec::new(),
                };

                let subject = parsed_headers
                    .get_first_value("Subject")
                    .unwrap_or_default();
                let from_raw = parsed_headers.get_first_value("From").unwrap_or_default();
                let recipient_to = parsed_headers.get_first_value("To").unwrap_or_default();
                let date = parsed_headers.get_first_value("Date").unwrap_or_default();
                let (message_id, in_reply_to, references) =
                    parse_threading_headers(&parsed_headers);
                let content_type = parse_content_type(
                    &parsed_headers
                        .get_first_value("Content-Type")
                        .unwrap_or_default(),
                );
                let importance = parse_importance_from_headers(&parsed_headers);
                let category = parse_category_from_headers(&parsed_headers);

                for h_label in parse_labels_from_headers(&parsed_headers) {
                    if !labels.contains(&h_label) {
                        labels.push(h_label);
                    }
                }
                let (name, address) = split_from(&from_raw);

                previews.push(MailPreview {
                    uid_validity,
                    id: uid,
                    message_id,
                    in_reply_to,
                    references,
                    name,
                    address,
                    subject,
                    date,
                    seen,
                    flagged,
                    recipient_to,
                    size: msg.size.unwrap_or(0) as usize,
                    importance,
                    content_type,
                    category,
                    labels,
                    preview_snippet: None,
                });
            }
        }
        Ok(previews)
    }
}

#[cfg(test)]
mod threading_header_tests {
    use super::parse_threading_headers;
    use mailparse::parse_headers;

    #[test]
    fn extracts_message_id_reply_and_references() {
        let raw = b"Message-ID: <m1>\r\nIn-Reply-To: <m0>\r\nReferences: <m0> <m1>\r\n\r\n";
        let (headers, _) = parse_headers(raw).expect("parse_headers");
        let (message_id, in_reply_to, references) = parse_threading_headers(&headers);
        assert_eq!(message_id, "<m1>");
        assert_eq!(in_reply_to, "<m0>");
        assert_eq!(references, "<m0> <m1>");
    }
}

pub(crate) fn read_greeting<T: Read + Write>(client: &mut imap::Client<T>) -> Result<(), String> {
    let greeting = client.read_greeting().map_err(|error| error.to_string())?;
    let mut words = greeting.split(|byte| byte.is_ascii_whitespace());
    if greeting.ends_with(b"\r\n")
        && words.next() == Some(b"*")
        && words.next().is_some_and(|status| {
            status.eq_ignore_ascii_case(b"OK") || status.eq_ignore_ascii_case(b"PREAUTH")
        })
    {
        return Ok(());
    }
    Err("IMAP server did not send an OK or PREAUTH greeting".into())
}

pub(crate) fn connect_tcp(host: &str, port: u16) -> Result<TcpStream, String> {
    use std::{net::ToSocketAddrs, time::Duration};

    let timeout = Duration::from_secs(15);
    let addresses = (host, port).to_socket_addrs().map_err(|e| e.to_string())?;
    let mut last_error = "IMAP host has no addresses".to_string();
    for addr in addresses {
        match TcpStream::connect_timeout(&addr, timeout) {
            Ok(stream) => {
                stream
                    .set_read_timeout(Some(timeout))
                    .map_err(|e| e.to_string())?;
                stream
                    .set_write_timeout(Some(timeout))
                    .map_err(|e| e.to_string())?;
                return Ok(stream);
            }
            Err(error) => last_error = error.to_string(),
        }
    }
    Err(last_error)
}

pub(crate) fn connect_tls(
    host: &str,
    port: u16,
    tls: &TlsConnector,
    starttls: bool,
) -> Result<imap::Client<ImapTransport<native_tls::TlsStream<TcpStream>>>, String> {
    connect_tls_over(connect_tcp(host, port)?, host, tls, starttls)
}

type TlsClient = imap::Client<ImapTransport<native_tls::TlsStream<TcpStream>>>;

/// Like [`connect_tls`], also returning a clone of the TCP socket so the
/// session can later be interrupted.
fn connect_tls_with_socket(
    host: &str,
    port: u16,
    tls: &TlsConnector,
    starttls: bool,
) -> Result<(TlsClient, Option<TcpStream>), String> {
    let stream = connect_tcp(host, port)?;
    let socket = Some(stream.try_clone().map_err(|e| e.to_string())?);
    Ok((connect_tls_over(stream, host, tls, starttls)?, socket))
}

fn connect_tls_over(
    stream: TcpStream,
    host: &str,
    tls: &TlsConnector,
    starttls: bool,
) -> Result<TlsClient, String> {
    if starttls {
        let mut client = imap::Client::new(stream);
        read_greeting(&mut client)?;
        let mut stream = client.into_inner().map_err(|e| e.to_string())?;
        stream
            .write_all(b"guv-starttls STARTTLS\r\n")
            .map_err(|e| e.to_string())?;
        let mut reader = BufReader::new(&mut stream);
        let mut response = Vec::new();
        loop {
            response.clear();
            let length = reader
                .by_ref()
                .take(65_536)
                .read_until(b'\n', &mut response)
                .map_err(|e| e.to_string())?;
            if length == 0 || !response.ends_with(b"\r\n") {
                return Err("Incomplete IMAP STARTTLS response".into());
            }
            if response.starts_with(b"* ") && !response.starts_with(b"* BYE") {
                continue;
            }
            let mut words = response.split(|byte| byte.is_ascii_whitespace());
            if words.next() == Some(b"guv-starttls")
                && words
                    .next()
                    .is_some_and(|status| status.eq_ignore_ascii_case(b"OK"))
            {
                break;
            }
            return Err("IMAP server declined STARTTLS".into());
        }
        let mut client = imap::Client::new(ImapTransport::new(
            tls.connect(host, stream).map_err(|e| e.to_string())?,
        ));
        client.greeting_read = true;
        return Ok(client);
    }
    let mut client = imap::Client::new(ImapTransport::new(
        tls.connect(host, stream).map_err(|e| e.to_string())?,
    ));
    read_greeting(&mut client)?;
    Ok(client)
}

pub fn connect_and_login(
    state: &Arc<ImapState>,
    account_id: i64,
    email: &str,
    password: &str,
    imap_host: &str,
    imap_port: u16,
    ssl_mode: &str,
) -> Result<(), String> {
    let tls = TlsConnector::new().map_err(|e| format!("{e}"))?;

    let mode = crate::imap_client::parse_security_mode(ssl_mode)?;
    let (session, socket) = match mode {
        crate::imap_client::SecurityMode::Ssl => {
            let (client, socket) = connect_tls_with_socket(imap_host, imap_port, &tls, false)?;
            let s = client
                .login(email, password)
                .map_err(|(e, _)| format!("{e}"))?;
            (ImapSession::Tls(s), socket)
        }
        crate::imap_client::SecurityMode::StartTls => {
            let (client, socket) = connect_tls_with_socket(imap_host, imap_port, &tls, true)?;
            let s = client
                .login(email, password)
                .map_err(|(e, _)| format!("{e}"))?;
            (ImapSession::Tls(s), socket)
        }
        crate::imap_client::SecurityMode::None => {
            let tcp = connect_tcp(imap_host, imap_port)?;
            let socket = Some(tcp.try_clone().map_err(|e| e.to_string())?);
            let mut client = imap::Client::new(ImapTransport::new(tcp));
            read_greeting(&mut client)?;
            let s = client
                .login(email, password)
                .map_err(|(e, _)| format!("{e}"))?;
            (ImapSession::Plain(s), socket)
        }
    };

    state.insert_session_with_socket(account_id, session, socket);
    info!("IMAP session opened for account {account_id}");
    Ok(())
}

/// Open an IMAP session authenticating with SASL `XOAUTH2` (Gmail / OAuth2).
/// `access_token` must be a currently-valid OAuth2 access token.
pub fn connect_and_login_xoauth2(
    state: &Arc<ImapState>,
    account_id: i64,
    email: &str,
    access_token: &str,
    imap_host: &str,
    imap_port: u16,
    ssl_mode: &str,
) -> Result<(), String> {
    let tls = TlsConnector::new().map_err(|e| format!("{e}"))?;

    let auth = crate::imap_client::XOAuth2::new(email, access_token);

    let mode = crate::imap_client::parse_security_mode(ssl_mode)?;
    let (session, socket) = match mode {
        crate::imap_client::SecurityMode::StartTls => {
            let (client, socket) = connect_tls_with_socket(imap_host, imap_port, &tls, true)?;
            let s = client
                .authenticate("XOAUTH2", &auth)
                .map_err(|(e, _)| format!("{e}"))?;
            (ImapSession::Tls(s), socket)
        }
        crate::imap_client::SecurityMode::Ssl => {
            let (client, socket) = connect_tls_with_socket(imap_host, imap_port, &tls, false)?;
            let s = client
                .authenticate("XOAUTH2", &auth)
                .map_err(|(e, _)| format!("{e}"))?;
            (ImapSession::Tls(s), socket)
        }
        crate::imap_client::SecurityMode::None => {
            return Err("XOAUTH2 requires SSL or STARTTLS; NONE is not allowed.".to_string());
        }
    };

    state.insert_session_with_socket(account_id, session, socket);
    info!("IMAP XOAUTH2 session opened for account {account_id}");
    Ok(())
}

#[cfg(test)]
mod special_use_tests {
    use super::special_use_role;

    #[test]
    fn maps_known_attributes() {
        assert_eq!(special_use_role("\\Sent").as_deref(), Some("sent"));
        assert_eq!(special_use_role("\\Trash").as_deref(), Some("trash"));
        assert_eq!(special_use_role("\\All").as_deref(), Some("all"));
        assert_eq!(
            special_use_role("\\Important").as_deref(),
            Some("important")
        );
        assert_eq!(special_use_role("\\Junk").as_deref(), Some("junk"));
        assert_eq!(special_use_role("\\Flagged").as_deref(), Some("flagged"));
    }

    #[test]
    fn ignores_non_special_use_attributes() {
        assert_eq!(special_use_role("\\HasNoChildren"), None);
        assert_eq!(special_use_role("\\Marked"), None);
    }
}

/// Map an IMAP SPECIAL-USE attribute (e.g. `\Sent`) to a short role name.
fn special_use_role(attr: &str) -> Option<String> {
    let role = match attr.trim_start_matches('\\').to_ascii_lowercase().as_str() {
        "sent" => "sent",
        "drafts" => "drafts",
        "trash" => "trash",
        "junk" | "spam" => "junk",
        "all" => "all",
        "important" => "important",
        "flagged" => "flagged",
        "archive" => "archive",
        _ => return None,
    };
    Some(role.to_string())
}

pub fn list_mailboxes_detailed(state: &Arc<ImapState>, account_id: i64) -> Vec<MailboxEntry> {
    match state.session(account_id) {
        Some(session) => session
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .list_mailboxes_detailed(),
        None => {
            warn!("No IMAP session for account {account_id}");
            vec![]
        }
    }
}

pub(crate) fn try_list_mailboxes_detailed(
    state: &Arc<ImapState>,
    account_id: i64,
) -> Result<Vec<MailboxEntry>, String> {
    let shared = state.session(account_id).ok_or("No IMAP session")?;
    let mut session = shared.lock().map_err(|error| error.to_string())?;
    session
        .list_folder_entries()
        .map(|entries| entries.into_iter().map(|(entry, _)| entry).collect())
        .map_err(|error| error.to_string())
}

pub struct MailboxPage {
    pub generation: u32,
    pub total: usize,
    pub previews: Vec<MailPreview>,
}

pub fn fetch_mail_list(
    state: &Arc<ImapState>,
    account_id: i64,
    mailbox: &str,
    page: usize,
    per_page: usize,
    expected_generation: Option<u32>,
) -> Result<MailboxPage, String> {
    let shared = state.session(account_id).ok_or("No IMAP session")?;
    let mut session = shared
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let selected = session.select_mailbox_info(mailbox)?;
    let generation = selected
        .uid_validity
        .filter(|value| *value > 0)
        .ok_or("Mailbox UIDVALIDITY is unavailable")?;
    if expected_generation.is_some_and(|expected| expected != generation) {
        return Err("Mailbox UIDVALIDITY changed during refresh".into());
    }

    let per_page = per_page.max(1);
    let total = selected.exists as usize;
    let start_from_end = page.saturating_sub(1).saturating_mul(per_page);
    if start_from_end >= total {
        return Ok(MailboxPage {
            generation,
            total,
            previews: vec![],
        });
    }

    let hi = total - start_from_end;
    let lo = if hi > per_page { hi - per_page + 1 } else { 1 };
    let sequence = format!("{lo}:{hi}");

    let mut previews = session.fetch_headers(&sequence, selected.uid_validity)?;

    fn date_ms(date_value: &str) -> i64 {
        DateTime::parse_from_rfc2822(date_value)
            .map(|dt| dt.timestamp_millis())
            .unwrap_or(0)
    }
    fn uid_num(id: &str) -> u32 {
        id.parse::<u32>().unwrap_or(0)
    }

    previews.sort_by(|a, b| {
        date_ms(&b.date)
            .cmp(&date_ms(&a.date))
            .then_with(|| uid_num(&b.id).cmp(&uid_num(&a.id)))
            .then_with(|| b.id.cmp(&a.id))
    });
    Ok(MailboxPage {
        generation,
        total,
        previews,
    })
}

fn quote_imap_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\r' | '\n' => out.push(' '),
            _ => out.push(ch),
        }
    }
    out.push('"');
    out
}

fn parse_ymd(value: &str) -> Option<NaiveDate> {
    NaiveDate::parse_from_str(value.trim(), "%Y-%m-%d").ok()
}

fn format_imap_date(date: NaiveDate) -> String {
    let month = match date.month() {
        1 => "Jan",
        2 => "Feb",
        3 => "Mar",
        4 => "Apr",
        5 => "May",
        6 => "Jun",
        7 => "Jul",
        8 => "Aug",
        9 => "Sep",
        10 => "Oct",
        11 => "Nov",
        12 => "Dec",
        _ => "Jan",
    };
    format!("{:02}-{month}-{}", date.day(), date.year())
}

fn imap_search_string(value: &str) -> String {
    let value = value.replace(['\r', '\n', '\0'], " ");
    if value.is_ascii() {
        quote_imap_string(&value)
    } else {
        format!("{{{}}}\r\n{value}", value.len())
    }
}

fn imap_expression(
    expression: crate::search_expression::SearchExpression,
    mailbox: &str,
) -> String {
    use crate::search_expression::{Field, SearchExpression::*};
    match expression {
        // IMAP has no attachment search key; match the same content types as
        // `matches_attachment_hint`.
        Term(Field::HasAttachment, _) => concat!(
            "(OR HEADER Content-Type \"multipart/mixed\" ",
            "OR HEADER Content-Type \"multipart/related\" ",
            "HEADER Content-Type \"multipart/report\")"
        )
        .to_string(),
        Term(Field::Unread, _) => "UNSEEN".to_string(),
        Term(Field::Read, _) => "SEEN".to_string(),
        Term(field @ (Field::Before | Field::After), text) => {
            let key = if field == Field::Before {
                "SENTBEFORE"
            } else {
                "SENTSINCE"
            };
            match parse_ymd(&text) {
                Some(date) => format!("{key} {}", format_imap_date(date)),
                None => "NOT ALL".to_string(),
            }
        }
        // SEARCH runs inside one selected mailbox, so the folder test is
        // decided here rather than by the server.
        Term(Field::In, folder) => {
            let identity = crate::mail_models::mailbox_identity;
            if fold_for_search(identity(mailbox)) == fold_for_search(identity(&folder)) {
                "ALL".to_string()
            } else {
                "NOT ALL".to_string()
            }
        }
        Term(field, text) => {
            let key = match field {
                Field::From => "FROM",
                Field::To => "TO",
                Field::Cc => "CC",
                Field::Subject => "SUBJECT",
                // Text terms; the other operators are handled above.
                _ => "TEXT",
            };
            format!("{key} {}", imap_search_string(&text))
        }
        Not(inner) => format!("NOT ({})", imap_expression(*inner, mailbox)),
        And(left, right) => format!(
            "({} {})",
            imap_expression(*left, mailbox),
            imap_expression(*right, mailbox)
        ),
        Or(left, right) => format!(
            "OR ({}) ({})",
            imap_expression(*left, mailbox),
            imap_expression(*right, mailbox)
        ),
    }
}

pub fn build_imap_advanced_query(req: &AdvancedSearchRequest, mailbox: &str) -> String {
    let mut parts: Vec<String> = Vec::new();

    let from = req.from.as_deref().map(str::trim).filter(|v| !v.is_empty());
    let to = req.to.as_deref().map(str::trim).filter(|v| !v.is_empty());
    let cc = req.cc.as_deref().map(str::trim).filter(|v| !v.is_empty());
    let subject = req
        .subject
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty());
    let keywords = req
        .keywords
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty());

    if let Some(value) = from {
        parts.push(format!("FROM {}", imap_search_string(value)));
    }
    if let Some(value) = to {
        parts.push(format!("TO {}", imap_search_string(value)));
    }
    if let Some(value) = cc {
        parts.push(format!("CC {}", imap_search_string(value)));
    }
    if let Some(value) = subject {
        parts.push(format!("SUBJECT {}", imap_search_string(value)));
    }
    if let Some(value) = keywords {
        parts.push(imap_expression(
            crate::search_expression::keywords(value),
            mailbox,
        ));
    }

    if let Some(start) = req
        .date_start
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .and_then(parse_ymd)
    {
        parts.push(format!("SENTSINCE {}", format_imap_date(start)));
    }

    if let Some(end) = req
        .date_end
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .and_then(parse_ymd)
        .and_then(|d| d.checked_add_signed(Duration::days(1)))
    {
        parts.push(format!("SENTBEFORE {}", format_imap_date(end)));
    }

    match req.read_status.unwrap_or(ReadStatus::All) {
        ReadStatus::Read => parts.push("SEEN".to_string()),
        ReadStatus::Unread => parts.push("UNSEEN".to_string()),
        ReadStatus::All => {}
    }

    if parts.is_empty() {
        "ALL".to_string()
    } else {
        parts.join(" ")
    }
}

fn matches_attachment_hint(content_type: &str) -> bool {
    let value = content_type.trim().to_ascii_lowercase();
    value.starts_with("multipart/mixed")
        || value.starts_with("multipart/related")
        || value.starts_with("multipart/report")
}

pub fn advanced_search(
    state: &Arc<ImapState>,
    account_id: i64,
    req: &AdvancedSearchRequest,
) -> Result<Vec<MailSearchPreview>, String> {
    let shared = state
        .session(account_id)
        .ok_or_else(|| format!("No IMAP session for account {account_id}"))?;
    let mut session = shared
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);

    let mut mailboxes: Vec<String> = match req.scope {
        SearchScope::All => session
            .list_folder_entries()
            .map_err(|error| error.to_string())?
            .into_iter()
            .filter(|(entry, _)| entry.selectable)
            .map(|(entry, _)| entry.name)
            .collect(),
        SearchScope::Mailboxes => req.mailboxes.clone(),
    };

    let mut seen = std::collections::HashSet::new();
    mailboxes.retain(|value| {
        if value.is_empty()
            || matches!(
                value.to_ascii_lowercase().as_str(),
                "folders" | "labels" | "etiketler" | "[labels]"
            )
        {
            return false;
        }
        seen.insert(crate::mail_models::mailbox_identity(value).to_owned())
    });

    let want_attachments = req.has_attachments;
    let mut results: Vec<MailSearchPreview> = Vec::new();
    let chunk_size = 200usize;

    for mailbox in mailboxes {
        let Ok(selected) = session.select_mailbox_info(&mailbox) else {
            continue;
        };

        let mut query = build_imap_advanced_query(req, &mailbox);
        let unicode = !query.is_ascii();
        if unicode {
            query.insert_str(0, "CHARSET UTF-8 ");
        }

        let uids = session
            .uid_search_query(&query)
            .map_err(|error| format!("IMAP search failed in {mailbox}: {error}"))?;

        if uids.is_empty() {
            continue;
        }

        for chunk in uids.chunks(chunk_size) {
            let uid_set = chunk
                .iter()
                .map(|u| u.to_string())
                .collect::<Vec<_>>()
                .join(",");
            let mut previews = session.fetch_headers_by_uid_set(
                &uid_set,
                selected.uid_validity,
                account_id,
                &mailbox,
            )?;

            for preview in previews.iter_mut() {
                merge_mailbox_label_into_preview(preview, &mailbox);
            }

            for preview in previews {
                if want_attachments && !matches_attachment_hint(&preview.content_type) {
                    continue;
                }
                results.push(MailSearchPreview {
                    mailbox: mailbox.clone(),
                    mail: preview,
                });
            }
        }
    }

    fn date_ms(date_value: &str) -> i64 {
        DateTime::parse_from_rfc2822(date_value)
            .map(|dt| dt.timestamp_millis())
            .unwrap_or(0)
    }
    fn uid_num(id: &str) -> u32 {
        id.parse::<u32>().unwrap_or(0)
    }

    results.sort_by(|a, b| {
        date_ms(&b.mail.date)
            .cmp(&date_ms(&a.mail.date))
            .then_with(|| uid_num(&b.mail.id).cmp(&uid_num(&a.mail.id)))
            .then_with(|| b.mail.id.cmp(&a.mail.id))
            .then_with(|| a.mailbox.cmp(&b.mailbox))
    });

    Ok(results)
}

pub fn fetch_mail_raw_in_mailbox(
    state: &Arc<ImapState>,
    account_id: i64,
    mailbox: &str,
    uid: &str,
    expected_validity: Option<u32>,
) -> Option<Vec<u8>> {
    fetch_mail_raw_with_validity(state, account_id, mailbox, uid, expected_validity)
        .map(|(raw, _)| raw)
}

pub fn fetch_mail_raw_with_validity(
    state: &Arc<ImapState>,
    account_id: i64,
    mailbox: &str,
    uid: &str,
    expected_validity: Option<u32>,
) -> Option<(Vec<u8>, Option<u32>)> {
    let shared = state.session(account_id)?;
    let mut session = shared
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let selected = session.select_mailbox_info(mailbox).ok()?;
    if expected_validity
        .is_some_and(|expected| expected == 0 || selected.uid_validity != Some(expected))
    {
        return None;
    }
    session
        .fetch_mail_raw(uid)
        .map(|raw| (raw, selected.uid_validity))
}

pub fn fetch_new_uids_since(
    state: &Arc<ImapState>,
    account_id: i64,
    mailbox: &str,
    checkpoint: (u32, u32),
) -> Result<(u32, u32, Vec<u32>), String> {
    let shared = state.session(account_id).ok_or("No IMAP session")?;
    let mut session = shared
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let selected = session.select_mailbox_info(mailbox)?;
    let generation = selected
        .uid_validity
        .filter(|value| *value > 0)
        .ok_or("Mailbox UIDVALIDITY is unavailable")?;
    let since_uid = if generation == checkpoint.1 {
        checkpoint.0
    } else {
        0
    };
    let uids = if selected.exists == 0 {
        vec![]
    } else {
        session.search_new_uids(since_uid)?
    };
    Ok((generation, since_uid, uids))
}

pub fn fetch_headers_for_uids(
    state: &Arc<ImapState>,
    account_id: i64,
    mailbox: &str,
    uids: &[u32],
    expected_validity: u32,
) -> Result<Vec<MailPreview>, String> {
    if uids.is_empty() {
        return Ok(Vec::new());
    }
    let shared = state.session(account_id).ok_or("No IMAP session")?;
    let mut session = shared.lock().map_err(|error| error.to_string())?;
    let selected = session.select_mailbox_info(mailbox)?;
    if selected.uid_validity != Some(expected_validity) {
        return Err("Mailbox UIDVALIDITY changed during FETCH".into());
    }

    let uid_set: String = uids
        .iter()
        .map(|u| u.to_string())
        .collect::<Vec<_>>()
        .join(",");
    session.fetch_headers_by_uid_set(&uid_set, selected.uid_validity, account_id, mailbox)
}

pub(crate) fn mime_part_limit_exceeded(raw: &[u8]) -> bool {
    // mailparse recurses once per multipart declaration. A header can also
    // appear on the final line without a newline.
    raw.split(|&byte| byte == b'\n')
        .filter(|line| {
            line.get(..13)
                .is_some_and(|name| name.eq_ignore_ascii_case(b"Content-Type:"))
        })
        .nth(256)
        .is_some()
}

pub(crate) fn parse_bounded_mime(raw: &[u8]) -> Result<ParsedMail<'_>, mailparse::MailParseError> {
    if mime_part_limit_exceeded(raw) {
        return Err(mailparse::MailParseError::Generic(
            "Message has too many MIME parts.",
        ));
    }
    parse_mail(raw)
}

pub fn parse_mail_content(uid: String, raw: &[u8]) -> MailContent {
    match parse_bounded_mime(raw) {
        Ok(parsed) => build_mail_content(uid, &parsed),
        Err(err) => {
            warn!(error = %err, "mailparse failed, falling back to basic parser");
            fallback_parse_rfc822(uid, raw)
        }
    }
}

pub fn parse_mail_content_with_attachment_data(uid: String, raw: &[u8]) -> MailContent {
    match parse_bounded_mime(raw) {
        Ok(parsed) => build_mail_content_with_options(uid, &parsed, true),
        Err(err) => {
            warn!(error = %err, "mailparse failed, falling back to basic parser");
            fallback_parse_rfc822(uid, raw)
        }
    }
}

pub fn find_attachment_bytes(
    raw: &[u8],
    attachment_index: usize,
) -> Option<(AttachmentInfo, Vec<u8>)> {
    let parsed = parse_bounded_mime(raw).ok()?;
    let descriptor = find_attachment_descriptor(&parsed, attachment_index)?;
    let bytes = descriptor.bytes?;
    Some((descriptor.info, bytes))
}

pub fn disconnect(state: &Arc<ImapState>, account_id: i64) {
    let removed = state
        .sessions
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .remove(&account_id);
    if let Some(connection) = removed {
        // Let an in-flight command finish promptly when it holds the lock.
        let mut session = match connection.session.try_lock() {
            Ok(session) => Some(session),
            Err(std::sync::TryLockError::Poisoned(error)) => Some(error.into_inner()),
            Err(std::sync::TryLockError::WouldBlock) => {
                connection.interrupt();
                None
            }
        };
        match session.as_deref_mut() {
            Some(ImapSession::Plain(session)) => {
                let _ = session.logout();
            }
            Some(ImapSession::Tls(session)) => {
                let _ = session.logout();
            }
            None => {}
        }
        info!("IMAP session closed for account {account_id}");
    }
}

pub fn has_session(state: &Arc<ImapState>, account_id: i64) -> bool {
    // The map lock only protects membership. Network I/O holds the account's
    // own session lock so polling and operations on other accounts can proceed.
    state
        .sessions
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .contains_key(&account_id)
}

pub fn is_connected(state: &Arc<ImapState>, account_id: i64) -> bool {
    let Some(shared) = state.session(account_id) else {
        return false;
    };
    let mut session = shared
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Err(err) = session.noop() {
        warn!("IMAP session unhealthy for account {account_id}: {err}");
        let mut sessions = state
            .sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if sessions
            .get(&account_id)
            .is_some_and(|current| Arc::ptr_eq(&current.session, &shared))
        {
            if let Some(connection) = sessions.remove(&account_id) {
                connection.interrupt();
            }
        }
        return false;
    }
    true
}

pub enum QueuedMailAction {
    Seen(bool),
    Flagged(bool),
    Answered,
    Forwarded,
    Label(String, bool),
    Move(String),
    Delete,
}

pub struct QueuedMailError {
    pub message: String,
    pub retryable: bool,
}

impl From<String> for QueuedMailError {
    fn from(message: String) -> Self {
        Self {
            message,
            retryable: true,
        }
    }
}

fn with_queued_mailbox<T>(
    state: &Arc<ImapState>,
    account_id: i64,
    mailbox: &str,
    expected_validity: Option<u32>,
    action: impl FnOnce(&mut ImapSession) -> Result<T, QueuedMailError>,
) -> Result<T, QueuedMailError> {
    let expected = expected_validity
        .filter(|value| *value > 0)
        .ok_or_else(|| QueuedMailError {
            message: "Queued message has no UIDVALIDITY. Refresh the folder and repeat the action."
                .into(),
            retryable: false,
        })?;
    let shared = state
        .session(account_id)
        .ok_or_else(|| format!("No IMAP session for account {account_id}"))?;
    let mut session = shared
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let selected = session.select_mailbox_info(mailbox)?;
    if selected.uid_validity != Some(expected) {
        return Err(QueuedMailError {
            message: "Mailbox UIDVALIDITY changed or is unavailable. Refresh the folder and repeat the action.".into(),
            retryable: false,
        });
    }
    action(&mut session)
}

pub fn apply_queued_mail_action(
    state: &Arc<ImapState>,
    account_id: i64,
    mailbox: &str,
    uid: &str,
    expected_validity: Option<u32>,
    action: QueuedMailAction,
) -> Result<(), QueuedMailError> {
    with_queued_mailbox(state, account_id, mailbox, expected_validity, |session| {
        match action {
            QueuedMailAction::Seen(seen) => session.uid_store_flag(uid, "\\Seen", seen)?,
            QueuedMailAction::Flagged(flagged) => {
                session.uid_store_flag(uid, "\\Flagged", flagged)?
            }
            QueuedMailAction::Answered => session.uid_store_flag(uid, "\\Answered", true)?,
            QueuedMailAction::Forwarded => session.uid_store_keyword(uid, "$Forwarded", true)?,
            QueuedMailAction::Label(label, add) => {
                set_selected_mailbox_label(session, mailbox, uid, label.trim(), add)?
            }
            QueuedMailAction::Move(destination) => {
                session
                    .uid_move_to(uid, &destination)
                    .map_err(|error| QueuedMailError {
                        message: error.message,
                        retryable: !error.outcome_uncertain,
                    })?
            }
            QueuedMailAction::Delete => session.uid_delete(uid)?,
        }
        Ok(())
    })
}

#[derive(Debug, thiserror::Error)]
enum BodyFetchError {
    #[error(transparent)]
    Imap(#[from] imap::Error),
    #[error("IMAP did not return a complete message body")]
    Incomplete,
}

impl BodyFetchError {
    fn connection_lost(&self) -> bool {
        matches!(self, Self::Imap(error) if !matches!(
            error, imap::Error::Bad(_) | imap::Error::No(_) | imap::Error::Validate(_)
        ))
    }
}

pub(crate) struct SyncBodyFetchError {
    pub message: String,
    pub disconnected: bool,
}

/// An empty successful result means UID SEARCH confirmed the UID is absent.
pub(crate) fn fetch_sync_body(
    state: &Arc<ImapState>,
    account_id: i64,
    mailbox: &str,
    generation: u32,
    uid: u32,
) -> Result<Option<Vec<u8>>, SyncBodyFetchError> {
    let error = |message, disconnected| SyncBodyFetchError {
        message,
        disconnected,
    };
    let shared = state
        .session(account_id)
        .ok_or_else(|| error("No IMAP session".into(), true))?;
    let mut session = shared
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let on_error = |failure: BodyFetchError| {
        let disconnected = failure.connection_lost();
        if disconnected {
            state.discard_session(account_id, &shared);
        }
        error(failure.to_string(), disconnected)
    };
    let selected = session
        .select_mailbox_response(mailbox)
        .map_err(BodyFetchError::from)
        .map_err(&on_error)?;
    if generation == 0 || selected.uid_validity != Some(generation) {
        return Err(error(
            "Mailbox UIDVALIDITY changed during body fetch".into(),
            false,
        ));
    }
    let result = session.fetch_body(uid).and_then(|body| {
        if body.is_some() {
            return Ok(body);
        }
        let query = format!("UID {uid}");
        let found = match &mut *session {
            ImapSession::Plain(s) => s.uid_search(&query),
            ImapSession::Tls(s) => s.uid_search(&query),
        }?;
        if found.contains(&uid) {
            Err(BodyFetchError::Incomplete)
        } else {
            Ok(None)
        }
    });
    result.map_err(on_error)
}

pub fn fetch_queued_mail_raw(
    state: &Arc<ImapState>,
    account_id: i64,
    mailbox: &str,
    uid: &str,
    expected_validity: Option<u32>,
    cached: Option<Vec<u8>>,
) -> Result<Option<Vec<u8>>, QueuedMailError> {
    with_queued_mailbox(state, account_id, mailbox, expected_validity, |session| {
        Ok(cached.or_else(|| session.fetch_mail_raw(uid)))
    })
}

fn is_imap_keyword(value: &str) -> bool {
    !value.is_empty()
        && value.bytes().all(|byte| {
            byte.is_ascii_graphic()
                && !matches!(byte, b'(' | b')' | b'{' | b'%' | b'*' | b'"' | b'\\' | b']')
        })
}

fn uid_message_id(session: &mut ImapSession, uid: &str) -> Result<Option<String>, String> {
    const QUERY: &str = "(UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])";
    let fetches = match session {
        ImapSession::Plain(session) => session.uid_fetch(uid, QUERY),
        ImapSession::Tls(session) => session.uid_fetch(uid, QUERY),
    }
    .map_err(|error| error.to_string())?;
    let expected_uid = uid.parse::<u32>().ok();
    let header = fetches
        .iter()
        .find(|fetch| fetch.uid.is_some() && fetch.uid == expected_uid)
        .and_then(|fetch| fetch.header());
    Ok(header
        .and_then(|header| parse_headers(header).ok())
        .and_then(|(headers, _)| headers.get_first_value("Message-ID"))
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty()))
}

fn set_selected_mailbox_label(
    session: &mut ImapSession,
    mailbox: &str,
    uid: &str,
    label: &str,
    add: bool,
) -> Result<(), QueuedMailError> {
    let mailboxes = session.list_mailboxes();
    let folder = ["Labels", "Etiketler", "[Labels]"]
        .into_iter()
        .find_map(|root| {
            let candidate = format!("{root}/{label}");
            mailboxes
                .iter()
                .find(|mailbox| mailbox.eq_ignore_ascii_case(&candidate))
        });

    if is_imap_keyword(label) || folder.is_none() {
        session.uid_store_keyword(uid, label, add)?;
    }

    if let Some(folder) = folder {
        if add && folder != mailbox {
            let wire_folder = quote_imap_string(&crate::imap_utf7::encode(folder));
            match session {
                ImapSession::Plain(session) => session.uid_copy(uid, &wire_folder),
                ImapSession::Tls(session) => session.uid_copy(uid, &wire_folder),
            }
            .map_err(|error| {
                let error = MoveError::after_mutation(error);
                QueuedMailError {
                    message: format!("Could not copy message to label folder: {}", error.message),
                    retryable: !error.outcome_uncertain,
                }
            })?;
        } else if !add && folder == mailbox {
            session.uid_delete(uid)?;
        } else if !add {
            let message_id = uid_message_id(session, uid)?.ok_or_else(|| {
                "Cannot identify the copy in the label folder without a Message-ID".to_string()
            })?;
            session.select_mailbox_info(folder)?;
            let matches = session.uid_search_query(&format!(
                "HEADER Message-ID {}",
                quote_imap_string(&message_id),
            ))?;
            let mut exact_uid = None;
            for candidate in matches {
                let candidate = candidate.to_string();
                if uid_message_id(session, &candidate)?.as_deref() == Some(&message_id) {
                    if exact_uid.is_some() {
                        return Err("Multiple copies match the label. Remove the intended copy directly from its folder.".to_string().into());
                    }
                    exact_uid = Some(candidate);
                }
            }
            if let Some(candidate) = exact_uid {
                session.uid_delete(&candidate)?;
            }
        }
    }
    Ok(())
}

fn with_folder_session<T>(
    state: &ImapState,
    account_id: i64,
    operation: impl FnOnce(&mut ImapSession) -> Result<T, String>,
) -> Result<T, String> {
    let shared = state
        .session(account_id)
        .ok_or_else(|| format!("No IMAP session for account {account_id}"))?;
    let mut session = shared.lock().map_err(|error| error.to_string())?;
    operation(&mut session)
}

fn validate_folder_name(mailbox: &str) -> Result<(), String> {
    if mailbox.trim().is_empty() || mailbox.chars().any(char::is_control) {
        return Err("Folder name must be nonempty and contain no control characters.".into());
    }
    Ok(())
}

fn guard_folder_change(mailbox: &str, role: Option<&str>) -> Result<(), String> {
    if matches!(
        role,
        Some("inbox" | "sent" | "drafts" | "trash" | "junk" | "spam")
    ) || matches!(
        mailbox.to_ascii_lowercase().as_str(),
        "inbox" | "sent" | "drafts" | "trash" | "spam" | "junk"
    ) {
        return Err(format!(
            "Protected folder '{mailbox}' cannot be renamed or deleted."
        ));
    }
    Ok(())
}

fn guard_empty_confirmation(confirm: bool) -> Result<(), String> {
    if !confirm {
        return Err("Emptying a folder requires confirm=true.".into());
    }
    Ok(())
}

fn guard_empty_role(entry: &MailboxEntry) -> Result<(), String> {
    if !entry.selectable
        || entry.name.eq_ignore_ascii_case("INBOX")
        || !matches!(entry.role.as_deref(), Some("trash" | "junk" | "spam"))
    {
        return Err("Only selectable Trash or Spam folders can be emptied.".into());
    }
    Ok(())
}

fn listed_folder<'a>(
    entries: &'a [(MailboxEntry, Option<String>)],
    mailbox: &str,
) -> Result<&'a (MailboxEntry, Option<String>), String> {
    let mailbox = crate::mail_models::mailbox_identity(mailbox);
    entries
        .iter()
        .find(|(entry, _)| entry.name == mailbox)
        .ok_or_else(|| format!("Folder '{mailbox}' was not found on the IMAP server."))
}

fn rename_delimiter(
    session: &mut ImapSession,
    mailbox: &str,
    new_name: &str,
) -> Result<Option<String>, String> {
    guard_folder_change(mailbox, None)?;
    let entries = session.list_folder_entries().map_err(|e| e.to_string())?;
    let (source, delimiter) = listed_folder(&entries, mailbox)?;
    guard_folder_change(mailbox, source.role.as_deref())?;
    if let Some(delimiter) = delimiter {
        let prefix = format!("{mailbox}{delimiter}");
        if new_name.starts_with(&prefix) {
            return Err("A folder cannot be renamed into its own subtree.".into());
        }
        for (entry, _) in entries
            .iter()
            .filter(|(entry, _)| entry.name.starts_with(&prefix))
        {
            guard_folder_change(&entry.name, entry.role.as_deref())?;
        }
    }
    Ok(delimiter.clone())
}

pub(crate) fn prepare_folder_rename(
    state: &ImapState,
    account_id: i64,
    mailbox: &str,
    new_name: &str,
) -> Result<Option<String>, String> {
    validate_folder_name(mailbox)?;
    validate_folder_name(new_name)?;
    guard_folder_change(mailbox, None)?;
    if mailbox == new_name {
        return Err("The new folder name must differ from the current name.".into());
    }
    with_folder_session(state, account_id, |session| {
        rename_delimiter(session, mailbox, new_name)
    })
}

pub(crate) fn rename_folder(
    state: &ImapState,
    account_id: i64,
    mailbox: &str,
    new_name: &str,
    delimiter: Option<&str>,
) -> Result<(), String> {
    validate_folder_name(mailbox)?;
    validate_folder_name(new_name)?;
    with_folder_session(state, account_id, |session| {
        if rename_delimiter(session, mailbox, new_name)?.as_deref() != delimiter {
            return Err("The folder hierarchy changed. Refresh the folders and retry.".into());
        }
        let from = crate::imap_utf7::encode(mailbox);
        let to = crate::imap_utf7::encode(new_name);
        match session {
            ImapSession::Plain(s) => s.rename(from, to),
            ImapSession::Tls(s) => s.rename(from, to),
        }
        .map_err(|e| e.to_string())
    })
}

pub fn create_mailbox(
    state: &Arc<ImapState>,
    account_id: i64,
    mailbox: &str,
) -> Result<(), String> {
    validate_folder_name(mailbox)?;
    with_folder_session(state, account_id, |session| {
        let mailbox = crate::imap_utf7::encode(mailbox);
        match session {
            ImapSession::Plain(s) => s.create(mailbox),
            ImapSession::Tls(s) => s.create(mailbox),
        }
        .map_err(|e| e.to_string())
    })
}

pub(crate) fn delete_folder(
    state: &ImapState,
    account_id: i64,
    mailbox: &str,
) -> Result<(), String> {
    validate_folder_name(mailbox)?;
    guard_folder_change(mailbox, None)?;
    with_folder_session(state, account_id, |session| {
        let entries = session.list_folder_entries().map_err(|e| e.to_string())?;
        let (entry, _) = listed_folder(&entries, mailbox)?;
        guard_folder_change(mailbox, entry.role.as_deref())?;
        let mailbox = crate::imap_utf7::encode(mailbox);
        match session {
            ImapSession::Plain(s) => s.delete(mailbox),
            ImapSession::Tls(s) => s.delete(mailbox),
        }
        .map_err(|e| e.to_string())
    })
}

pub(crate) fn empty_folder(
    state: &ImapState,
    account_id: i64,
    mailbox: &str,
    confirm: bool,
) -> Result<(), String> {
    fn empty<T: Read + Write>(session: &mut imap::Session<T>, mailbox: &str) -> Result<(), String> {
        let selected = session.select(mailbox).map_err(|e| e.to_string())?;
        if selected.is_read_only {
            return Err("The folder is read-only.".into());
        }
        if selected.exists > 0 {
            session
                .uid_store("1:*", r"+FLAGS.SILENT (\Deleted)")
                .map_err(|e| e.to_string())?;
            session.expunge().map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    guard_empty_confirmation(confirm)?;
    validate_folder_name(mailbox)?;
    with_folder_session(state, account_id, |session| {
        let entries = session.list_folder_entries().map_err(|e| e.to_string())?;
        let (entry, _) = listed_folder(&entries, mailbox)?;
        guard_empty_role(entry)?;
        let mailbox = crate::imap_utf7::encode(mailbox);
        match session {
            ImapSession::Plain(s) => empty(s, &mailbox),
            ImapSession::Tls(s) => empty(s, &mailbox),
        }
    })
}

pub(crate) fn set_folder_subscription(
    state: &ImapState,
    account_id: i64,
    mailbox: &str,
    subscribed: bool,
) -> Result<(), String> {
    validate_folder_name(mailbox)?;
    with_folder_session(state, account_id, |session| {
        let mailbox = crate::imap_utf7::encode(mailbox);
        match (session, subscribed) {
            (ImapSession::Plain(s), true) => s.subscribe(mailbox),
            (ImapSession::Tls(s), true) => s.subscribe(mailbox),
            (ImapSession::Plain(s), false) => s.unsubscribe(mailbox),
            (ImapSession::Tls(s), false) => s.unsubscribe(mailbox),
        }
        .map_err(|e| e.to_string())
    })
}

#[derive(Debug)]
pub struct DraftAppendError {
    pub message: String,
    pub may_exist: bool,
}

pub fn append_draft(
    state: &Arc<ImapState>,
    account_id: i64,
    mailbox: &str,
    raw: &[u8],
    tracking_key: &str,
    append_new: bool,
) -> Result<(String, u32), DraftAppendError> {
    let shared = state.session(account_id).ok_or_else(|| DraftAppendError {
        message: format!("No IMAP session for account {account_id}"),
        may_exist: !append_new,
    })?;
    let mut session = shared
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);

    if append_new {
        let flags = [imap::types::Flag::Draft, imap::types::Flag::Seen];
        let encoded = crate::imap_utf7::encode(mailbox);
        let quoted = quote_imap_string(&encoded);
        let wire_mailbox = &quoted[1..quoted.len() - 1];
        let appended = match &mut *session {
            ImapSession::Plain(s) => s.append(wire_mailbox, raw).flags(flags).finish(),
            ImapSession::Tls(s) => s.append(wire_mailbox, raw).flags(flags).finish(),
        }
        .map_err(|error| DraftAppendError {
            may_exist: !matches!(
                error,
                imap::Error::No(_) | imap::Error::Bad(_) | imap::Error::Append
            ),
            message: error.to_string(),
        })?;
        if let (Some(generation), Some([imap_proto::UidSetMember::Uid(uid)])) =
            (appended.uid_validity, appended.uids.as_deref())
        {
            if generation > 0 && *uid > 0 {
                return Ok((uid.to_string(), generation));
            }
        }
    }

    let mut lookup = || {
        let generation = session
            .select_mailbox_info(mailbox)?
            .uid_validity
            .filter(|value| *value > 0)
            .ok_or("Mailbox UIDVALIDITY is unavailable")?;
        let query = format!(
            "HEADER X-GUVERCIN-DRAFT-KEY {}",
            quote_imap_string(tracking_key)
        );
        match session.uid_search_query(&query)?.as_slice() {
            [uid] => Ok((uid.to_string(), generation)),
            _ => Err("A unique draft UID is not yet available".to_owned()),
        }
    };
    lookup().map_err(|message| DraftAppendError {
        message,
        may_exist: true,
    })
}

#[derive(Debug, PartialEq, Eq)]
pub enum SentAppendOutcome {
    Appended { mailbox: String },
    AlreadyPresent { mailbox: String },
}

const SENT_MAILBOX_FALLBACKS: &[&str] = &[
    "Sent",
    "Sent Items",
    "Sent Messages",
    "Sent Mail",
    "Gönderilmiş Öğeler",
    "Gönderilenler",
];

/// Picks the mailbox that should receive Sent copies: the SPECIAL-USE `\Sent`
/// mailbox when the server advertises one, otherwise a conventionally named
/// folder (optionally below an `INBOX.`/`INBOX/` namespace prefix).
fn sent_mailbox_name(entries: &[crate::mail_models::MailboxEntry]) -> Option<String> {
    if let Some(entry) = entries
        .iter()
        .find(|entry| entry.selectable && entry.role.as_deref() == Some("sent"))
    {
        return Some(entry.name.clone());
    }
    SENT_MAILBOX_FALLBACKS.iter().find_map(|candidate| {
        entries
            .iter()
            .filter(|entry| entry.selectable)
            .find(|entry| {
                let name = entry.name.as_str();
                let leaf = name
                    .strip_prefix("INBOX.")
                    .or_else(|| name.strip_prefix("INBOX/"))
                    .unwrap_or(name);
                leaf.to_lowercase() == candidate.to_lowercase()
            })
            .map(|entry| entry.name.clone())
    })
}

/// Stores the copy of an accepted outgoing message in the Sent mailbox.
///
/// The call is idempotent: the Sent mailbox is first searched for the
/// message's stable `Message-ID`, and the APPEND is skipped when a copy is
/// already there. A retry after an interrupted APPEND therefore never
/// produces a second Sent copy, which is why every APPEND failure is
/// reported as retryable.
pub fn append_sent_copy(
    state: &Arc<ImapState>,
    account_id: i64,
    raw: &[u8],
    message_id: &str,
) -> Result<SentAppendOutcome, QueuedMailError> {
    let message_id = message_id.trim();
    if message_id.is_empty() || message_id.contains(['\r', '\n']) {
        return Err(QueuedMailError {
            message: "Sent copy has no usable Message-ID".into(),
            retryable: false,
        });
    }
    let shared = state
        .session(account_id)
        .ok_or_else(|| format!("No IMAP session for account {account_id}"))?;
    let mut session = shared
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let entries: Vec<_> = session
        .list_folder_entries()
        .map_err(|error| format!("Could not list mailboxes for the Sent copy: {error}"))?
        .into_iter()
        .map(|(entry, _)| entry)
        .collect();
    let mailbox = sent_mailbox_name(&entries).ok_or_else(|| QueuedMailError {
        message: "No Sent folder was found on the server".into(),
        retryable: false,
    })?;
    session.select_mailbox_info(&mailbox)?;
    let existing = session.uid_search_query(&format!(
        "HEADER Message-ID {}",
        quote_imap_string(message_id)
    ))?;
    for uid in existing {
        // IMAP HEADER searches are substring matches. Confirm the full ID
        // before treating a different message as the accepted copy.
        if uid_message_id(&mut session, &uid.to_string())?.as_deref() == Some(message_id) {
            return Ok(SentAppendOutcome::AlreadyPresent { mailbox });
        }
    }
    let encoded = crate::imap_utf7::encode(&mailbox);
    let quoted = quote_imap_string(&encoded);
    let wire_mailbox = &quoted[1..quoted.len() - 1];
    let flags = [imap::types::Flag::Seen];
    match &mut *session {
        ImapSession::Plain(s) => s.append(wire_mailbox, raw).flags(flags).finish(),
        ImapSession::Tls(s) => s.append(wire_mailbox, raw).flags(flags).finish(),
    }
    .map_err(|error| format!("Could not store the Sent copy: {error}"))?;
    Ok(SentAppendOutcome::Appended { mailbox })
}

pub(crate) fn build_mail_content(uid: String, parsed: &ParsedMail) -> MailContent {
    build_mail_content_with_options(uid, parsed, false)
}

fn build_mail_content_with_options(
    uid: String,
    parsed: &ParsedMail,
    include_attachment_data: bool,
) -> MailContent {
    let headers = parsed.get_headers();
    let subject = headers.get_first_value("Subject").unwrap_or_default();
    let date = headers.get_first_value("Date").unwrap_or_default();
    let (from_name, from_address) = extract_sender(parsed);
    let cc = headers.get_first_value("Cc").unwrap_or_default();
    let bcc = headers.get_first_value("Bcc").unwrap_or_default();

    let mut auth_status = crate::mail_auth::analyze_parsed_message(parsed);
    let opaque = auth_status
        .smime
        .as_mut()
        .and_then(|status| status.opaque_body.take());
    let (plain_body, html_body) = reader_body(parsed, opaque.as_ref()).unwrap_or_default();

    MailContent {
        id: uid,
        subject,
        from_name,
        from_address,
        cc,
        bcc,
        date,
        html_body,
        plain_body,
        attachments: collect_attachment_infos(parsed, include_attachment_data),
        list_unsubscribe: crate::list_unsubscribe::parse(&parsed.headers),
        auth_status: Some(auth_status),
        draft_send_options: None,
    }
}

pub(crate) fn reader_body(
    parsed: &ParsedMail,
    opaque: Option<&crate::smime::OpaqueBody>,
) -> Option<(String, String)> {
    use crate::smime::OpaqueBody;

    let inner;
    let parsed = match opaque {
        Some(OpaqueBody::Verified(bytes)) => {
            inner = parse_bounded_mime(bytes).ok()?;
            &inner
        }
        Some(OpaqueBody::Unavailable) => return None,
        None => parsed,
    };
    let body = select_body_parts(parsed);
    Some((
        body.plain.map(|part| part.text).unwrap_or_default(),
        body.html.map(|part| part.text).unwrap_or_default(),
    ))
}

struct BodyPart<'a> {
    part: &'a ParsedMail<'a>,
    text: String,
}

#[derive(Default)]
pub(crate) struct BodyParts<'a> {
    plain: Option<BodyPart<'a>>,
    html: Option<BodyPart<'a>>,
}

// This preference also selects the rendered branch for cached bodies that
// predate raw-message caching.
fn displays_html(html: &str) -> bool {
    !html.is_empty()
}

impl<'a> BodyParts<'a> {
    pub(crate) fn displayed_part(&self) -> Option<&'a ParsedMail<'a>> {
        self.html
            .as_ref()
            .filter(|part| displays_html(&part.text))
            .or(self.plain.as_ref().filter(|part| !part.text.is_empty()))
            .map(|part| part.part)
    }
}

pub(crate) fn select_body_parts<'a>(root: &'a ParsedMail<'a>) -> BodyParts<'a> {
    let mut body = BodyParts::default();
    for part in root.parts().filter(|part| part.subparts.is_empty()) {
        let target = match part.ctype.mimetype.as_str() {
            kind if kind.eq_ignore_ascii_case("text/plain") => &mut body.plain,
            kind if kind.eq_ignore_ascii_case("text/html") => &mut body.html,
            _ => continue,
        };
        if target.is_some() || should_treat_as_attachment(part) {
            continue;
        }
        // Some exports contain UTF-8 bytes without declaring a charset.
        let utf8 = if part.ctype.params.contains_key("charset") {
            None
        } else {
            part.get_body_raw()
                .ok()
                .and_then(|bytes| String::from_utf8(bytes).ok())
        };
        if let Some(text) = utf8.or_else(|| part.get_body().ok()) {
            *target = Some(BodyPart { part, text });
            if body.plain.is_some() && body.html.is_some() {
                break;
            }
        }
    }
    body
}

pub(crate) struct AiSafeText(pub String);

pub(crate) fn extract_visible_ai_text(plain: &str, html: &str) -> Option<AiSafeText> {
    let mut text = if displays_html(html) {
        visible_html_text(html)?
    } else {
        plain.to_owned()
    };
    text.retain(|ch| {
        !matches!(ch, '\u{00ad}' | '\u{034f}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}'
            | '\u{2066}'..='\u{2069}' | '\u{feff}' | '\u{e0000}'..='\u{e007f}' | '\u{e0100}'..='\u{e01ef}')
    });
    Some(AiSafeText(text))
}

fn visible_html_text(html: &str) -> Option<String> {
    use scraper::{ElementRef, Html, Selector};

    // Keep the entire stylesheet in scope, including rules following the body.
    if html.len() > 2 * 1024 * 1024 {
        return None;
    }
    let document = Html::parse_document(html);
    let style_tag = Selector::parse("style").expect("valid style selector");
    let mut hidden_selectors = Vec::new();
    let mut css_bytes = 0;
    let mut css_rules = 0;
    for style in document.select(&style_tag) {
        let css: String = style.text().collect();
        css_bytes += css.len();
        if css_bytes > 64 * 1024 {
            return None;
        }
        // Escapes can spell either declarations or delimiters. An unsupported
        // stylesheet must not cause its hidden content to reach the model.
        if css.contains(['\\', '\0']) {
            return None;
        }
        let css = strip_css_comments(&css);
        let mut depth = 0usize;
        let mut selector = None;
        for chunk in css.split_inclusive(['{', '}']) {
            if let Some(header) = chunk.strip_suffix('{') {
                css_rules += 1;
                if css_rules > 256 || selector.is_some() {
                    return None;
                }
                let header = header.trim();
                if header.contains(';') {
                    return None;
                }
                if !header.starts_with('@') {
                    selector = Some(header);
                }
                depth += 1;
            } else if let Some(declarations) = chunk.strip_suffix('}') {
                depth = depth.checked_sub(1)?;
                if let Some(header) = selector.take() {
                    if css_hides(declarations) {
                        hidden_selectors.push(Selector::parse(header).ok()?);
                    }
                } else if !declarations.trim().is_empty() && depth != 0 {
                    return None;
                }
            } else if !chunk.trim().is_empty() {
                return None;
            }
        }
        if depth != 0 {
            return None;
        }
    }

    // Keep traversal iterative for deeply nested messages.
    let mut out = String::new();
    let root = document.root_element();
    let mut stack = vec![Some(*root)];
    while let Some(node) = stack.pop() {
        let Some(node) = node else {
            if !out.is_empty() && !out.ends_with('\n') {
                out.push('\n');
            }
            continue;
        };
        if let Some(text) = node.value().as_text() {
            out.push_str(text);
        }
        let Some(element) = ElementRef::wrap(node) else {
            continue;
        };
        let value = element.value();
        if matches!(
            value.name(),
            "head"
                | "title"
                | "style"
                | "script"
                | "noscript"
                | "template"
                | "svg"
                | "math"
                | "iframe"
                | "object"
                | "embed"
                | "select"
                | "option"
                | "input"
                | "textarea"
        ) || value.attr("hidden").is_some()
            || value
                .attr("aria-hidden")
                .is_some_and(|attr| attr.trim().eq_ignore_ascii_case("true"))
            || value.attr("style").is_some_and(|style| {
                style.contains(['\\', '\0']) || css_hides(&strip_css_comments(style))
            })
            || hidden_selectors
                .iter()
                .any(|selector| selector.matches(&element))
        {
            continue;
        }
        let block = matches!(
            value.name(),
            "address"
                | "article"
                | "aside"
                | "blockquote"
                | "br"
                | "dd"
                | "div"
                | "dt"
                | "h1"
                | "h2"
                | "h3"
                | "h4"
                | "h5"
                | "h6"
                | "hr"
                | "li"
                | "p"
                | "pre"
                | "section"
                | "td"
                | "th"
                | "tr"
        );
        if block {
            if !out.is_empty() && !out.ends_with('\n') {
                out.push('\n');
            }
            stack.push(None);
        }
        let children: Vec<_> = element.children().collect();
        stack.extend(children.into_iter().rev().map(Some));
    }
    Some(out.trim().to_owned())
}

fn strip_css_comments(css: &str) -> String {
    let mut clean = String::with_capacity(css.len());
    let mut quote = None;
    let mut chars = css.chars().peekable();
    while let Some(ch) = chars.next() {
        if let Some(end) = quote {
            clean.push(ch);
            if ch == end {
                quote = None;
            }
        } else if ch == '/' && chars.next_if_eq(&'*').is_some() {
            while let Some(comment) = chars.next() {
                if comment == '*' && chars.next_if_eq(&'/').is_some() {
                    break;
                }
            }
        } else {
            if matches!(ch, '\'' | '"') {
                quote = Some(ch);
            }
            clean.push(ch);
        }
    }
    clean
}

fn css_hides(css: &str) -> bool {
    css.split(';')
        .filter_map(|decl| decl.split_once(':'))
        .any(|(name, value)| {
            let value = value.to_ascii_lowercase();
            let value = value.split('!').next().unwrap_or_default().trim();
            let dynamic = value.contains(['(', ')']);
            let number = |unit: &str| value.strip_suffix(unit).and_then(|n| n.parse::<f64>().ok());
            match name.trim().to_ascii_lowercase().as_str() {
                "display" => value == "none" || dynamic,
                "visibility" => matches!(value, "hidden" | "collapse") || dynamic,
                "content-visibility" => value == "hidden" || dynamic,
                "opacity" => {
                    dynamic
                        || number("").is_some_and(|n| n <= 0.05)
                        || number("%").is_some_and(|n| n <= 5.0)
                }
                "font-size" => {
                    dynamic
                        || value
                            .trim_end_matches(|ch: char| ch.is_ascii_alphabetic() || ch == '%')
                            .parse::<f64>()
                            .is_ok_and(|n| n <= 0.0)
                        || number("px").is_some_and(|n| n < 1.0)
                }
                "mso-hide" => value == "all",
                "color" => value == "transparent",
                _ => false,
            }
        })
}

fn extract_sender(parsed: &ParsedMail) -> (String, String) {
    if let Some(header) = parsed.get_headers().get_first_header("From") {
        if let Ok(entries) = addrparse_header(header) {
            for addr in entries.iter() {
                if let MailAddr::Single(info) = addr {
                    return (
                        info.display_name.clone().unwrap_or_default(),
                        info.addr.clone(),
                    );
                }
            }
        }
        return (String::new(), header.get_value());
    }
    (String::new(), String::new())
}

fn collect_attachment_infos(parsed: &ParsedMail, include_bytes: bool) -> Vec<AttachmentInfo> {
    let mut attachments = Vec::new();
    iterate_attachment_parts(parsed, &mut |part, idx| {
        if let Some(mut desc) = build_attachment_descriptor(part, idx, include_bytes) {
            if include_bytes {
                desc.info.data_base64 = desc.bytes.map(|bytes| BASE64_STANDARD.encode(bytes));
            }
            attachments.push(desc.info);
        }
        false
    });
    attachments
}

fn find_attachment_descriptor(
    parsed: &ParsedMail,
    target_index: usize,
) -> Option<AttachmentDescriptor> {
    let mut descriptor = None;
    iterate_attachment_parts(parsed, &mut |part, idx| {
        if idx == target_index {
            if let Some(desc) = build_attachment_descriptor(part, idx, true) {
                descriptor = Some(desc);
                return true;
            }
        }
        false
    });
    descriptor
}

fn iterate_attachment_parts<F>(part: &ParsedMail, visitor: &mut F) -> bool
where
    F: FnMut(&ParsedMail, usize) -> bool,
{
    fn recurse<F>(
        part: &ParsedMail,
        counter: &mut usize,
        visitor: &mut F,
        implicit_calendar: bool,
    ) -> bool
    where
        F: FnMut(&ParsedMail, usize) -> bool,
    {
        if part.subparts.is_empty() {
            let matches = if implicit_calendar {
                part.ctype.mimetype.eq_ignore_ascii_case("text/calendar")
                    && !should_treat_as_attachment(part)
            } else {
                should_treat_as_attachment(part)
            };
            if matches {
                let idx = *counter;
                *counter += 1;
                if visitor(part, idx) {
                    return true;
                }
            }
        } else {
            for child in &part.subparts {
                if recurse(child, counter, visitor, implicit_calendar) {
                    return true;
                }
            }
        }
        false
    }

    let mut counter = 0;
    // Append implicit invitations so persisted attachment indexes still refer
    // to the original MIME parts.
    recurse(part, &mut counter, visitor, false) || recurse(part, &mut counter, visitor, true)
}

fn should_treat_as_attachment(part: &ParsedMail) -> bool {
    if !part.subparts.is_empty() {
        return false;
    }
    let disposition = part.get_content_disposition();
    let mimetype = part.ctype.mimetype.to_lowercase();
    let has_filename =
        disposition.params.contains_key("filename") || part.ctype.params.contains_key("name");

    if matches!(disposition.disposition, DispositionType::Attachment) {
        return true;
    }
    if has_filename {
        return true;
    }
    if mimetype.starts_with("text/") {
        return false;
    }
    if mimetype == "message/rfc822" {
        return false;
    }
    true
}

fn build_attachment_descriptor(
    part: &ParsedMail,
    index: usize,
    include_bytes: bool,
) -> Option<AttachmentDescriptor> {
    let disposition = part.get_content_disposition();
    let filename = disposition
        .params
        .get("filename")
        .cloned()
        .or_else(|| part.ctype.params.get("name").cloned())
        .unwrap_or_else(|| {
            if part.ctype.mimetype == "text/calendar" {
                format!("invitation-{}.ics", index + 1)
            } else {
                format!("attachment-{}", index + 1)
            }
        });

    let body = part.get_body_raw().ok()?;
    let size = body.len();
    let content_type = part.ctype.mimetype.clone();
    let is_inline = matches!(disposition.disposition, DispositionType::Inline);
    let content_id = part
        .get_headers()
        .get_first_value("Content-ID")
        .map(|value| value.trim().trim_matches('<').trim_matches('>').to_string())
        .filter(|value| !value.is_empty());
    let bytes = if include_bytes { Some(body) } else { None };

    Some(AttachmentDescriptor {
        info: AttachmentInfo {
            id: index.to_string(),
            filename,
            content_type,
            size,
            is_inline,
            data_base64: None,
            content_id,
        },
        bytes,
    })
}

fn fallback_parse_rfc822(uid: String, raw: &[u8]) -> MailContent {
    let text = String::from_utf8_lossy(raw);
    let (header_part, body_part) = if let Some(idx) = text.find("\r\n\r\n") {
        (&text[..idx], &text[idx + 4..])
    } else if let Some(idx) = text.find("\n\n") {
        (&text[..idx], &text[idx + 2..])
    } else {
        (text.as_ref(), "")
    };

    let subject = parse_header(header_part, "Subject");
    let from_raw = parse_header(header_part, "From");
    let (from_name, from_address) = split_from(&from_raw);
    let cc = parse_header(header_part, "Cc");
    let bcc = parse_header(header_part, "Bcc");
    let date = parse_header(header_part, "Date");

    let headers = parse_headers(header_part.as_bytes()).ok();
    let headers = headers.as_ref().map(|(headers, _)| headers.as_slice());

    MailContent {
        id: uid,
        subject,
        from_name,
        from_address,
        cc,
        bcc,
        date,
        html_body: String::new(),
        plain_body: body_part.chars().take(10000).collect(),
        attachments: vec![],
        list_unsubscribe: headers.and_then(crate::list_unsubscribe::parse),
        auth_status: headers.map(crate::mail_auth::analyze_message_auth),
        draft_send_options: None,
    }
}

struct AttachmentDescriptor {
    info: AttachmentInfo,
    bytes: Option<Vec<u8>>,
}

fn parse_header(headers: &str, name: &str) -> String {
    match parse_headers(headers.as_bytes()) {
        Ok((parsed, _)) => parsed.get_first_value(name).unwrap_or_default(),
        Err(_) => String::new(),
    }
}

fn parse_content_type(value: &str) -> String {
    value
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

fn parse_importance_from_headers(headers: &[mailparse::MailHeader]) -> i32 {
    let importance = headers
        .get_first_value("Importance")
        .unwrap_or_default()
        .to_ascii_lowercase();
    match importance.as_str() {
        "high" => 2,
        "normal" => 1,
        "low" => 0,
        _ => {
            let x_priority = headers.get_first_value("X-Priority").unwrap_or_default();
            let digit = x_priority
                .chars()
                .find(|ch| ch.is_ascii_digit())
                .and_then(|ch| ch.to_digit(10))
                .unwrap_or(3);
            match digit {
                1 | 2 => 2,
                3 => 1,
                4 | 5 => 0,
                _ => 1,
            }
        }
    }
}

fn parse_category_from_headers(headers: &[mailparse::MailHeader]) -> String {
    let x_category = headers.get_first_value("X-Category").unwrap_or_default();
    if !x_category.is_empty() {
        return x_category;
    }
    headers.get_first_value("Keywords").unwrap_or_default()
}

fn parse_labels_from_headers(headers: &[mailparse::MailHeader]) -> Vec<String> {
    let keywords = headers.get_first_value("Keywords").unwrap_or_default();
    if !keywords.is_empty() {
        let mut labels = Vec::new();
        for part in keywords.split(',') {
            let label = part.trim();
            if label.is_empty() {
                continue;
            }
            if !labels.iter().any(|existing| existing == label) {
                labels.push(label.to_string());
            }
        }
        if !labels.is_empty() {
            return labels;
        }
    }

    let category = headers.get_first_value("X-Category").unwrap_or_default();
    if category.is_empty() {
        return Vec::new();
    }

    vec![category]
}

#[cfg(test)]
fn parse_labels(headers: &str) -> Vec<String> {
    match parse_headers(headers.as_bytes()) {
        Ok((parsed, _)) => parse_labels_from_headers(&parsed),
        Err(_) => Vec::new(),
    }
}

fn split_from(from: &str) -> (String, String) {
    if let Some((name, rest)) = from.split_once('<') {
        if let Some((address, _)) = rest.split_once('>') {
            return (
                name.trim().trim_matches('"').to_string(),
                address.trim().to_string(),
            );
        }
    }
    (String::new(), from.trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::{build_imap_advanced_query, parse_labels};
    use crate::mail_models::{AdvancedSearchRequest, ReadStatus};
    use std::time::Duration;

    #[test]
    fn fallback_sender_can_contain_a_closing_angle_before_the_address() {
        let content = super::fallback_parse_rfc822(
            "42".into(),
            b"From: \"A > B\" <sender@example.test>\r\n\r\nBody",
        );
        assert_eq!(content.from_name, "A > B");
        assert_eq!(content.from_address, "sender@example.test");
    }

    #[test]
    fn ai_text_uses_the_readers_html_and_omits_hidden_subtrees() {
        let raw = concat!(
            "Content-Type: multipart/alternative; boundary=alt\r\n\r\n",
            "--alt\r\nContent-Type: text/plain\r\n\r\nRejected alternative\r\n",
            "--alt\r\nContent-Type: text/html; charset=utf-8\r\n\r\n",
            "<p>Merhaba &amp; hello</p><!-- comment -->",
            "<script>script secret</script><style>",
            "@media screen { .secret { DISPLAY: nOnE !important } }",
            "#zero { opacity: 0% }</style>",
            "<div style='display:/**/none'><span>inline secret</span></div>",
            "<div style='visibility: collapse'>collapsed secret</div>",
            "<div style='visibility: hidden'>hidden secret</div>",
            "<div style='opacity: 0.0'>transparent secret</div>",
            "<div style='font-size: 0ch !important'>tiny secret</div>",
            "<span style='content: \"/*\"; display: none'>quoted comment secret</span>",
            "<span hidden>attribute secret</span><span aria-hidden='true'>aria secret</span>",
            "<div class='secret'>stylesheet secret</div><div id='zero'>zero secret</div>",
            "<div>İyi\u{200b} günler!</div>\r\n--alt--\r\n",
        );
        let content = super::parse_mail_content("1".into(), raw.as_bytes());
        assert!(content.plain_body.contains("Rejected alternative"));
        assert!(content.html_body.contains("inline secret"));
        let visible =
            super::extract_visible_ai_text(&content.plain_body, &content.html_body).unwrap();
        assert_eq!(visible.0, "Merhaba & hello\nİyi günler!");
    }

    #[test]
    fn an_unavailable_html_projection_never_falls_back_to_the_plain_alternative() {
        let html = r"<style>.secret { display: n\6f ne }</style><p class=secret>CSS secret</p>";
        assert!(super::extract_visible_ai_text("Rejected alternative", html).is_none());
        assert_eq!(
            super::extract_visible_ai_text("Reader plain text", "")
                .unwrap()
                .0,
            "Reader plain text"
        );
    }

    #[test]
    fn displays_verified_opaque_body_with_original_attachment() {
        use base64::Engine as _;

        let raw = include_bytes!("testdata/smime/opaque.eml");
        let regular = super::parse_mail_content("1".into(), raw);
        let with_bytes = super::parse_mail_content_with_attachment_data("1".into(), raw);
        for content in [&regular, &with_bytes] {
            assert_eq!(content.plain_body, "Hello signed world\r\n");
            assert!(content.html_body.is_empty());
            let status = content
                .auth_status
                .as_ref()
                .unwrap()
                .smime
                .as_ref()
                .unwrap();
            assert_eq!(status.signature_verified, Some(true));
            assert_eq!(status.matches_sender, Some(true));
            assert_eq!(
                status.signer.as_ref().unwrap().common_name.as_deref(),
                Some("Alice Example")
            );
            assert_eq!(content.attachments.len(), 1);
            assert_eq!(content.attachments[0].filename, "smime.p7m");
        }
        let parsed = super::parse_bounded_mime(raw).unwrap();
        let cms = parsed.get_body_raw().unwrap();
        assert_eq!(
            super::BASE64_STANDARD
                .decode(with_bytes.attachments[0].data_base64.as_ref().unwrap())
                .unwrap(),
            cms
        );
        assert_eq!(super::find_attachment_bytes(raw, 0).unwrap().1, cms);
        let encrypted =
            super::parse_mail_content("2".into(), include_bytes!("testdata/smime/encrypted.eml"));
        assert!(encrypted.plain_body.is_empty());
        assert!(encrypted.html_body.is_empty());
        let malformed = super::parse_mail_content(
            "3".into(),
            b"Content-Type: application/pkcs7-mime; smime-type=signed-data\r\n\r\ninvalid",
        );
        assert!(malformed.plain_body.is_empty());
        assert!(malformed.html_body.is_empty());
        assert_eq!(
            malformed
                .auth_status
                .unwrap()
                .smime
                .unwrap()
                .signature_verified,
            Some(false)
        );
    }

    #[test]
    fn opaque_html_body_is_rendered_with_integrity_and_independent_chain_verdicts() {
        use openssl::{
            asn1::Asn1Time,
            bn::BigNum,
            cms::{CMSOptions, CmsContentInfo},
            ec::{EcGroup, EcKey},
            hash::MessageDigest,
            nid::Nid,
            pkey::PKey,
            x509::{X509NameBuilder, X509},
        };

        let group = EcGroup::from_curve_name(Nid::X9_62_PRIME256V1).unwrap();
        let key = PKey::from_ec_key(EcKey::generate(&group).unwrap()).unwrap();
        let mut name = X509NameBuilder::new().unwrap();
        name.append_entry_by_text("CN", "Fixture Signer").unwrap();
        name.append_entry_by_text("emailAddress", "signer@example.test")
            .unwrap();
        let name = name.build();
        let mut cert = X509::builder().unwrap();
        cert.set_version(2).unwrap();
        cert.set_serial_number(&BigNum::from_u32(1).unwrap().to_asn1_integer().unwrap())
            .unwrap();
        cert.set_subject_name(&name).unwrap();
        cert.set_issuer_name(&name).unwrap();
        cert.set_pubkey(&key).unwrap();
        cert.set_not_before(&Asn1Time::days_from_now(0).unwrap())
            .unwrap();
        cert.set_not_after(&Asn1Time::days_from_now(1).unwrap())
            .unwrap();
        cert.sign(&key, MessageDigest::sha256()).unwrap();
        let inner = b"Content-Type: text/html; charset=UTF-8\r\n\r\n<p>Signed HTML</p>\r\n";
        let mut der = CmsContentInfo::sign(
            Some(&cert.build()),
            Some(&key),
            None,
            Some(inner),
            CMSOptions::BINARY,
        )
        .unwrap()
        .to_der()
        .unwrap();
        let envelope = |der: &[u8]| {
            use base64::Engine as _;
            let encoded = super::BASE64_STANDARD.encode(der);
            format!("From: signer@example.test\r\nSubject: Outer subject\r\nContent-Type: application/pkcs7-mime; smime-type=signed-data; name=smime.p7m\r\nContent-Transfer-Encoding: base64\r\n\r\n{encoded}\r\n")
        };
        let content = super::parse_mail_content("1".into(), envelope(&der).as_bytes());
        assert_eq!(content.subject, "Outer subject");
        assert!(content.plain_body.is_empty());
        assert_eq!(content.html_body, "<p>Signed HTML</p>\r\n");
        let status = content.auth_status.unwrap().smime.unwrap();
        assert_eq!(status.signature_verified, Some(true));
        assert_ne!(status.chain_trusted, Some(true));
        assert_eq!(status.matches_sender, Some(true));

        let offset = der
            .windows(inner.len())
            .position(|window| window == inner)
            .unwrap();
        der[offset + inner.len() - 4] ^= 1;
        let damaged = super::parse_mail_content("1".into(), envelope(&der).as_bytes());
        assert!(damaged.html_body.is_empty());
        assert_eq!(
            damaged
                .auth_status
                .unwrap()
                .smime
                .unwrap()
                .signature_verified,
            Some(false)
        );
    }

    #[tokio::test]
    async fn imported_opaque_eml_displays_in_local_content() {
        use axum::{
            body::{to_bytes, Body},
            http::{Request, StatusCode},
            routing::get,
            Router,
        };
        use tower::ServiceExt;

        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let db = std::sync::Arc::new(
            crate::db::AppState::initialize(Some(dir.path().to_owned()))
                .await
                .unwrap(),
        );
        sqlx::query("INSERT INTO accounts (account_id) VALUES (1)")
            .execute(&db.require_general_pool().await.unwrap())
            .await
            .unwrap();
        let state = std::sync::Arc::new(crate::mail_routes::MailAppState {
            _db: db.clone(),
            imap: std::sync::Arc::new(super::ImapState::new()),
            sync_locks: Default::default(),
        });
        let routes = Router::new()
            .merge(crate::import_routes::routes())
            .route(
                "/api/offline/{account_id}/local-content/{uid}",
                get(crate::offline_routes::get_local_mail_content),
            )
            .with_state(state);
        let raw = include_bytes!("testdata/smime/opaque.eml").as_slice();
        let result = routes
            .clone()
            .oneshot(
                Request::post("/api/offline/1/import/eml")
                    .body(Body::from(raw))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(result.status(), StatusCode::OK);
        let pool = crate::db::get_user_db_pool(&db, 1).await.unwrap();
        let (uid, stored): (String, Vec<u8>) = sqlx::query_as(
            "SELECT uid, raw_rfc822 FROM local_mail_cache WHERE folder = 'Imported'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(stored, raw);
        let result = routes
            .oneshot(
                Request::get(format!(
                    "/api/offline/1/local-content/{uid}?mailbox=Imported"
                ))
                .body(Body::empty())
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(result.status(), StatusCode::OK);
        let body: serde_json::Value =
            serde_json::from_slice(&to_bytes(result.into_body(), 65536).await.unwrap()).unwrap();
        assert_eq!(body["plain_body"], "Hello signed world\r\n");
        assert_eq!(body["auth_status"]["smime"]["signature_verified"], true);
        assert_eq!(body["attachments"][0]["filename"], "smime.p7m");
    }

    #[test]
    fn text_attachment_does_not_replace_message_body() {
        let raw = b"Content-Type: multipart/mixed; boundary=parts\r\n\r\n\
            --parts\r\nContent-Type: text/plain\r\n\
            Content-Disposition: attachment; filename=note.txt\r\n\r\nAttachment\r\n\
            --parts\r\nContent-Type: text/plain\r\n\r\nMessage body\r\n--parts--\r\n";
        let content = super::parse_mail_content("1".into(), raw);
        assert_eq!(content.plain_body.trim(), "Message body");
        assert_eq!(content.attachments[0].filename, "note.txt");
    }

    #[test]
    fn rejected_header_fetch_is_not_an_empty_successful_page() {
        let commands = record_imap_commands("IMAP4rev1", Some("FETCH "), |session| {
            let state = std::sync::Arc::new(super::ImapState::new());
            state.insert_session(1, super::ImapSession::Plain(session));
            assert!(super::fetch_mail_list(&state, 1, "INBOX", 1, 10, None).is_err());
        });
        assert_eq!(commands.len(), 2);
    }

    #[test]
    fn sent_copy_retries_when_list_fails() {
        record_imap_commands("IMAP4rev1", Some("LIST "), |session| {
            let state = std::sync::Arc::new(super::ImapState::new());
            state.insert_session(1, super::ImapSession::Plain(session));
            let error = super::append_sent_copy(&state, 1, b"message", "<id@example.test>")
                .err()
                .unwrap();
            assert!(error.retryable);
            assert!(error.message.contains("fixture rejection"));
        });
    }

    #[test]
    fn stale_interrupt_does_not_close_the_replacement_session() {
        use std::sync::Arc;

        let state = Arc::new(super::ImapState::new());
        record_imap_commands("IMAP4rev1", None, |session| {
            state.insert_session(1, super::ImapSession::Plain(session));
            let retired = state.session(1).unwrap();
            record_imap_commands("IMAP4rev1", None, |session| {
                let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
                let socket = std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
                let (mut peer, _) = listener.accept().unwrap();
                let read = socket.try_clone().unwrap();
                state.insert_session_with_socket(
                    1,
                    super::ImapSession::Plain(session),
                    Some(socket),
                );
                state.interrupt_session(1, Some(&retired));
                use std::io::{Read, Write};
                peer.write_all(b"ok").unwrap();
                let mut bytes = [0; 2];
                (&read).read_exact(&mut bytes).unwrap();
                assert_eq!(&bytes, b"ok");
                super::disconnect(&state, 1);
            });
        });
    }

    #[test]
    fn protected_folders_cannot_be_deleted_or_renamed() {
        let state = super::ImapState::new();
        let error = super::delete_folder(&state, 1, "inbox").unwrap_err();
        assert!(error.contains("Protected folder"));
        let error = super::prepare_folder_rename(&state, 1, "INBOX", "Work").unwrap_err();
        assert!(error.contains("Protected folder"));

        let commands = record_imap_commands("FOLDER-FIXTURE", None, |session| {
            state.insert_session(1, super::ImapSession::Plain(session));
            let error = super::delete_folder(&state, 1, "System/Bin").unwrap_err();
            assert!(error.contains("Protected folder"));
            let error = super::prepare_folder_rename(&state, 1, "System", "New").unwrap_err();
            assert!(error.contains("Protected folder"));
            drop(state);
        });
        assert_eq!(commands, [r#"LIST "" *"#, r#"LIST "" *"#]);
    }

    #[test]
    fn empty_requires_confirmation_and_a_trash_or_spam_role() {
        let state = super::ImapState::new();
        let error = super::empty_folder(&state, 1, "System/Bin", false).unwrap_err();
        assert!(error.contains("confirm=true"));

        let commands = record_imap_commands("FOLDER-FIXTURE", None, |session| {
            state.insert_session(1, super::ImapSession::Plain(session));
            let error = super::empty_folder(&state, 1, "Trash", true).unwrap_err();
            assert!(error.contains("Only selectable Trash or Spam"));
            super::empty_folder(&state, 1, "System/Bin", true).unwrap();
            drop(state);
        });
        assert_eq!(
            commands,
            [
                r#"LIST "" *"#,
                r#"LIST "" *"#,
                r#"SELECT "System/Bin""#,
                r"UID STORE 1:* +FLAGS.SILENT (\Deleted)",
                "EXPUNGE",
            ]
        );
    }

    #[test]
    fn folder_commands_encode_mailbox_names_and_toggle_subscription() {
        let commands = record_imap_commands("FOLDER-FIXTURE", None, |session| {
            let state = std::sync::Arc::new(super::ImapState::new());
            state.insert_session(1, super::ImapSession::Plain(session));
            super::create_mailbox(&state, 1, "İş").unwrap();
            let delimiter = super::prepare_folder_rename(&state, 1, "Work", "İş").unwrap();
            assert_eq!(delimiter.as_deref(), Some("/"));
            super::rename_folder(&state, 1, "Work", "İş", delimiter.as_deref()).unwrap();
            super::set_folder_subscription(&state, 1, "İş", true).unwrap();
            super::set_folder_subscription(&state, 1, "İş", false).unwrap();
            super::delete_folder(&state, 1, "Work").unwrap();
        });
        assert_eq!(
            commands,
            [
                r#"CREATE "&ATABXw-""#,
                r#"LIST "" *"#,
                r#"LIST "" *"#,
                r#"RENAME "Work" "&ATABXw-""#,
                r#"SUBSCRIBE "&ATABXw-""#,
                r#"UNSUBSCRIBE "&ATABXw-""#,
                r#"LIST "" *"#,
                r#"DELETE "Work""#,
            ]
        );
    }

    #[test]
    fn imap_move_only_expunges_the_target_uid() {
        for (capability, expected_commands, succeeds) in [
            ("MOVE", vec!["UID MOVE 42 \"Project Archive\""], true),
            (
                "UIDPLUS",
                vec![
                    "UID COPY 42 \"Project Archive\"",
                    "UID STORE 42 +FLAGS.SILENT (\\Deleted)",
                    "UID EXPUNGE 42",
                ],
                true,
            ),
            ("", vec![], false),
        ] {
            let commands = record_imap_commands(capability, None, |mut session| {
                assert_eq!(
                    super::move_uid(&mut session, "42", "Project Archive").is_ok(),
                    succeeds
                );
            });
            assert_eq!(commands, expected_commands);
        }
    }

    #[test]
    fn imap_delete_only_expunges_the_target_uid() {
        let commands = record_imap_commands("UIDPLUS", None, |mut session| {
            super::delete_uid(&mut session, "42").unwrap();
        });
        assert_eq!(
            commands,
            ["UID STORE 42 +FLAGS.SILENT (\\Deleted)", "UID EXPUNGE 42"]
        );
        let commands = record_imap_commands("", None, |mut session| {
            assert!(super::delete_uid(&mut session, "42").is_err());
        });
        assert!(commands.is_empty());
    }

    #[test]
    fn queued_trash_move_preserves_the_message_and_only_permanent_delete_expunges() {
        use super::{apply_queued_mail_action, ImapSession, ImapState, QueuedMailAction};
        for (capability, expected) in [
            (
                "IMAP4rev2",
                vec!["SELECT \"INBOX\"", "UID MOVE 42 \"Trash\""],
            ),
            (
                "UIDPLUS",
                vec![
                    "SELECT \"INBOX\"",
                    "UID COPY 42 \"Trash\"",
                    "UID STORE 42 +FLAGS.SILENT (\\Deleted)",
                    "UID EXPUNGE 42",
                ],
            ),
        ] {
            let commands = record_imap_commands(capability, None, |session| {
                let state = std::sync::Arc::new(ImapState::new());
                state.insert_session(1, ImapSession::Plain(session));
                apply_queued_mail_action(
                    &state,
                    1,
                    "INBOX",
                    "42",
                    Some(7),
                    QueuedMailAction::Move("Trash".into()),
                )
                .ok()
                .unwrap();
            });
            assert_eq!(commands, expected, "trash move on {capability}");
            // On UIDPLUS the source expunge only happens after the copy into
            // Trash succeeded, so the message is never lost.
            let copy = commands.iter().position(|cmd| cmd.contains("\"Trash\""));
            let expunge = commands
                .iter()
                .position(|cmd| cmd.starts_with("UID EXPUNGE"));
            assert!(expunge.is_none_or(|expunge| copy.is_some_and(|copy| copy < expunge)));
        }

        for capability in ["IMAP4rev2", "UIDPLUS"] {
            let commands = record_imap_commands(capability, None, |session| {
                let state = std::sync::Arc::new(ImapState::new());
                state.insert_session(1, ImapSession::Plain(session));
                apply_queued_mail_action(
                    &state,
                    1,
                    "INBOX",
                    "42",
                    Some(7),
                    QueuedMailAction::Delete,
                )
                .ok()
                .unwrap();
            });
            assert_eq!(
                commands,
                [
                    "SELECT \"INBOX\"",
                    "UID STORE 42 +FLAGS.SILENT (\\Deleted)",
                    "UID EXPUNGE 42",
                ],
                "permanent delete on {capability}"
            );
        }
    }

    #[test]
    fn uidplus_move_reports_a_partial_copy_when_source_removal_fails() {
        let commands = record_imap_commands("UIDPLUS", Some("UID STORE"), |mut session| {
            let error = super::move_uid(&mut session, "42", "Archive")
                .err()
                .unwrap();
            assert!(error.outcome_uncertain);
            assert!(error.message.contains("copied the message"));
        });
        assert_eq!(
            commands,
            [
                "UID COPY 42 \"Archive\"",
                "UID STORE 42 +FLAGS.SILENT (\\Deleted)",
            ]
        );
    }

    #[test]
    fn rejected_mailbox_selection_stops_the_header_fetch() {
        let commands = record_imap_commands("UIDPLUS", Some("SELECT"), |session| {
            let state = std::sync::Arc::new(super::ImapState::new());
            state.insert_session(1, super::ImapSession::Plain(session));
            assert!(super::fetch_headers_for_uids(&state, 1, "Missing folder", &[42], 7).is_err());
        });
        assert_eq!(commands, ["SELECT \"Missing folder\""]);
    }

    #[test]
    fn incremental_uid_search_ignores_the_old_last_uid_and_handles_exhaustion() {
        let commands = record_imap_commands("UIDPLUS", None, |session| {
            let mut session = super::ImapSession::Plain(session);
            assert!(session.search_new_uids(42).unwrap().is_empty());
            assert_eq!(session.search_new_uids(40).unwrap(), vec![42, 41]);
            assert!(session.search_new_uids(u32::MAX).unwrap().is_empty());
        });
        assert_eq!(commands, ["UID SEARCH UID 43:*", "UID SEARCH UID 41:*"]);
    }

    #[test]
    fn queued_actions_refuse_reused_uids_and_accept_the_original_generation() {
        use super::{apply_queued_mail_action, ImapSession, ImapState, QueuedMailAction};
        let commands = record_imap_commands("UIDPLUS", None, |session| {
            let state = std::sync::Arc::new(ImapState::new());
            state.insert_session(1, ImapSession::Plain(session));
            for stale in [None, Some(6)] {
                let error = apply_queued_mail_action(
                    &state,
                    1,
                    "INBOX",
                    "42",
                    stale,
                    QueuedMailAction::Delete,
                )
                .err()
                .unwrap();
                assert!(!error.retryable);
                assert!(error.message.contains("UIDVALIDITY"));
            }
            apply_queued_mail_action(
                &state,
                1,
                "INBOX",
                "42",
                Some(7),
                QueuedMailAction::Seen(true),
            )
            .ok()
            .unwrap();
        });
        assert_eq!(
            commands,
            [
                "SELECT \"INBOX\"",
                "SELECT \"INBOX\"",
                "UID STORE 42 +FLAGS (\\Seen)",
            ]
        );
    }

    #[test]
    fn queued_stars_set_and_clear_the_imap_flag() {
        let commands = record_imap_commands("UIDPLUS", None, |session| {
            let state = std::sync::Arc::new(super::ImapState::new());
            state.insert_session(1, super::ImapSession::Plain(session));
            for enabled in [true, false] {
                assert!(super::apply_queued_mail_action(
                    &state,
                    1,
                    "INBOX",
                    "42",
                    Some(7),
                    super::QueuedMailAction::Flagged(enabled),
                )
                .is_ok());
            }
        });
        assert!(commands
            .iter()
            .any(|command| command == "UID STORE 42 +FLAGS (\\Flagged)"));
        assert!(commands
            .iter()
            .any(|command| command == "UID STORE 42 -FLAGS (\\Flagged)"));
    }

    #[test]
    fn replaced_generation_searches_below_the_old_checkpoint() {
        let commands = record_imap_commands("UIDPLUS", None, |session| {
            let state = std::sync::Arc::new(super::ImapState::new());
            state.insert_session(1, super::ImapSession::Plain(session));
            assert_eq!(
                super::fetch_new_uids_since(&state, 1, "INBOX", (900, 6)).unwrap(),
                (7, 0, vec![42, 41]),
            );
            assert_eq!(
                super::fetch_new_uids_since(&state, 1, "INBOX", (42, 7)).unwrap(),
                (7, 42, vec![]),
            );
            assert!(super::fetch_new_uids_since(&state, 1, "Unknown validity", (42, 7)).is_err());
        });
        assert_eq!(
            commands,
            [
                "SELECT \"INBOX\"",
                "UID SEARCH UID 1:*",
                "SELECT \"INBOX\"",
                "UID SEARCH UID 43:*",
                "SELECT \"Unknown validity\"",
            ]
        );
    }

    #[test]
    fn refresh_replaces_a_generation_without_retargeting_queued_or_open_mail() -> std::io::Result<()>
    {
        use axum::{
            extract::{Path, Query, State},
            http::StatusCode,
            response::IntoResponse,
            Json,
        };
        use std::sync::Arc;

        use crate::{
            db,
            mail_routes::{self, MailAppState},
            offline_routes,
        };

        let runtime = tokio::runtime::Runtime::new()?;
        let commands = record_imap_commands("UIDPLUS SINGLE-UID-FIXTURE", None, |session| {
            runtime.block_on(async {
                let timestamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
                let dir = std::env::temp_dir().join(format!("guvercin-uid-{}-{timestamp}", std::process::id()));
                struct ScratchDirectory(std::path::PathBuf);
                impl Drop for ScratchDirectory {
                    fn drop(&mut self) {
                        let _ = std::fs::remove_dir_all(&self.0);
                    }
                }
                std::fs::create_dir(&dir).unwrap();
                let _scratch = ScratchDirectory(dir.clone());
                std::fs::write(dir.join("security_settings.json"), r#"{"data_encrypted":false}"#).unwrap();

                let db = Arc::new(db::AppState::initialize(Some(dir.clone())).await.unwrap());
                let imap = Arc::new(super::ImapState::new());
                imap.insert_session(1, super::ImapSession::Plain(session));
                let state = Arc::new(MailAppState {
                    _db: db.clone(),
                    imap,
                    sync_locks: Default::default(),
                });
                let pool = db::get_user_db_pool(&db, 1).await.unwrap();
                sqlx::query("INSERT INTO sync_checkpoints (folder_path, last_synced_uid, last_uid_validity) VALUES ('INBOX', 900, 6)")
                    .execute(&pool).await.unwrap();
                sqlx::query(
                    "INSERT INTO local_mail_cache (uid, folder, uid_validity, subject, plain_body) VALUES
                     ('42', 'INBOX', 6, 'Old subject', 'Old body'),
                     ('900', 'INBOX', 6, 'Old cached message', 'Old body'),
                     ('901', 'inbox', 6, 'Old alias message', 'Old body'),
                     ('42', 'Projects', 6, 'Other folder', ''),
                     ('42', 'projects', 6, 'Case distinct folder', '')",
                ).execute(&pool).await.unwrap();
                let other = db::get_user_db_pool(&db, 2).await.unwrap();
                sqlx::query("INSERT INTO local_mail_cache (uid, folder, uid_validity) VALUES ('42', 'INBOX', 6)")
                    .execute(&other).await.unwrap();

                let action = serde_json::from_value(serde_json::json!({
                    "action_type": "delete", "target_uid": "42", "target_folder": "INBOX", "uid_validity": 6,
                })).unwrap();
                let _ = offline_routes::post_offline_action(State(state.clone()), Path(1), Json(action)).await.unwrap();

                let refresh = || serde_json::from_value(serde_json::json!({"mailbox": "inbox"})).unwrap();
                let _ = offline_routes::sync_mailbox(State(state.clone()), Path(1), Query(refresh())).await.unwrap();
                let local_query = |generation| serde_json::from_value(serde_json::json!({
                    "mailbox": "INBOX", "uid_validity": generation,
                })).unwrap();
                let old = offline_routes::get_local_mail_content(State(state.clone()), Path((1, "42".into())), Query(local_query(6)))
                    .await.into_response();
                assert_eq!(old.status(), StatusCode::NOT_FOUND);
                let new = offline_routes::get_local_mail_content(State(state.clone()), Path((1, "42".into())), Query(local_query(7)))
                    .await.into_response();
                assert_eq!(new.status(), StatusCode::NOT_FOUND, "replacement headers must not inherit the old body");
                let old_remote = mail_routes::get_mail_content(State(state.clone()), Path((1, "42".into())), Query(mail_routes::MailContentQuery {
                    mailbox: "INBOX".into(), uid_validity: Some(6),
                })).await.into_response();
                assert_eq!(old_remote.status(), StatusCode::NOT_FOUND);
                let new_remote = mail_routes::get_mail_content(State(state.clone()), Path((1, "42".into())), Query(mail_routes::MailContentQuery {
                    mailbox: "INBOX".into(), uid_validity: Some(7),
                })).await.into_response();
                assert_eq!(new_remote.status(), StatusCode::OK);
                let remote_body = axum::body::to_bytes(new_remote.into_body(), 4096).await.unwrap();
                let remote_body: serde_json::Value = serde_json::from_slice(&remote_body).unwrap();
                assert_eq!(remote_body["auth_status"], serde_json::json!({
                    "spf": "softfail",
                    "dkim": "pass",
                    "signals": [{
                        "kind": "reply_to_mismatch",
                        "from_domain": "example.test",
                        "reply_to_domain": "another.test"
                    }]
                }));
                let local = offline_routes::get_local_mail_content(State(state.clone()), Path((1, "42".into())), Query(local_query(7)))
                    .await.into_response();
                let body = axum::body::to_bytes(local.into_body(), 4096).await.unwrap();
                let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
                assert_eq!(body["plain_body"].as_str().unwrap().trim(), "Replacement body");
                assert_eq!(body["auth_status"], remote_body["auth_status"]);

                let rows: Vec<(String, String, u32, String, Option<String>)> = sqlx::query_as(
                    "SELECT folder, uid, uid_validity, subject, plain_body FROM local_mail_cache ORDER BY folder",
                ).fetch_all(&pool).await.unwrap();
                assert_eq!(rows, [
                    ("INBOX".into(), "42".into(), 7, "Replacement".into(), Some(body["plain_body"].as_str().unwrap().into())),
                    ("Projects".into(), "42".into(), 6, "Other folder".into(), Some(String::new())),
                    ("projects".into(), "42".into(), 6, "Case distinct folder".into(), Some(String::new())),
                ]);
                assert_eq!(sqlx::query_scalar::<_, u32>("SELECT uid_validity FROM local_mail_cache").fetch_one(&other).await.unwrap(), 6);
                sqlx::query(
                    "INSERT INTO local_mail_cache (uid, folder, uid_validity) VALUES
                     ('2', 'Projects', 6), ('10', 'Projects', 6)",
                ).execute(&pool).await.unwrap();
                let search = serde_json::from_value(serde_json::json!({
                    "scope": "mailboxes", "mailboxes": ["Projects"],
                })).unwrap();
                let Json(results) = offline_routes::search_advanced(State(state.clone()), Path(1), Json(search))
                    .await.unwrap();
                assert_eq!(results.total_count, 3);
                assert_eq!(results.mails.into_iter().map(|mail| mail.mail.id).collect::<Vec<_>>(), ["42", "10", "2"]);
                sqlx::query("UPDATE sync_checkpoints SET last_synced_uid = 40 WHERE folder_path = 'INBOX'")
                    .execute(&pool).await.unwrap();
                let Json(sync) = offline_routes::sync_now(State(state.clone()), Path(1)).await.unwrap();
                assert_eq!(sync.failed, 1);

                drop(state);
                pool.close().await;
                other.close().await;
                drop(db);
                let reopened = db::AppState::initialize(Some(dir)).await.unwrap();
                let pool = db::get_user_db_pool(&reopened, 1).await.unwrap();
                let checkpoint: (u32, u32) = sqlx::query_as(
                    "SELECT last_synced_uid, last_uid_validity FROM sync_checkpoints WHERE folder_path = 'INBOX'",
                ).fetch_one(&pool).await.unwrap();
                assert_eq!(checkpoint, (42, 7));
                let queued: (u32, String) = sqlx::query_as("SELECT uid_validity, status FROM offline_sync_queue")
                    .fetch_one(&pool).await.unwrap();
                assert_eq!(queued, (6, "dead".into()));
                pool.close().await;
            });
        });
        let commands: Vec<_> = commands
            .iter()
            .filter(|command| *command != "NOOP")
            .collect();
        assert_eq!(commands.len(), 13, "{commands:?}");
        assert_eq!(commands[0], "SELECT \"INBOX\"");
        assert_eq!(commands[1], "UID SEARCH UID 1:*");
        assert_eq!(commands[2], "SELECT \"INBOX\"");
        assert!(commands[3].starts_with("UID FETCH 42 "));
        assert_eq!(commands[4], "SELECT \"INBOX\"");
        assert_eq!(commands[5], "SELECT \"INBOX\"");
        assert!(commands[6].starts_with("UID FETCH 42 (UID BODY.PEEK[]"));
        assert_eq!(commands[7], "SELECT \"INBOX\"");
        assert!(commands[8].starts_with("LIST "));
        assert_eq!(commands[9], "SELECT \"INBOX\"");
        assert_eq!(commands[10], "UID SEARCH UID 41:*");
        assert_eq!(commands[11], "SELECT \"INBOX\"");
        assert!(commands[12].starts_with("UID FETCH 42 "));
        Ok(())
    }

    #[test]
    fn labels_with_spaces_use_a_quoted_folder_and_report_copy_rejection() {
        for reject in [None, Some("UID COPY")] {
            let commands = record_imap_commands("UIDPLUS LABEL-FIXTURE", reject, |session| {
                let state = std::sync::Arc::new(super::ImapState::new());
                state.insert_session(1, super::ImapSession::Plain(session));
                let result = super::apply_queued_mail_action(
                    &state,
                    1,
                    "INBOX",
                    "42",
                    Some(7),
                    super::QueuedMailAction::Label("My Label".to_string(), true),
                );
                assert_eq!(result.is_err(), reject.is_some());
            });
            assert!(commands
                .iter()
                .any(|command| command == "UID COPY 42 \"Etiketler/My Label\""));
            assert!(!commands
                .iter()
                .any(|command| command.starts_with("UID STORE")));
        }
    }

    #[test]
    fn unicode_search_counts_utf8_literal_bytes() {
        assert_eq!(super::imap_search_string("güvercin"), "{9}\r\ngüvercin");
        assert_eq!(
            super::imap_search_string("first\r\nsecond"),
            "\"first  second\""
        );
    }

    #[test]
    fn unicode_search_waits_for_each_literal_on_a_strict_imap_server() {
        let commands = record_imap_commands("", None, |session| {
            let mut session = super::ImapSession::Plain(session);
            let subject = super::imap_search_string("güvercin");
            let text = super::imap_search_string("İstanbul");
            let uids = session
                .uid_search_query(&format!("CHARSET UTF-8 SUBJECT {subject} TEXT {text}"))
                .unwrap();
            assert_eq!(uids, [41, 42]);
            assert!(session.noop().is_ok());
        });
        assert_eq!(
            commands,
            [
                "UID SEARCH CHARSET UTF-8 SUBJECT {9}",
                "güvercin TEXT {9}",
                "İstanbul",
                "NOOP",
            ]
        );
    }

    #[test]
    fn rejected_search_literal_does_not_send_text_or_break_the_next_command() {
        let commands = record_imap_commands("", Some(super::UTF8_UID_SEARCH), |session| {
            let mut session = super::ImapSession::Plain(session);
            let subject = super::imap_search_string("güvercin");
            assert!(session
                .uid_search_query(&format!("CHARSET UTF-8 SUBJECT {subject}"))
                .is_err());
            assert!(session.noop().is_ok());
        });
        assert_eq!(commands, ["UID SEARCH CHARSET UTF-8 SUBJECT {9}", "NOOP"]);
    }

    #[test]
    fn saved_draft_uses_appenduid_and_pending_draft_is_never_appended_twice() {
        let commands = record_imap_commands("UIDPLUS APPENDUID-FIXTURE", None, |session| {
            let state = std::sync::Arc::new(super::ImapState::new());
            state.insert_session(1, super::ImapSession::Plain(session));
            let raw = b"Subject: Fixture\r\n\r\nDraft body";
            let created = super::append_draft(&state, 1, "Drafts", raw, "first", true).unwrap();
            assert_eq!(created, ("77".into(), 12));
            let recovered = super::append_draft(&state, 1, "Drafts", raw, "unique", false).unwrap();
            assert_eq!(recovered, ("42".into(), 7));
        });
        assert_eq!(
            commands
                .iter()
                .filter(|command| command.starts_with("APPEND "))
                .count(),
            1
        );
        assert_eq!(
            commands
                .iter()
                .filter(|command| command.starts_with("UID SEARCH HEADER "))
                .count(),
            1
        );
    }

    #[test]
    fn sent_copy_is_appended_once_and_skipped_when_the_message_id_is_present() {
        let commands = record_imap_commands("UIDPLUS SENT-FIXTURE", None, |session| {
            let state = std::sync::Arc::new(super::ImapState::new());
            state.insert_session(1, super::ImapSession::Plain(session));
            let raw = b"Message-ID: <fixture@example.test>\r\nSubject: Fixture\r\n\r\nBody";
            // "missing" makes the fixture's SEARCH return nothing: first attempt.
            assert_eq!(
                super::append_sent_copy(&state, 1, raw, "missing")
                    .map_err(|error| error.message)
                    .unwrap(),
                super::SentAppendOutcome::Appended {
                    mailbox: "Sent".into()
                }
            );
            // "unique" makes the fixture's SEARCH find a copy: a retry after
            // an interrupted job must not append a duplicate.
            assert_eq!(
                super::append_sent_copy(&state, 1, raw, "unique")
                    .map_err(|error| error.message)
                    .unwrap(),
                super::SentAppendOutcome::AlreadyPresent {
                    mailbox: "Sent".into()
                }
            );
        });
        let appends: Vec<_> = commands
            .iter()
            .filter(|command| command.starts_with("APPEND "))
            .collect();
        assert_eq!(appends.len(), 1, "{commands:?}");
        assert!(
            appends[0].starts_with("APPEND \"Sent\" (\\Seen)"),
            "{appends:?}"
        );
        assert_eq!(
            commands
                .iter()
                .filter(|command| command.starts_with("UID SEARCH HEADER Message-ID "))
                .count(),
            2
        );
    }

    #[test]
    fn sent_copy_is_appended_when_imap_only_finds_a_substring_match() {
        let commands = record_imap_commands("UIDPLUS SENT-FIXTURE", None, |session| {
            let state = std::sync::Arc::new(super::ImapState::new());
            state.insert_session(1, super::ImapSession::Plain(session));
            assert!(matches!(
                super::append_sent_copy(&state, 1, b"Message-ID: niq\r\n\r\n", "niq"),
                Ok(super::SentAppendOutcome::Appended { .. })
            ));
        });
        assert_eq!(
            commands
                .iter()
                .filter(|command| command.starts_with("APPEND "))
                .count(),
            1
        );
    }

    #[test]
    fn mime_part_limit_is_enforced_before_building_content() {
        let raw = "Content-Type: text/plain\r\n".repeat(257);
        assert!(super::parse_bounded_mime(raw.as_bytes()).is_err());
        let raw = "Content-Type: text/plain\r\n".repeat(256);
        assert!(super::parse_bounded_mime(raw.as_bytes()).is_ok());
    }

    #[test]
    fn sent_copy_without_a_sent_folder_is_not_appended_anywhere() {
        let commands = record_imap_commands("UIDPLUS", None, |session| {
            let state = std::sync::Arc::new(super::ImapState::new());
            state.insert_session(1, super::ImapSession::Plain(session));
            let error =
                super::append_sent_copy(&state, 1, b"Subject: x\r\n\r\n", "missing").unwrap_err();
            assert!(!error.retryable);
        });
        assert!(commands
            .iter()
            .all(|command| !command.starts_with("APPEND ")));
    }

    #[test]
    fn sent_mailbox_prefers_special_use_and_falls_back_to_common_names() {
        use crate::mail_models::MailboxEntry;
        let entry = |name: &str, role: Option<&str>, selectable: bool| MailboxEntry {
            name: name.into(),
            role: role.map(Into::into),
            selectable,
        };
        let special = [
            entry("Sent", None, true),
            entry("[Gmail]/Sent Mail", Some("sent"), true),
        ];
        assert_eq!(
            super::sent_mailbox_name(&special).as_deref(),
            Some("[Gmail]/Sent Mail")
        );
        let named = [
            entry("INBOX", None, true),
            entry("INBOX.Sent Items", None, true),
        ];
        assert_eq!(
            super::sent_mailbox_name(&named).as_deref(),
            Some("INBOX.Sent Items")
        );
        assert_eq!(
            super::sent_mailbox_name(&[entry("Sent", Some("sent"), false)]),
            None
        );
    }

    #[test]
    fn appended_draft_requires_one_tracking_match_and_carries_its_generation() {
        let commands = record_imap_commands("UIDPLUS", None, |session| {
            let state = std::sync::Arc::new(super::ImapState::new());
            state.insert_session(1, super::ImapSession::Plain(session));
            let raw = b"Subject: Fixture\r\n\r\nDraft body";
            let valid = super::append_draft(&state, 1, "Drafts", raw, "unique", true).unwrap();
            assert_eq!(valid, ("42".into(), 7));
            for key in ["missing", "ambiguous"] {
                assert!(super::append_draft(&state, 1, "Drafts", raw, key, true).is_err());
            }
        });
        assert_eq!(
            commands
                .iter()
                .filter(|command| command.starts_with("APPEND "))
                .count(),
            3
        );
        assert_eq!(
            commands
                .iter()
                .filter(|command| command.starts_with("UID SEARCH HEADER "))
                .count(),
            3
        );
        assert!(commands.iter().all(|command| command != "UID SEARCH ALL"));
    }

    #[test]
    fn inbox_idle_delivers_a_change_and_terminates_the_command() {
        let commands = record_imap_commands("IDLE", None, |session| {
            let state = std::sync::Arc::new(super::ImapState::new());
            state.insert_session(1, super::ImapSession::Plain(session));
            assert_eq!(
                super::idle_wait(&state, 1, "INBOX", Duration::from_secs(2), &mut None).unwrap(),
                super::IdleWait::Changed
            );
            super::disconnect(&state, 1);
        });
        assert_eq!(commands, ["EXAMINE \"INBOX\"", "IDLE", "DONE"]);
    }

    #[test]
    fn idle_can_watch_a_named_folder_on_its_own_session() {
        let commands = record_imap_commands("IDLE", None, |session| {
            let state = std::sync::Arc::new(super::ImapState::new());
            state.insert_session(9, super::ImapSession::Plain(session));
            assert_eq!(
                super::idle_wait(
                    &state,
                    9,
                    "Projects/İstanbul",
                    Duration::from_secs(2),
                    &mut None
                )
                .unwrap(),
                super::IdleWait::Changed
            );
            super::disconnect(&state, 9);
        });
        let encoded = crate::imap_utf7::encode("Projects/İstanbul");
        assert_eq!(
            commands,
            [
                format!("EXAMINE \"{encoded}\""),
                "IDLE".into(),
                "DONE".into()
            ]
        );
    }

    #[test]
    fn text_decoding_preserves_explicit_and_legacy_charsets() {
        let raw = b"Content-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n=C3=A9";
        assert_eq!(super::parse_mail_content("1".into(), raw).plain_body, "Ã©");
        let raw = b"Content-Transfer-Encoding: quoted-printable\r\n\r\nCaf=E9";
        assert_eq!(
            super::parse_mail_content("1".into(), raw).plain_body,
            "Café"
        );
    }

    #[test]
    fn implicit_calendar_parts_keep_existing_attachment_indexes() {
        let raw = b"Content-Type: multipart/mixed; boundary=parts\r\n\r\n--parts\r\nContent-Type: text/calendar; method=REQUEST\r\n\r\nBEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n--parts\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=data.bin\r\n\r\ndata\r\n--parts--\r\n";
        let content = super::parse_mail_content("1".to_owned(), raw);
        assert_eq!(content.attachments[0].filename, "data.bin");
        assert_eq!(content.attachments[1].content_type, "text/calendar");
        // The MIME delimiter owns the preceding CRLF, so it is outside the attachment.
        assert_eq!(super::find_attachment_bytes(raw, 0).unwrap().1, b"data");
        let with_newline = std::str::from_utf8(raw)
            .unwrap()
            .replace("data\r\n--parts", "data\r\n\r\n--parts");
        assert_eq!(
            super::find_attachment_bytes(with_newline.as_bytes(), 0)
                .unwrap()
                .1,
            b"data\r\n"
        );
        assert!(super::find_attachment_bytes(raw, 1)
            .unwrap()
            .1
            .starts_with(b"BEGIN:VCALENDAR"));
    }

    fn record_imap_commands(
        capability: &'static str,
        reject_prefix: Option<&'static str>,
        action: impl FnOnce(imap::Session<super::ImapTransport<std::net::TcpStream>>),
    ) -> Vec<String> {
        use std::io::{BufRead, BufReader, Read, Write};
        use std::net::{TcpListener, TcpStream};
        use std::time::Duration;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            write!(stream, "* OK test server\r\n").unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut commands = Vec::new();
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap() == 0 {
                    break;
                }
                let (tag, command) = line.trim_end().split_once(' ').unwrap();
                match command {
                    "CAPABILITY" => {
                        let capabilities = format!("IMAP4rev1 {capability}");
                        write!(stream, "* CAPABILITY {}\r\n", capabilities.trim_end()).unwrap()
                    }
                    "LOGOUT" => {
                        write!(stream, "* BYE goodbye\r\n{tag} OK logout\r\n").unwrap();
                        break;
                    }
                    cmd if cmd.starts_with("LOGIN ") => {}
                    cmd => {
                        commands.push(cmd.to_string());
                        if cmd == "IDLE" {
                            write!(stream, "+ idling\r\n* 2 EXISTS\r\n").unwrap();
                            let mut done = String::new();
                            reader.read_line(&mut done).unwrap();
                            assert_eq!(done, "DONE\r\n");
                            commands.push("DONE".into());
                        }
                        if cmd.starts_with("EXAMINE ") {
                            write!(stream, "* 1 EXISTS\r\n* OK [UIDVALIDITY 7] fixture\r\n")
                                .unwrap();
                        }
                        if cmd.starts_with("APPEND ") {
                            let (_, size) = cmd.rsplit_once('{').unwrap();
                            let size = size.trim_end_matches('}').parse::<usize>().unwrap();
                            write!(stream, "+ ready\r\n").unwrap();
                            let mut literal = vec![0; size + 2];
                            reader.read_exact(&mut literal).unwrap();
                            if capability.contains("APPENDUID-FIXTURE") {
                                write!(stream, "{tag} OK [APPENDUID 12 77] saved\r\n").unwrap();
                                continue;
                            }
                        }
                        if cmd.starts_with(super::UTF8_UID_SEARCH) {
                            if reject_prefix.is_some_and(|prefix| cmd.starts_with(prefix)) {
                                write!(stream, "{tag} NO unsupported charset\r\n").unwrap();
                                continue;
                            }
                            for expected in ["güvercin TEXT {9}\r\n", "İstanbul\r\n"] {
                                write!(stream, "+ continue\r\n").unwrap();
                                let mut literal_line = String::new();
                                reader.read_line(&mut literal_line).unwrap();
                                assert_eq!(literal_line, expected);
                                commands.push(literal_line.trim_end().to_string());
                            }
                        }
                        if cmd.starts_with("UID SEARCH ") {
                            let result = if capability.contains("SINGLE-UID-FIXTURE")
                                || cmd.ends_with("\"unique\"")
                            {
                                " 42"
                            } else if cmd.ends_with("\"missing\"") {
                                ""
                            } else {
                                " 41 42"
                            };
                            write!(stream, "* SEARCH{result}\r\n").unwrap();
                        }
                        if reject_prefix.is_some_and(|prefix| cmd.starts_with(prefix)) {
                            write!(stream, "{tag} NO fixture rejection\r\n").unwrap();
                            continue;
                        }
                        if cmd.starts_with("SELECT ") {
                            write!(stream, "* 1 EXISTS\r\n").unwrap();
                            if cmd != "SELECT \"Unknown validity\"" {
                                write!(stream, "* OK [UIDVALIDITY 7] fixture\r\n").unwrap();
                            }
                        }
                        if cmd.starts_with("LIST ") {
                            write!(stream, "* LIST () \"/\" \"INBOX\"\r\n").unwrap();
                            if capability.contains("FOLDER-FIXTURE") {
                                write!(stream, "* LIST (\\Noselect) \"/\" \"System\"\r\n").unwrap();
                                write!(stream, "* LIST (\\Trash) \"/\" \"System/Bin\"\r\n")
                                    .unwrap();
                                write!(stream, "* LIST () \"/\" \"Trash\"\r\n").unwrap();
                                write!(stream, "* LIST () \"/\" \"Work\"\r\n").unwrap();
                            }
                            if capability.contains("LABEL-FIXTURE") {
                                write!(stream, "* LIST () \"/\" \"Etiketler/My Label\"\r\n")
                                    .unwrap();
                            }
                            if capability.contains("SENT-FIXTURE") {
                                write!(stream, "* LIST (\\Sent) \"/\" \"Sent\"\r\n").unwrap();
                            }
                        }
                        if cmd == "UID FETCH 42 (UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])" {
                            let headers = "Message-ID: unique\r\n\r\n";
                            write!(stream, "* 1 FETCH (UID 42 BODY[HEADER.FIELDS (MESSAGE-ID)] {{{}}}\r\n{})\r\n",
                                headers.len(), headers).unwrap();
                        }
                        if cmd.starts_with("UID FETCH 42 (UID BODY.PEEK[]") {
                            let raw = concat!(
                                "Subject: Replacement\r\nFrom: fixture@example.test\r\n",
                                "Reply-To: fixture@another.test\r\n",
                                "Authentication-Results: mx.example.test; spf=softfail; dkim=pass\r\n",
                                "\r\nReplacement body\r\n",
                            );
                            write!(
                                stream,
                                "* 1 FETCH (UID 42 BODY[] {{{}}}\r\n{})\r\n",
                                raw.len(),
                                raw
                            )
                            .unwrap();
                        }
                        if cmd.starts_with("FETCH 1:1 ")
                            || cmd.starts_with("UID FETCH 41,42 ")
                            || cmd.starts_with("UID FETCH 42 (BODY.PEEK[HEADER.FIELDS ")
                        {
                            let headers =
                                "Subject: Replacement\r\nFrom: fixture@example.test\r\n\r\n";
                            write!(stream, "* 1 FETCH (UID 42 FLAGS () RFC822.SIZE 100 BODY[HEADER.FIELDS (SUBJECT FROM)] {{{}}}\r\n{})\r\n", headers.len(), headers).unwrap();
                        }
                    }
                }
                write!(stream, "{tag} OK success\r\n").unwrap();
            }
            commands
        });
        let stream = TcpStream::connect(address).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut client = imap::Client::new(super::ImapTransport::new(stream));
        client.read_greeting().unwrap();
        let session = client.login("test", "test").unwrap();
        action(session);
        server.join().unwrap()
    }

    #[test]
    fn parse_labels_splits_and_dedupes_keywords() {
        let labels = parse_labels("Keywords: Work, Urgent, Work,  , Clients\r\n");
        assert_eq!(labels, vec!["Work", "Urgent", "Clients"]);
    }

    #[test]
    fn parse_labels_falls_back_to_x_category() {
        let labels = parse_labels("X-Category: FollowUp\r\n");
        assert_eq!(labels, vec!["FollowUp"]);
    }

    #[test]
    fn parse_labels_returns_empty_without_keywords_or_category() {
        let labels = parse_labels("Subject: Hello\r\n");
        assert!(labels.is_empty());
    }

    #[test]
    fn folder_terms_fold_turkish_case() {
        let request = AdvancedSearchRequest {
            keywords: Some("in:işler".into()),
            ..Default::default()
        };
        assert_eq!(build_imap_advanced_query(&request, "İŞLER"), "ALL");
        assert_eq!(build_imap_advanced_query(&request, "Archive"), "NOT ALL");
    }

    #[test]
    fn build_imap_advanced_query_defaults_to_all() {
        let req = AdvancedSearchRequest::default();
        assert_eq!(build_imap_advanced_query(&req, "INBOX"), "ALL");
    }

    #[test]
    fn build_imap_advanced_query_adds_unseen() {
        let req = AdvancedSearchRequest {
            read_status: Some(ReadStatus::Unread),
            ..Default::default()
        };
        assert_eq!(build_imap_advanced_query(&req, "INBOX"), "UNSEEN");
    }

    #[test]
    fn build_imap_advanced_query_formats_date_range_inclusive_end() {
        let req = AdvancedSearchRequest {
            date_start: Some("2026-03-01".to_string()),
            date_end: Some("2026-03-09".to_string()),
            ..Default::default()
        };
        assert_eq!(
            build_imap_advanced_query(&req, "INBOX"),
            "SENTSINCE 01-Mar-2026 SENTBEFORE 10-Mar-2026"
        );
    }

    #[test]
    fn build_imap_advanced_query_combines_boolean_terms() {
        let request = AdvancedSearchRequest {
            keywords: Some(r#"from:alice OR subject:"weekly report" AND NOT to:bob"#.into()),
            ..Default::default()
        };
        assert_eq!(
            build_imap_advanced_query(&request, "INBOX"),
            r#"OR (FROM "alice") ((SUBJECT "weekly report" NOT (TO "bob")))"#,
        );
    }

    #[test]
    fn build_imap_advanced_query_escapes_quotes_and_backslashes() {
        let req = AdvancedSearchRequest {
            subject: Some(r#"Hello "world" \\ test"#.to_string()),
            ..Default::default()
        };
        assert_eq!(
            build_imap_advanced_query(&req, "INBOX"),
            r#"SUBJECT "Hello \"world\" \\\\ test""#
        );
    }

    #[test]
    fn build_imap_advanced_query_translates_operators() {
        let query = |keywords: &str, mailbox: &str| {
            let req = AdvancedSearchRequest {
                keywords: Some(keywords.into()),
                ..Default::default()
            };
            build_imap_advanced_query(&req, mailbox)
        };
        assert_eq!(query("is:unread", "INBOX"), "UNSEEN");
        assert_eq!(query("is:read", "INBOX"), "SEEN");
        assert_eq!(
            query("before:2026-03-01", "INBOX"),
            "SENTBEFORE 01-Mar-2026"
        );
        assert_eq!(query("after:2026-03-01", "INBOX"), "SENTSINCE 01-Mar-2026");
        assert_eq!(query("in:inbox", "INBOX"), "ALL");
        assert_eq!(query("in:Archive", "INBOX"), "NOT ALL");
        assert!(query("has:attachment", "INBOX").contains("multipart/mixed"));
    }
}
