//! Local decoding for unstructured MIME fields and attachment names.
//! Parse structured header syntax before decoding any user-controlled text.

use base64::{engine::general_purpose::STANDARD, Engine};
use std::collections::BTreeMap;

fn charset(label: &str, bytes: &[u8]) -> Option<String> {
    let (windows, turkish) = match label.to_ascii_lowercase().as_str() {
        "utf-8" | "utf8" | "" => return String::from_utf8(bytes.to_vec()).ok(),
        "us-ascii" | "ascii" if bytes.is_ascii() => return String::from_utf8(bytes.to_vec()).ok(),
        "iso-8859-1" | "iso8859-1" | "latin1" => (false, false),
        "iso-8859-9" | "iso8859-9" | "latin5" => (false, true),
        "windows-1252" | "cp1252" => (true, false),
        "windows-1254" | "cp1254" => (true, true),
        _ => return None,
    };
    // Windows C1 positions, with replacement characters for undefined bytes.
    const C1: [char; 32] = [
        '€', '�', '‚', 'ƒ', '„', '…', '†', '‡', 'ˆ', '‰', 'Š', '‹', 'Œ', '�', 'Ž', '�', '�', '‘',
        '’', '“', '”', '•', '–', '—', '˜', '™', 'š', '›', 'œ', '�', 'ž', 'Ÿ',
    ];
    Some(
        bytes
            .iter()
            .map(|&b| match b {
                0x8e | 0x9e if windows && turkish => '�',
                0x80..=0x9f if windows => C1[(b - 0x80) as usize],
                0xd0 if turkish => 'Ğ',
                0xdd if turkish => 'İ',
                0xde if turkish => 'Ş',
                0xf0 if turkish => 'ğ',
                0xfd if turkish => 'ı',
                0xfe if turkish => 'ş',
                _ => char::from(b),
            })
            .collect(),
    )
}

// Both Q and extended parameters use two hex digits, but only Q maps '_'.
fn unescape(text: &str, marker: u8) -> Option<Vec<u8>> {
    let mut input = text.bytes();
    let mut out = Vec::with_capacity(text.len());
    while let Some(b) = input.next() {
        out.push(if b == marker {
            let hi = char::from(input.next()?).to_digit(16)?;
            let lo = char::from(input.next()?).to_digit(16)?;
            (hi * 16 + lo) as u8
        } else if marker == b'=' && b == b'_' {
            b' '
        } else {
            b
        });
    }
    Some(out)
}

fn word(input: &str) -> Option<(String, usize)> {
    // Bound lookahead even for a long series of false starts.
    let bytes = input.as_bytes();
    let limit = bytes.len().min(75);
    let end = bytes[2..limit].iter().position(|&b| b == b'?')? + 2;
    let label = &input[2..end];
    let encoding = *bytes.get(end + 1)?;
    let start = end + 3;
    if label.is_empty() || bytes.get(end + 2) != Some(&b'?') {
        return None;
    }
    let stop = bytes.get(start..limit)?.iter().position(|&b| b == b'?')? + start;
    if stop == start
        || stop + 2 > limit
        || bytes[stop + 1] != b'='
        || !bytes[2..stop].iter().all(u8::is_ascii_graphic)
    {
        return None;
    }
    let data = &input[start..stop];
    let decoded = match encoding {
        b'q' | b'Q' => unescape(data, b'=')?,
        b'b' | b'B' => STANDARD.decode(data).ok()?,
        _ => return None,
    };
    let name = label.split('*').next()?;
    if name.is_empty() {
        return None;
    }
    Some((charset(name, &decoded)?, stop + 2))
}

/// Decode RFC 2047 for display. Preserve malformed and unsupported words literally.
/// The result is untrusted display text and must never be injected into wire headers.
pub fn decode_rfc2047(mut input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut adjacent = false;
    while let Some(pos) = input.find("=?") {
        let (gap, candidate) = input.split_at(pos);
        if let Some((text, used)) = word(candidate) {
            let whitespace = gap.split("\r\n").enumerate().all(|(i, line)| {
                (i == 0 || !line.is_empty()) && line.bytes().all(|b| matches!(b, b' ' | b'\t'))
            });
            if !adjacent || !whitespace {
                out.push_str(gap);
            }
            out.push_str(&text);
            input = &candidate[used..];
            adjacent = true;
        } else {
            out.push_str(gap);
            out.push('=');
            input = &candidate[1..];
            adjacent = false;
        }
    }
    out.push_str(input);
    out
}

// Split outside quoted strings. Keep literal Windows separators from clients
// that send unescaped paths, while accepting escaped quotes and backslashes.
fn parameters(header: &str) -> impl Iterator<Item = (String, String)> + '_ {
    let (mut quoted, mut escaped) = (false, false);
    header
        .split(move |c| {
            if escaped {
                escaped = false;
            } else if quoted && c == '\\' {
                escaped = true;
            } else if c == '"' {
                quoted = !quoted;
            } else if !quoted && c == ';' {
                return true;
            }
            false
        })
        .filter_map(|field| {
            let (key, value) = field.trim().split_once('=')?;
            let value = value.trim();
            let text = if let Some(rest) = value.strip_prefix('"') {
                let mut chars = rest.strip_suffix('"')?.chars().peekable();
                let mut s = String::new();
                while let Some(c) = chars.next() {
                    if c == '"' {
                        return None;
                    }
                    if c == '\\' && matches!(chars.peek(), Some('"' | '\\')) {
                        s.push(chars.next()?);
                    } else {
                        s.push(c);
                    }
                }
                s
            } else {
                value.to_owned()
            };
            Some((key.trim().to_ascii_lowercase(), text))
        })
}

fn assemble(parts: &BTreeMap<usize, (bool, String)>) -> Option<String> {
    let mut label = "";
    let mut bytes = Vec::new();
    for (expected, (&index, (encoded, value))) in parts.iter().enumerate() {
        if index != expected {
            return None;
        }
        if *encoded {
            let data = if index == 0 {
                let (name, rest) = value.split_once('\'')?;
                label = name;
                rest.split_once('\'')?.1
            } else {
                value
            };
            bytes.extend(unescape(data, b'%')?);
        } else {
            bytes.extend_from_slice(value.as_bytes());
        }
    }
    // A multi-byte UTF-8 character may cross segment boundaries.
    charset(label, &bytes).filter(|s| !s.is_empty())
}

/// Return a decoded, unsanitized parameter from a disposition or content type.
/// Prefer complete numbered segments, then a single extended value, then plain.
/// Ambiguous or incomplete continuations are discarded as a unit.
pub fn decode_rfc2231(header: &str, parameter: &str) -> Option<String> {
    let parameter = parameter.to_ascii_lowercase();
    let mut parts = BTreeMap::new();
    let mut valid = true;
    let (mut plain, mut extended) = (None, None);
    for (key, value) in parameters(header) {
        let Some(suffix) = key.strip_prefix(&parameter) else {
            continue;
        };
        if suffix.is_empty() {
            if !value.is_empty() {
                plain.get_or_insert(value);
            }
        } else if suffix == "*" {
            extended.get_or_insert(value);
        } else if let Some(number) = suffix.strip_prefix('*') {
            let digits = number.strip_suffix('*').unwrap_or(number);
            if !digits.bytes().all(|b| b.is_ascii_digit())
                || (digits.len() > 1 && digits.starts_with('0'))
            {
                valid = false;
                continue;
            }
            let Ok(index) = digits.parse::<usize>() else {
                valid = false;
                continue;
            };
            if parts
                .insert(index, (number.ends_with('*'), value))
                .is_some()
            {
                valid = false;
            }
        }
    }
    if valid {
        if let Some(text) = assemble(&parts) {
            return Some(text);
        }
    }
    extended
        .and_then(|value| assemble(&BTreeMap::from([(0, (true, value))])))
        .or_else(|| plain.map(|s| decode_rfc2047(&s)))
}

/// Decode the filename (or content-type name) and produce one portable component.
pub fn decode_attachment_filename(header: &str) -> Option<String> {
    decode_rfc2231(header, "filename")
        .or_else(|| decode_rfc2231(header, "name"))
        .map(|name| sanitize_filename(&name))
}

/// Keep the visible basename before the first NUL. Limit the result to 255
/// UTF-8 bytes, retaining a short final extension. Callers still own collision
/// handling and safe file creation within their chosen directory.
pub fn sanitize_filename(input: &str) -> String {
    let prefix = input.split('\0').next().unwrap_or_default();
    let leaf = prefix.rsplit(['/', '\\']).next().unwrap_or_default();
    let clean:String=leaf.chars().filter(|c| !c.is_control() &&
        !matches!(c,'\u{061c}'|'\u{200b}'..='\u{200f}'|'\u{2028}'..='\u{202e}'|'\u{2060}'..='\u{206f}'|'\u{feff}'))
        .map(|c|if matches!(c,'<'|'>'|':'|'"'|'|'|'?'|'*') {'_'} else {c}).collect();
    let trim = |c: char| c == '.' || c.is_whitespace();
    let mut name = clean.trim_matches(trim).to_owned();
    if name.is_empty() {
        return "attachment".into();
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON" | "NUL" | "PRN" | "AUX" | "CONIN$" | "CONOUT$"
    ) || stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"))
        .is_some_and(|n| {
            matches!(
                n,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    {
        name.insert(0, '_');
    }
    if name.len() > 255 {
        let ext = name
            .rfind('.')
            .filter(|&i| name.len() - i <= 32)
            .map_or("", |i| &name[i..]);
        let mut end = 255 - ext.len();
        while !name.is_char_boundary(end) {
            end -= 1;
        }
        return format!("{}{ext}", name[..end].trim_end_matches(trim));
    }
    name
}

#[cfg(test)]
mod tests {
    use super::*;

    macro_rules! cases {
        ($function:ident, $($name:ident: $input:expr => $expected:expr),+ $(,)?) => {
            $(
                #[test]
                fn $name() {
                    assert_eq!($function($input), $expected);
                }
            )+
        };
    }

    cases!(decode_rfc2047,
        plain_unicode: "İstanbul" => "İstanbul",
        turkish_q: "=?UTF-8?Q?G=C3=BCnayd=C4=B1n_D=C3=BCnya?=" => "Günaydın Dünya",
        turkish_b: "=?utf-8?b?xLDEn8O8xZ/DtsOn?=" => "İğüşöç",
        latin5: "=?ISO-8859-9?Q?=D0=DD=DE=F0=FD=FE?=" => "ĞİŞğış",
        cp1254: "=?Windows-1254?q?=80_I=FE=FD=F0=FD?=" => "€ Işığı",
        cp1252: "=?windows-1252?Q?=93=8E=94=96=80?=" => "“Ž”–€",
        latin1: "=?ISO-8859-1?Q?=D0=DD=DE=F0=FD=FE?=" => "ÐÝÞðýþ",
        language: "=?utf-8*tr?Q?=c4=b0?=" => "İ",
        literal_underscore: "=?utf-8?Q?a=5Fb=3Dc?=" => "a_b=c",
        folded: "Re: =?utf-8?B?QQ==?= \r\n\t=?latin5?Q?=DE?= !" => "Re: AŞ !",
        bare_break: "=?utf8?q?a?=\r\n=?utf8?q?b?=" => "a\r\nb",
        no_gap: "=?utf8?q?a?==?utf8?q?b?=" => "ab",
        meaningful_gap: "=?utf8?q?a?= + =?utf8?q?b?=" => "a + b",
        bad_neighbor: "=?utf8?q?a?=  =?utf8?B?!!!?=" => "a  =?utf8?B?!!!?=",
        invalid_base64: "=?utf8?B?*AAA?=" => "=?utf8?B?*AAA?=",
        bad_padding: "=?utf8?B?QQ=?=" => "=?utf8?B?QQ=?=",
        bad_bits: "=?utf8?B?QR==?=" => "=?utf8?B?QR==?=",
        bad_q_hex: "=?utf8?Q?=ZZ?=" => "=?utf8?Q?=ZZ?=",
        short_q: "=?utf8?Q?=A?=" => "=?utf8?Q?=A?=",
        dangling_q: "=?utf8?Q?ab=?=" => "=?utf8?Q?ab=?=",
        unknown_charset: "=?other?Q?abc?=" => "=?other?Q?abc?=",
        invalid_utf8: "=?utf8?Q?=FF?=" => "=?utf8?Q?=FF?=",
        invalid_encoding: "=?utf8?X?abc?=" => "=?utf8?X?abc?=",
        raw_unicode: "=?utf8?Q?İ?=" => "=?utf8?Q?İ?=",
        partial: "=?utf8?" => "=?utf8?",
        recover: "=?oops =?utf8?Q?ok?=" => "=?oops ok",
    );

    fn filename(header: &str) -> String {
        decode_attachment_filename(header).unwrap()
    }

    cases!(filename,
        segments: "attachment; filename*0*=utf-8''T%C3%BCrk; filename*1*=%C3%A7e.pdf" => "Türkçe.pdf",
        split_character: "filename*1*=%B0zmir; filename*0*=UTF-8'tr'%C4" => "İzmir",
        mixed_segments: "filename*0*=iso-8859-9''%DD%FE; filename*1=.txt" => "İş.txt",
        plain_segments: "filename*0=100%; filename*1=done" => "100%done",
        extended_wins: "filename=a; FILENAME*=windows-1254'tr'%DEubat.xls" => "Şubat.xls",
        type_name: "application/pdf; name=\"=?ISO-8859-9?Q?=DD=FE.pdf?=\"" => "İş.pdf",
        quoted_semicolon: r#"filename="a;b.txt"; size=2"# => "a;b.txt",
        quoted_escape: r#"filename="a\"b.txt""# => "a_b.txt",
        literal_plus: "filename*=utf-8''a+b_c%20d" => "a+b_c d",
        no_double_decode: "filename*=utf-8''%252Fetc" => "%2Fetc",
        gap: "filename=x; filename*0=a; filename*2=b" => "x",
        duplicate: "filename=x; filename*0=a; filename*0=b" => "x",
        huge_index: "filename=x; filename*0=a; filename*999999999999999999999999=b" => "x",
        malformed_escape: "filename*=UTF-8''%XZ; filename=ok" => "ok",
        incomplete_escape: "filename*=UTF-8''%A; filename=ok" => "ok",
        bad_prefix: "filename*=abc; filename=ok" => "ok",
        encoded_path: "filename*=utf-8''..%2f..%5Cevil.exe" => "evil.exe",
        encoded_nul: "filename*=UTF-8''malware.exe%00.pdf" => "malware.exe",
        encoded_bidi: "filename*=UTF-8''report%E2%80%AEfdp.exe" => "reportfdp.exe",
        encoded_reserved: "filename=\"=?utf-8?B?Q09O?=\"" => "_CON",
        windows_path: r#"filename="C:\temp\..\evil.exe""# => "evil.exe",
    );

    cases!(sanitize_filename,
        traversal: "../../etc/passwd" => "passwd",
        backslashes: r"..\..\x" => "x",
        nul: "malware.exe\0.pdf" => "malware.exe",
        nul_before_path: "evil.exe\0/foo.jpg" => "evil.exe",
        bidi: "a\u{202e}b\u{202c}c\u{2066}d\u{2069}" => "abcd",
        controls: "C\r\nON.txt" => "_CON.txt",
        con: "con .pdf" => "_con .pdf",
        nul_device: "NUL" => "_NUL",
        printer: "PrN.txt" => "_PrN.txt",
        serial: "COM1.tar.gz" => "_COM1.tar.gz",
        parallel: "lpt²" => "_lpt²",
        ordinary: "COM10.txt" => "COM10.txt",
        stream: "a:b*?.txt" => "a_b__.txt",
        dots: ".." => "attachment",
        empty_leaf: "dir/" => "attachment",
        trailing: " .report.pdf. " => "report.pdf",
        long_utf8: &format!("{}.pdf","ğ".repeat(300)) => format!("{}.pdf","ğ".repeat(125)),
        long_ascii: &"a".repeat(500) => "a".repeat(255),
    );

    #[test]
    fn missing_or_invalid() {
        for header in [
            "attachment",
            "xfilename=bad",
            "filename*1=x",
            "filename*=utf-8''%ff",
            "filename=\"open",
        ] {
            assert_eq!(decode_attachment_filename(header), None, "{header}");
        }
    }

    #[test]
    fn word_length_boundary() {
        for n in [63, 64] {
            let body = "a".repeat(n);
            let input = format!("=?utf-8?Q?{body}?=");
            assert_eq!(
                decode_rfc2047(&input),
                if input.len() <= 75 { body } else { input }
            );
        }
    }
}
