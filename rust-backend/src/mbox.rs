//! Read and write MBOXO and MBOXRD archives containing raw RFC 5322 messages.

use std::io::{self, BufRead, Write};

const FROM_PREFIX: &[u8] = b"From ";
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
    started: bool,
    finished: bool,
}

impl<R: BufRead> MboxReader<R> {
    pub fn new(reader: R, format: MboxFormat) -> Self {
        Self {
            reader,
            format,
            started: false,
            finished: false,
        }
    }

    fn read_message(&mut self) -> io::Result<Option<Vec<u8>>> {
        let mut line = Vec::new();
        if !self.started {
            if self.reader.read_until(b'\n', &mut line)? == 0 {
                return Ok(None);
            }
            if !line.starts_with(FROM_PREFIX) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "missing MBOX envelope",
                ));
            }
            self.started = true;
        }

        let mut message = Vec::new();
        let mut trailing_blank = 0;
        let mut in_headers = true;
        loop {
            line.clear();
            if self.reader.read_until(b'\n', &mut line)? == 0 {
                self.finished = true;
                break;
            }
            if line.starts_with(FROM_PREFIX)
                && (in_headers || trailing_blank > 0 || looks_like_envelope(&line))
            {
                break;
            }

            trailing_blank = match line.as_slice() {
                b"\n" | b"\r\n" => line.len(),
                _ => 0,
            };
            in_headers &= trailing_blank == 0;
            let content = line
                .strip_prefix(b">")
                .filter(|rest| self.format.quotes(rest))
                .unwrap_or(&line);
            message.extend_from_slice(content);
        }
        message.truncate(message.len() - trailing_blank);
        Ok(Some(message))
    }
}

/// Whether a `From ` line reads as a delivery envelope (`From sender date`),
/// which always carries a clock time and a four-digit year. RFC 4155 puts an
/// empty line before every envelope, and the reader trusts that first; this
/// check only rescues archives whose writer left the empty line out. Without
/// it, any body line that starts with "From " in an archive that does not
/// quote such lines would cut a message in two.
fn looks_like_envelope(line: &[u8]) -> bool {
    let Ok(line) = std::str::from_utf8(line) else {
        return false;
    };
    let mut time = false;
    let mut year = false;
    // Skip "From" and the sender.
    for word in line.split_ascii_whitespace().skip(2) {
        let bytes = word.as_bytes();
        time |= matches!(bytes.len(), 5 | 8)
            && bytes.iter().enumerate().all(|(index, byte)| {
                if index % 3 == 2 {
                    *byte == b':'
                } else {
                    byte.is_ascii_digit()
                }
            });
        year |= bytes.len() == 4 && bytes.iter().all(u8::is_ascii_digit);
    }
    time && year
}

impl<R: BufRead> Iterator for MboxReader<R> {
    type Item = io::Result<Vec<u8>>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.finished {
            return None;
        }
        let message = self.read_message();
        if !matches!(message, Ok(Some(_))) {
            self.finished = true;
        }
        message.transpose()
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
}
