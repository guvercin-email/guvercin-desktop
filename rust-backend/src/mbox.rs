//! Read and write MBOXO and MBOXRD archives containing raw RFC 5322 messages.

use std::io::{self, BufRead, Write};

use mailparse::{MailHeader, MailHeaderMap};

const FROM_PREFIX: &[u8] = b"From ";
const ENVELOPE_LIMIT: usize = 1024;
pub(crate) const MAX_MBOX_MESSAGE_BYTES: usize = 64 * 1024 * 1024;
// Raw messages do not carry the delivery envelope. Use a stable placeholder.
const ENVELOPE: &[u8] = b"From MAILER-DAEMON@localhost Thu Jan  1 00:00:00 1970\n";

/// The quoting convention used by the archive.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum MboxFormat {
    /// Quotes only bare `From ` lines. A literal `>From ` line is ambiguous.
    MboxO,
    /// Quotes bare and already quoted `From ` lines.
    #[default]
    MboxRd,
}

impl MboxFormat {
    fn quotes(self, line: &[u8]) -> bool {
        let leading_quotes = match self {
            Self::MboxO => 0,
            Self::MboxRd => line.iter().take_while(|&&byte| byte == b'>').count(),
        };
        line[leading_quotes..].starts_with(FROM_PREFIX)
    }
}

/// Write messages in order with an LF-terminated envelope and a blank line
/// after each message. Preserve message bytes and add an LF if the last line
/// is unterminated.
pub fn write_mbox<W, I>(mut writer: W, messages: I, format: MboxFormat) -> io::Result<()>
where
    W: Write,
    I: IntoIterator,
    I::Item: AsRef<[u8]>,
{
    for message in messages {
        let bytes = message.as_ref();
        writer.write_all(ENVELOPE)?;
        for line in bytes.split_inclusive(|&byte| byte == b'\n') {
            if format.quotes(line) {
                writer.write_all(b">")?;
            }
            writer.write_all(line)?;
        }
        if !bytes.is_empty() && !bytes.ends_with(b"\n") {
            writer.write_all(b"\n")?;
        }
        writer.write_all(b"\n")?;
    }
    Ok(())
}

/// Parse one message at a time from a buffered MBOX stream. Message bytes
/// retain their original LF or CRLF line endings. The reader removes one
/// trailing blank framing line from each record, when present.
///
/// Select the archive's quoting format explicitly. End of file ends the
/// final record. Nonempty input must start with a `From ` envelope.
pub struct MboxReader<R> {
    reader: R,
    format: MboxFormat,
    message_limit: usize,
    started: bool,
    allow_short_envelopes: bool,
    finished: bool,
}

impl<R: BufRead> MboxReader<R> {
    pub fn new(reader: R, format: MboxFormat) -> Self {
        Self {
            reader,
            format,
            message_limit: MAX_MBOX_MESSAGE_BYTES,
            started: false,
            allow_short_envelopes: false,
            finished: false,
        }
    }

    fn read_message(&mut self) -> io::Result<Option<Vec<u8>>> {
        let mut message = Vec::new();
        if !self.started {
            let (present, truncated) = self.read_line(&mut message, ENVELOPE_LIMIT)?;
            if !present {
                return Ok(None);
            }
            if truncated || !message.starts_with(FROM_PREFIX) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "missing MBOX envelope",
                ));
            }
            // Legacy archives use bare `From sender` separators. Do not
            // treat those lines as separators in a dated archive's body.
            self.allow_short_envelopes = !looks_like_envelope(&message);
            self.started = true;
            message.clear();
        }

        let mut trailing_blank = 0;
        let mut previous_blank = false;
        let mut in_headers = true;
        let mut oversized = false;
        loop {
            let line_start = message.len();
            // Leave room to recognize the next envelope even at the record limit.
            let limit = self.message_limit.saturating_sub(line_start) + ENVELOPE_LIMIT;
            let (present, truncated) =
                self.read_line(&mut message, if oversized { ENVELOPE_LIMIT } else { limit })?;
            if !present {
                self.finished = true;
                break;
            }
            let line = &message[line_start..];
            if !truncated
                && line.starts_with(FROM_PREFIX)
                && (looks_like_envelope(line)
                    || (self.allow_short_envelopes
                        && (in_headers || previous_blank)
                        && line[FROM_PREFIX.len()..]
                            .split(|b| b.is_ascii_whitespace())
                            .filter(|word| !word.is_empty())
                            .count()
                            == 1))
            {
                message.truncate(line_start);
                break;
            }

            let blank_len = match line {
                b"\n" | b"\r\n" => line.len(),
                _ => 0,
            };
            // The first blank line is the header/body delimiter, even for an
            // empty body. Only a subsequent blank can be archive framing.
            trailing_blank = if in_headers { 0 } else { blank_len };
            previous_blank = blank_len > 0;
            in_headers &= blank_len == 0;
            if line
                .strip_prefix(b">")
                .is_some_and(|rest| self.format.quotes(rest))
            {
                message.copy_within(line_start + 1.., line_start);
                message.pop();
            }
            if oversized {
                message.clear();
            } else if truncated || message.len() - trailing_blank > self.message_limit {
                oversized = true;
                message = Vec::new();
            }
        }
        if oversized {
            return Err(io::Error::new(
                io::ErrorKind::FileTooLarge,
                "MBOX message exceeds the size limit",
            ));
        }
        message.truncate(message.len() - trailing_blank);
        Ok(Some(message))
    }

    /// Append at most `limit` bytes while consuming the entire physical line.
    fn read_line(&mut self, output: &mut Vec<u8>, mut limit: usize) -> io::Result<(bool, bool)> {
        let mut present = false;
        let mut truncated = false;
        loop {
            let chunk = match self.reader.fill_buf() {
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                result => result?,
            };
            if chunk.is_empty() {
                return Ok((present, truncated));
            }
            let newline = chunk.iter().position(|&byte| byte == b'\n');
            let consumed = newline.map_or(chunk.len(), |index| index + 1);
            let saved = consumed.min(limit);
            let needed = output.len() + saved;
            if needed > output.capacity() {
                let capacity = (output.capacity() * 2)
                    .min(output.len() + limit)
                    .max(needed);
                output.reserve_exact(capacity - output.len());
            }
            output.extend_from_slice(&chunk[..saved]);
            limit -= saved;
            present = true;
            truncated |= saved < consumed;
            self.reader.consume(consumed);
            if newline.is_some() {
                return Ok((present, truncated));
            }
        }
    }
}

/// Whether a `From ` line reads as a delivery envelope (`From sender date`),
/// which carries a clock time and a four-digit year.
fn looks_like_envelope(line: &[u8]) -> bool {
    let Ok(line) = std::str::from_utf8(line) else {
        return false;
    };
    let mut fields = line.split_ascii_whitespace().skip(2);
    if !matches!(
        fields.next(),
        Some("Mon" | "Tue" | "Wed" | "Thu" | "Fri" | "Sat" | "Sun")
    ) || !matches!(
        fields.next(),
        Some(
            "Jan"
                | "Feb"
                | "Mar"
                | "Apr"
                | "May"
                | "Jun"
                | "Jul"
                | "Aug"
                | "Sep"
                | "Oct"
                | "Nov"
                | "Dec"
        )
    ) || !fields
        .next()
        .and_then(|field| field.parse::<u8>().ok())
        .is_some_and(|day| (1..=31).contains(&day))
    {
        return false;
    }
    let Some(time) = fields.next() else {
        return false;
    };
    let bytes = time.as_bytes();
    let has_time = matches!(bytes.len(), 5 | 8)
        && bytes.iter().enumerate().all(|(index, byte)| {
            if index % 3 == 2 {
                *byte == b':'
            } else {
                byte.is_ascii_digit()
            }
        });
    has_time
        && fields.any(|word| {
            let bytes = word.as_bytes();
            bytes.len() == 4 && bytes.iter().all(u8::is_ascii_digit)
        })
}

impl<R: BufRead> Iterator for MboxReader<R> {
    type Item = io::Result<Vec<u8>>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.finished {
            return None;
        }
        let message = self.read_message();
        if match &message {
            Ok(message) => message.is_none(),
            Err(err) => err.kind() != io::ErrorKind::FileTooLarge,
        } {
            self.finished = true;
        }
        message.transpose()
    }
}

#[derive(Debug, PartialEq, serde::Serialize)]
pub(crate) struct MboxMetadata {
    pub seen: bool,
    pub flagged: bool,
    pub labels: Vec<String>,
}

fn gmail_labels(mut raw: &[u8]) -> impl Iterator<Item = &[u8]> {
    std::iter::from_fn(move || {
        if raw.is_empty() {
            return None;
        }
        let mut rest = raw;
        while let Some((first, tail)) = rest.split_first() {
            if *first == b',' {
                let label = &raw[..raw.len() - rest.len()];
                raw = tail;
                return Some(label);
            }
            // RFC 2047 Q encoding also allows some literal commas.
            if let Some(word) = rest.strip_prefix(b"=?") {
                let mut fields = word.splitn(3, |&byte| byte == b'?');
                if let (Some(_), Some(b"Q" | b"q" | b"B" | b"b"), Some(value)) =
                    (fields.next(), fields.next(), fields.next())
                {
                    if let Some(end) = value.windows(2).position(|pair| pair == b"?=") {
                        rest = &value[end + 2..];
                        continue;
                    }
                }
            }
            rest = tail;
        }
        Some(std::mem::take(&mut raw))
    })
}

pub(crate) fn message_metadata(headers: &[MailHeader<'_>]) -> MboxMetadata {
    let mozilla = headers
        .get_first_value("X-Mozilla-Status")
        .and_then(|value| {
            let hex = value.trim();
            (hex.len() == 4 && hex.bytes().all(|byte| byte.is_ascii_hexdigit()))
                .then(|| u16::from_str_radix(hex, 16).ok())
                .flatten()
        });
    let mut gmail_seen = None;
    let mut gmail_starred = false;
    let mut labels = Vec::<String>::new();
    for header in headers.get_all_headers("X-Gmail-Labels") {
        // Split the raw field before RFC 2047 decoding. An encoded comma
        // belongs to its label, while raw commas delimit labels.
        for part in gmail_labels(header.get_value_raw()) {
            let field = [b"X: ".as_slice(), part.trim_ascii()].concat();
            let Ok((header, _)) = mailparse::parse_header(&field) else {
                continue;
            };
            let value = header.get_value();
            let label = value.trim();
            match label.to_lowercase().as_str() {
                "unread" | "okunmadı" => gmail_seen = Some(false),
                "opened" | "okundu" => {
                    gmail_seen.get_or_insert(true);
                }
                "starred" | "yıldızlı" => gmail_starred = true,
                "" | "inbox" | "sent" | "sent mail" | "trash" | "spam" | "draft" | "drafts"
                | "all mail" | "important" | "muted" | "snoozed" | "chat" | "chats"
                | "gelen kutusu" | "gönderilmiş" | "gönderilenler" | "çöp kutusu" | "taslaklar"
                | "tüm postalar" | "önemli" => {}
                _ if !labels.iter().any(|value| value.eq_ignore_ascii_case(label)) => {
                    labels.push(label.to_owned());
                }
                _ => {}
            }
        }
    }
    MboxMetadata {
        seen: mozilla
            .map(|flags| flags & 0x0001 != 0)
            .or(gmail_seen)
            .or_else(|| {
                headers
                    .get_first_value("Status")
                    .map(|value| value.contains('R'))
            })
            .unwrap_or(true),
        flagged: mozilla.map_or_else(
            || {
                gmail_starred
                    || headers
                        .get_first_value("X-Status")
                        .is_some_and(|value| value.contains('F'))
            },
            |flags| flags & 0x0004 != 0,
        ),
        labels,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::BufReader;

    fn export(messages: &[&[u8]], format: MboxFormat) -> Vec<u8> {
        let mut output = Vec::new();
        write_mbox(&mut output, messages, format).unwrap();
        output
    }

    fn import(archive: &[u8], format: MboxFormat) -> Vec<Vec<u8>> {
        let reader = BufReader::with_capacity(7, archive);
        MboxReader::new(reader, format)
            .collect::<io::Result<_>>()
            .unwrap()
    }

    #[test]
    fn mboxrd_round_trips_message_bytes_and_quoted_lines() {
        let messages: &[&[u8]] = &[
            b"Subject: CRLF\r\n\r\nFrom bare\r\n>From quoted\r\n>>From double\r\n\r\n",
            b"Subject: LF\n\nFrom\n From indented\n> From spaced\n>quoted text\n\xff\n",
        ];
        let archive = export(messages, MboxFormat::MboxRd);

        assert_eq!(import(&archive, MboxFormat::MboxRd), messages);
        assert!(archive
            .windows(b"\r\n>From bare\r\n".len())
            .any(|line| line == b"\r\n>From bare\r\n"));
        assert!(archive
            .windows(b"\r\n>>From quoted\r\n".len())
            .any(|line| line == b"\r\n>>From quoted\r\n"));
        assert!(archive
            .windows(b"\r\n>>>From double\r\n".len())
            .any(|line| line == b"\r\n>>>From double\r\n"));
    }

    #[test]
    fn mboxo_escapes_only_bare_from_lines() {
        let message = b"Subject: Quoting\n\nFrom bare\n>From ambiguous\n>>From double\n";
        let archive = export(&[message], MboxFormat::MboxO);
        assert_eq!(
            archive.strip_prefix(ENVELOPE).unwrap(),
            b"Subject: Quoting\n\n>From bare\n>From ambiguous\n>>From double\n\n",
        );
        assert_eq!(
            import(&archive, MboxFormat::MboxO),
            [b"Subject: Quoting\n\nFrom bare\nFrom ambiguous\n>>From double\n".as_slice()],
        );

        let unambiguous = b"Subject: Round trip\n\nFrom bare\n";
        assert_eq!(
            import(
                &export(&[unambiguous], MboxFormat::MboxO),
                MboxFormat::MboxO
            ),
            [unambiguous.as_slice()]
        );
    }

    #[test]
    fn preserves_empty_bodies_and_trailing_body_blank_lines() {
        let messages: &[&[u8]] = &[
            b"Subject: Empty\n\n",
            b"Subject: Empty CRLF\r\n\r\n",
            b"Subject: Blank lines\n\n\n\n",
        ];
        for format in [MboxFormat::MboxO, MboxFormat::MboxRd] {
            assert_eq!(import(&export(messages, format), format), messages);
        }
    }

    #[test]
    fn parses_multiple_external_records_including_final_line_without_lf() {
        let archive = b"From alice@example.net Fri Jun 23 02:56:55 2000\r\nSubject: One\r\n\r\n>From body\r\n\r\nFrom bob@example.net Sat Jun 24 02:56:55 2000\nSubject: Two\n\nlast line";
        assert_eq!(
            import(archive, MboxFormat::MboxRd),
            [
                b"Subject: One\r\n\r\nFrom body\r\n".as_slice(),
                b"Subject: Two\n\nlast line".as_slice(),
            ]
        );
    }

    #[test]
    fn quotes_body_lines_that_look_like_envelopes() {
        let message =
            b"Subject: Envelope in body\n\nFrom other@example.net Fri Jun 23 02:56:55 2000\n";
        let next = b"Subject: Next\n\nOther content\n";
        for format in [MboxFormat::MboxO, MboxFormat::MboxRd] {
            let messages = [message.as_slice(), next.as_slice()];
            assert_eq!(import(&export(&messages, format), format), messages);
        }
    }

    #[test]
    fn unquoted_from_lines_inside_a_body_do_not_split_the_message() {
        // Written by a tool that neither quotes "From " lines nor is careful.
        let archive = b"From alice@example.net Fri Jun 23 02:56:55 2000\n\
            Subject: Plan\n\nThe schedule is fixed.\nFrom here on, nothing moves.\n\
            From 9 to 5 we work.\n\n\
            From bob@example.net Sat Jun 24 02:56:55 2000\nSubject: Next\n\nsecond\n";
        for format in [MboxFormat::MboxO, MboxFormat::MboxRd] {
            assert_eq!(
                import(archive, format),
                [
                    b"Subject: Plan\n\nThe schedule is fixed.\nFrom here on, nothing moves.\nFrom 9 to 5 we work.\n".as_slice(),
                    b"Subject: Next\n\nsecond\n".as_slice(),
                ]
            );
        }
    }

    #[test]
    fn preserves_unquoted_short_from_lines_after_blanks_in_dated_archives() {
        let first =
            b"Subject: First\r\n\r\nFrom sender\r\n\r\nFrom here\r\nKeep this paragraph.\r\n";
        let second = b"Subject: Second\r\n\r\nSecond message.\r\n";
        let archive = [ENVELOPE, first.as_slice(), b"\r\n", ENVELOPE, second].concat();

        for format in [MboxFormat::MboxO, MboxFormat::MboxRd] {
            assert_eq!(import(&archive, format), [first.as_slice(), second]);
        }
    }

    #[test]
    fn an_envelope_without_a_preceding_blank_line_still_starts_a_message() {
        let archive = b"From a@example.net Fri Jun 23 02:56:55 2000\r\nSubject: One\r\n\r\nbody\r\n\
            From b@example.net Sat Jun 24 02:56:55 2000\r\nSubject: Two\r\n\r\nmore\r\n\
            From 1600000000@xxx Mon Jan 01 00:00:00 +0000 2024\nSubject: Three\nFrom c Thu Jan  1 00:00:00 1970\n";
        assert_eq!(
            import(archive, MboxFormat::MboxRd),
            [
                b"Subject: One\r\n\r\nbody\r\n".as_slice(),
                b"Subject: Two\r\n\r\nmore\r\n".as_slice(),
                b"Subject: Three\n".as_slice(),
                b"".as_slice(),
            ]
        );
        assert!(looks_like_envelope(
            b"From MAILER-DAEMON Thu Jan  1 00:00:00 1970\n"
        ));
        for prose in [
            &b"From here on, nothing moves.\n"[..],
            b"From 9 to 5 we work in 2024.\n",
            b"From me at 10:30.\n",
            b"From me at 10:30 in 2024\n",
            b"From \xff\xfe 10:30:00 2024\n",
        ] {
            assert!(
                !looks_like_envelope(prose),
                "{:?}",
                String::from_utf8_lossy(prose)
            );
        }
    }

    #[test]
    fn export_terminates_an_unterminated_line_and_handles_empty_archives() {
        let format = MboxFormat::MboxRd;
        assert!(export(&[], format).is_empty());
        assert!(import(b"", format).is_empty());
        let archive = export(&[b"Subject: No final LF\n\ntext"], format);
        assert_eq!(
            import(&archive, format),
            [b"Subject: No final LF\n\ntext\n".as_slice()]
        );
    }

    #[test]
    fn reports_missing_initial_envelope_once() {
        let mut reader =
            MboxReader::new(b"Subject: Bare message\n\n".as_slice(), MboxFormat::MboxRd);
        assert_eq!(
            reader.next().unwrap().unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
        assert!(reader.next().is_none());
    }

    #[test]
    fn skips_oversized_lines_and_resumes_at_the_next_envelope() {
        let mut archive = ENVELOPE.to_vec();
        archive.extend(b"Subject: Large\r\n\r\n");
        archive.extend(std::iter::repeat_n(b'x', 4096));
        archive.extend(b"\r\n\r\nFrom 9 to 5 is prose.\r\n");
        archive.extend(ENVELOPE);
        archive.extend(b"Subject: Next\r\n\r\n>>>From original\r\n");
        let mut reader = MboxReader::new(
            BufReader::with_capacity(3, archive.as_slice()),
            MboxFormat::MboxRd,
        );
        reader.message_limit = 64;
        assert_eq!(
            reader.next().unwrap().unwrap_err().kind(),
            io::ErrorKind::FileTooLarge
        );
        assert_eq!(
            reader.next().unwrap().unwrap(),
            b"Subject: Next\r\n\r\n>>From original\r\n"
        );
        assert!(reader.next().is_none());
    }

    #[test]
    fn mail_flags_and_labels_respect_source_metadata_and_encoded_commas() {
        let headers = |raw| mailparse::parse_headers(raw).unwrap().0;
        let metadata = message_metadata(&headers(b"Status: O\r\nX-Status: AF\r\n\r\n"));
        assert!(!metadata.seen);
        assert!(metadata.flagged);
        let metadata = message_metadata(&headers(
            b"Status: RO\r\nX-Status: F\r\nX-Mozilla-Status: 0000\r\n\r\n",
        ));
        assert!(!metadata.seen);
        assert!(!metadata.flagged);
        let metadata = message_metadata(&headers(
            concat!(
                "X-Mozilla-Status: garbage\r\n",
                "X-Gmail-Labels: Inbox,Sent, Trash,Unread,Starred,\r\n",
                "\t=?UTF-8?Q?Work,_Caf=C3=A9?=,Project/Sub,Category Personal\r\n",
                "X-Gmail-Labels: project/sub,Okunmadı,Gelen Kutusu,Çöp Kutusu\r\n\r\n",
            )
            .as_bytes(),
        ));
        assert!(!metadata.seen);
        assert!(metadata.flagged);
        assert_eq!(
            metadata.labels,
            ["Work, Café", "Project/Sub", "Category Personal"]
        );
    }
}
