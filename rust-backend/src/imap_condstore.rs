//! Pure RFC 7162 helpers for one mailbox. The session owns capability
//! negotiation, new UID discovery, and committing a completed sync.

use std::collections::{BTreeMap, HashSet};

/// Count every expanded UID, including duplicates, against one response budget.
const MAX_VANISHED_UIDS: usize = 65_536;
const MAX_MODSEQ: u64 = i64::MAX as u64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CondstoreCheckpoint {
    pub uid_validity: u32,
    pub highest_modseq: u64,
    /// Highest UID covered by the last sync, or zero for an empty mailbox.
    pub last_uid: u32,
    pub qresync_supported: bool,
}

impl CondstoreCheckpoint {
    pub fn is_valid(&self) -> bool {
        self.uid_validity != 0 && (1..=MAX_MODSEQ).contains(&self.highest_modseq)
    }
}

/// Server-advertised MODSEQ capability from an IMAP SELECT/EXAMINE response.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ServerModseqState {
    /// Mailbox supports persistent mod-sequences (`1..=i64::MAX`).
    HighestModseq(u64),
    /// Server explicitly advertised `[NOMODSEQ]`; fall back to a full sync.
    NoModseq,
    /// Server advertised `[HIGHESTMODSEQ 0]`; no usable mod-sequence baseline.
    HighestModseqZero,
    /// Malformed or out-of-range HIGHESTMODSEQ response code.
    Invalid,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FullResyncReason {
    InvalidCheckpoint,
    UidValidityMissing,
    UidValidityChanged,
    NoModseq,
    HighestModseqZero,
    InvalidServerModseq,
    ModseqRollback,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MailboxSyncPlan {
    QresyncDelta,
    CondstoreDelta,
    FullResync(FullResyncReason),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VanishedParseError {
    Malformed,
    BudgetExceeded,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CondstoreFlags {
    pub modseq: u64,
    pub seen: bool,
    pub flagged: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum CondstoreDeltaPlan {
    /// Discard the delta and establish a fresh mailbox checkpoint.
    FullResync,
    Apply {
        /// Sorted, unique UIDs to remove from the local cache.
        vanished_uids: Vec<u32>,
        /// Latest flags by UID for surviving local messages.
        flag_updates: BTreeMap<u32, CondstoreFlags>,
        /// Fallback after tagged success only. An explicit HIGHESTMODSEQ
        /// takes precedence even when lower (RFC 7162 section 6).
        max_observed_modseq: u64,
    },
}

/// Parse an untagged VANISHED response, its untagged body, or a bare UID set.
/// Both live and (EARLIER) responses yield sorted, unique UIDs.
///
/// An empty result means the entire response was malformed or exceeded the
/// 65,536 UID budget. On a VANISHED response, fall back to a full sync before
/// advancing the checkpoint. A valid response always contains at least one UID.
pub fn parse_qresync_vanished(line: &str) -> Vec<u32> {
    try_parse_qresync_vanished(line).unwrap_or_default()
}

/// Strict parser for untagged VANISHED responses that distinguishes malformed
/// syntax from exceeding the 65,536 UID expansion budget.
pub fn try_parse_qresync_vanished(line: &str) -> Result<Vec<u32>, VanishedParseError> {
    // Allow a single IMAP CRLF (or LF) line terminator; reject bare CR, tabs,
    // NULs, and embedded newlines per RFC 3501 / RFC 7162 ABNF.
    let line = line
        .strip_suffix("\r\n")
        .or_else(|| line.strip_suffix('\n'))
        .unwrap_or(line);
    let line = line.trim_matches(' ');
    if line.is_empty() || line.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(VanishedParseError::Malformed);
    }
    let mut fields = line.split(' ').filter(|part| !part.is_empty());
    let first = fields.next().ok_or(VanishedParseError::Malformed)?;
    let name = if first == "*" {
        fields.next().ok_or(VanishedParseError::Malformed)?
    } else {
        first
    };
    let set = if name.eq_ignore_ascii_case("VANISHED") {
        let next = fields.next().ok_or(VanishedParseError::Malformed)?;
        if next.eq_ignore_ascii_case("(EARLIER)") {
            fields.next().ok_or(VanishedParseError::Malformed)?
        } else {
            next
        }
    } else if first != "*" {
        first
    } else {
        return Err(VanishedParseError::Malformed);
    };
    if fields.next().is_some() {
        return Err(VanishedParseError::Malformed);
    }

    let mut uids = Vec::new();
    for item in set.split(',') {
        let (start, end) = match item.split_once(':') {
            Some((a, b)) => (
                parse_uid(a).ok_or(VanishedParseError::Malformed)?,
                parse_uid(b).ok_or(VanishedParseError::Malformed)?,
            ),
            None => {
                let uid = parse_uid(item).ok_or(VanishedParseError::Malformed)?;
                (uid, uid)
            }
        };
        // Check the inclusive width before extend can reserve any memory.
        let width = u64::from(start.abs_diff(end)) + 1;
        if width > (MAX_VANISHED_UIDS - uids.len()) as u64 {
            return Err(VanishedParseError::BudgetExceeded);
        }
        uids.extend(start.min(end)..=start.max(end));
    }
    uids.sort_unstable();
    uids.dedup();
    Ok(uids)
}

fn parse_uid(token: &str) -> Option<u32> {
    // IMAP nz-number excludes zero, leading zeros, and an explicit plus sign.
    if token.is_empty()
        || token.len() > 10
        || token.starts_with('0')
        || !token.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    token.parse().ok()
}

fn parse_modseq_value(token: &str) -> Option<u64> {
    if token.is_empty() || !token.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if token == "0" {
        return Some(0);
    }
    if token.starts_with('0') || token.len() > 19 {
        return None;
    }
    let value: u64 = token.parse().ok()?;
    (value <= MAX_MODSEQ).then_some(value)
}

fn extract_bracket_code(line: &str) -> Option<&str> {
    let line = line
        .strip_suffix("\r\n")
        .or_else(|| line.strip_suffix('\n'))
        .unwrap_or(line);
    if line.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return None;
    }
    let trimmed = line.trim_matches(' ');
    let start = trimmed.find('[')?;
    // Allow either a bare response code `[CODE]` or an IMAP untagged/tagged OK prefix.
    let prefix = trimmed[..start].trim_matches(' ');
    if !prefix.is_empty() {
        let mut tokens = prefix.split(' ').filter(|s| !s.is_empty());
        let ok_valid = match (tokens.next(), tokens.next(), tokens.next()) {
            (Some("*"), Some(status), None) => status.eq_ignore_ascii_case("OK"),
            (Some(status), None, None) => status.eq_ignore_ascii_case("OK"),
            _ => false,
        };
        if !ok_valid {
            return None;
        }
    }
    let rest = &trimmed[start + 1..];
    let end = rest.find(']')?;
    Some(rest[..end].trim_matches(' '))
}

/// Parse `[NOMODSEQ]` or `[HIGHESTMODSEQ <n>]` from an IMAP SELECT/EXAMINE OK line.
/// Returns `None` when the line does not carry either response code.
pub fn parse_select_modseq(line: &str) -> Option<ServerModseqState> {
    let code = extract_bracket_code(line)?;
    if code.eq_ignore_ascii_case("NOMODSEQ") {
        return Some(ServerModseqState::NoModseq);
    }
    let mut parts = code.split(' ').filter(|s| !s.is_empty());
    let keyword = parts.next()?;
    if !keyword.eq_ignore_ascii_case("HIGHESTMODSEQ") {
        return None;
    }
    let value = match (parts.next(), parts.next()) {
        (Some(raw), None) => parse_modseq_value(raw),
        _ => None,
    };
    Some(match value {
        Some(0) => ServerModseqState::HighestModseqZero,
        Some(n) => ServerModseqState::HighestModseq(n),
        None => ServerModseqState::Invalid,
    })
}

/// Parse `[UIDVALIDITY <nz-number>]` from an IMAP SELECT/EXAMINE OK line.
pub fn parse_select_uidvalidity(line: &str) -> Option<u32> {
    let code = extract_bracket_code(line)?;
    let mut parts = code.split(' ').filter(|s| !s.is_empty());
    let keyword = parts.next()?;
    if !keyword.eq_ignore_ascii_case("UIDVALIDITY") {
        return None;
    }
    match (parts.next(), parts.next()) {
        (Some(raw), None) => parse_uid(raw),
        _ => None,
    }
}

/// Decide whether a mailbox SELECT response allows QRESYNC/CONDSTORE incremental
/// sync or requires invalidation and a full resync.
pub fn evaluate_mailbox_sync_plan(
    server_uid_validity: Option<u32>,
    server_modseq: ServerModseqState,
    cp: &CondstoreCheckpoint,
) -> MailboxSyncPlan {
    if !cp.is_valid() {
        return MailboxSyncPlan::FullResync(FullResyncReason::InvalidCheckpoint);
    }
    match server_uid_validity {
        None | Some(0) => return MailboxSyncPlan::FullResync(FullResyncReason::UidValidityMissing),
        Some(v) if v != cp.uid_validity => {
            return MailboxSyncPlan::FullResync(FullResyncReason::UidValidityChanged);
        }
        Some(_) => {}
    }
    match server_modseq {
        ServerModseqState::NoModseq => MailboxSyncPlan::FullResync(FullResyncReason::NoModseq),
        ServerModseqState::HighestModseqZero => {
            MailboxSyncPlan::FullResync(FullResyncReason::HighestModseqZero)
        }
        ServerModseqState::Invalid => {
            MailboxSyncPlan::FullResync(FullResyncReason::InvalidServerModseq)
        }
        ServerModseqState::HighestModseq(modseq) if modseq < cp.highest_modseq => {
            MailboxSyncPlan::FullResync(FullResyncReason::ModseqRollback)
        }
        ServerModseqState::HighestModseq(_) => {
            if cp.qresync_supported {
                MailboxSyncPlan::QresyncDelta
            } else {
                MailboxSyncPlan::CondstoreDelta
            }
        }
    }
}

/// Format a command without the tag or CRLF. Supply a positive 63-bit MODSEQ
/// from a mailbox that supports persistent modification sequences.
pub fn build_condstore_flag_fetch_command(last_modseq: u64) -> String {
    format!("UID FETCH 1:* (FLAGS) (CHANGEDSINCE {last_modseq})")
}

/// Validated builder that returns `None` on `HIGHESTMODSEQ=0` or out-of-range
/// 64-bit MODSEQ so callers fall back to a full sync instead of issuing an
/// invalid CHANGEDSINCE command.
pub fn try_build_condstore_flag_fetch_command(last_modseq: u64) -> Option<String> {
    (1..=MAX_MODSEQ)
        .contains(&last_modseq)
        .then(|| build_condstore_flag_fetch_command(last_modseq))
}

/// Parenthesized SELECT parameters for a session that has enabled QRESYNC.
/// Limit changes to the previously synced range when available. Discover
/// new messages separately using the last UID.
pub fn build_qresync_select_params(cp: &CondstoreCheckpoint) -> Option<String> {
    if !cp.qresync_supported || !cp.is_valid() {
        return None;
    }
    let known = match cp.last_uid {
        0 => String::new(),
        last => format!(" 1:{last}"),
    };
    Some(format!(
        "(QRESYNC ({} {}{known}))",
        cp.uid_validity, cp.highest_modseq
    ))
}

/// Reconcile (UID, MODSEQ, seen, flagged) responses for cached messages.
/// Only explicit expunges remove rows. A partial FETCH says nothing about
/// missing UIDs. On NOMODSEQ the caller must fall back to a full sync.
pub fn reconcile_condstore_delta(
    local_uids: &[u32],
    vanished: &[u32],
    changed_flags: &[(u32, u64, bool, bool)],
    server_uid_validity: u32,
    cp: &CondstoreCheckpoint,
) -> CondstoreDeltaPlan {
    if server_uid_validity != cp.uid_validity || !cp.is_valid() {
        return CondstoreDeltaPlan::FullResync;
    }

    let mut survivors: HashSet<u32> = local_uids.iter().copied().collect();
    survivors.remove(&0);
    let mut vanished_uids = Vec::new();
    for &uid in vanished {
        if survivors.remove(&uid) {
            vanished_uids.push(uid);
        }
    }
    vanished_uids.sort_unstable();

    let mut flag_updates = BTreeMap::new();
    let mut max_observed_modseq = cp.highest_modseq;
    for &(uid, modseq, seen, flagged) in changed_flags {
        if uid == 0 || !(1..=MAX_MODSEQ).contains(&modseq) {
            return CondstoreDeltaPlan::FullResync;
        }
        max_observed_modseq = max_observed_modseq.max(modseq);
        if modseq <= cp.highest_modseq || !survivors.contains(&uid) {
            continue;
        }
        // FETCH responses can arrive out of order. Break ties in wire order.
        let flags = CondstoreFlags {
            modseq,
            seen,
            flagged,
        };
        let current = flag_updates.entry(uid).or_insert(flags);
        if modseq >= current.modseq {
            *current = flags;
        }
    }
    CondstoreDeltaPlan::Apply {
        vanished_uids,
        flag_updates,
        max_observed_modseq,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CP: CondstoreCheckpoint = CondstoreCheckpoint {
        uid_validity: 7,
        highest_modseq: 100,
        last_uid: 42,
        qresync_supported: true,
    };

    #[test]
    fn expands_live_and_earlier_vanished_sets() {
        for line in [
            "* VANISHED 10:15,22,40:42\r\n",
            "* vanished (EaRLiEr) 10:15,22,40:42",
            "VANISHED (EARLIER) 10:15,22,40:42",
            "10:15,22,40:42",
        ] {
            assert_eq!(
                parse_qresync_vanished(line),
                [10, 11, 12, 13, 14, 15, 22, 40, 41, 42]
            );
        }
    }

    #[test]
    fn normalizes_reversed_overlapping_and_singleton_ranges() {
        assert_eq!(
            parse_qresync_vanished("* VANISHED 9:7,2:2,6:8,9,2"),
            [2, 6, 7, 8, 9]
        );
        assert_eq!(
            parse_qresync_vanished("* VANISHED 4294967295:4294967294"),
            [u32::MAX - 1, u32::MAX]
        );
    }

    #[test]
    fn refuses_huge_ranges_without_returning_a_partial_deletion_list() {
        for set in [
            "1:4294967295",
            "4294967295:1",
            "42,1:4294967295",
            "1:32768,1:32768,9",
            "1:65537",
        ] {
            assert!(parse_qresync_vanished(&format!("* VANISHED {set}")).is_empty());
        }
    }

    #[test]
    fn accepts_exact_expansion_budget() {
        let uids = parse_qresync_vanished("* VANISHED (EARLIER) 1:65535,4294967295");
        assert_eq!(uids.len(), MAX_VANISHED_UIDS);
        assert_eq!(uids.last(), Some(&u32::MAX));
    }

    #[test]
    fn malformed_responses_never_yield_deletions() {
        for line in [
            "",
            "* VANISHED",
            "* VANISHED (EARLIER)",
            "* VANISHED (OTHER) 3",
            "* VANISHED 3 4",
            "* VANISHED 3\r\n* VANISHED 4",
            "* 3 EXPUNGE",
            "* 3",
            "* OK VANISHED 3",
            "VANISHEDX 3",
            "3,0",
            "3,01",
            "3,+4",
            "3,-4",
            "3,4:*",
            "3,4:0",
            "3,4:4294967296",
            "3,4:5:6",
            "3,4:",
            "3,:4",
            "3,,4",
            "3,",
        ] {
            assert!(parse_qresync_vanished(line).is_empty(), "{line:?}");
        }
    }

    #[test]
    fn changed_since_preserves_the_full_modseq() {
        assert_eq!(
            build_condstore_flag_fetch_command(100),
            "UID FETCH 1:* (FLAGS) (CHANGEDSINCE 100)"
        );
        assert_eq!(
            build_condstore_flag_fetch_command(MAX_MODSEQ),
            "UID FETCH 1:* (FLAGS) (CHANGEDSINCE 9223372036854775807)"
        );
    }

    #[test]
    fn select_uses_the_known_range_only_when_available() {
        assert_eq!(
            build_qresync_select_params(&CP).as_deref(),
            Some("(QRESYNC (7 100 1:42))")
        );
        let empty = CondstoreCheckpoint { last_uid: 0, ..CP };
        assert_eq!(
            build_qresync_select_params(&empty).as_deref(),
            Some("(QRESYNC (7 100))")
        );
    }

    #[test]
    fn invalid_checkpoints_cannot_start_a_delta_sync() {
        for cp in [
            CondstoreCheckpoint {
                uid_validity: 0,
                ..CP
            },
            CondstoreCheckpoint {
                highest_modseq: 0,
                ..CP
            },
            CondstoreCheckpoint {
                highest_modseq: MAX_MODSEQ + 1,
                ..CP
            },
        ] {
            assert_eq!(build_qresync_select_params(&cp), None);
            assert_eq!(
                reconcile_condstore_delta(&[1], &[1], &[], cp.uid_validity, &cp),
                CondstoreDeltaPlan::FullResync
            );
        }
    }

    #[test]
    fn changed_or_missing_uidvalidity_discards_all_deltas_even_for_reused_uids() {
        for generation in [0, 6, 8] {
            assert_eq!(
                reconcile_condstore_delta(&[1, 2], &[1], &[(2, 101, true, true)], generation, &CP),
                CondstoreDeltaPlan::FullResync
            );
        }
    }

    #[test]
    fn expunges_only_cached_uids_and_never_updates_a_vanished_message() {
        let vanished = parse_qresync_vanished("* VANISHED (EARLIER) 9:11,22");
        let changes = [(10, 120, true, false), (43, 111, false, true)];
        assert_eq!(
            reconcile_condstore_delta(&[22, 10, 10, 42], &vanished, &changes, 7, &CP),
            CondstoreDeltaPlan::Apply {
                vanished_uids: vec![10, 22],
                flag_updates: BTreeMap::new(),
                max_observed_modseq: 120,
            }
        );
    }

    #[test]
    fn condstore_alone_keeps_the_newest_flags_per_uid() {
        let cp = CondstoreCheckpoint {
            qresync_supported: false,
            ..CP
        };
        assert_eq!(build_qresync_select_params(&cp), None);
        let changes = [
            (1, 102, true, false),
            (2, 101, false, false),
            (1, 101, false, true),
            (2, 103, false, true),
            (3, 100, true, true),
            (4, 99, true, true),
        ];
        let CondstoreDeltaPlan::Apply {
            vanished_uids,
            flag_updates,
            max_observed_modseq,
        } = reconcile_condstore_delta(&[1, 2, 3, 4, 5], &[], &changes, 7, &cp)
        else {
            panic!("expected incremental flag updates");
        };
        assert!(vanished_uids.is_empty());
        assert_eq!(max_observed_modseq, 103);
        assert_eq!(flag_updates.len(), 2);
        assert_eq!(
            flag_updates[&1],
            CondstoreFlags {
                modseq: 102,
                seen: true,
                flagged: false,
            }
        );
        assert_eq!(
            flag_updates[&2],
            CondstoreFlags {
                modseq: 103,
                seen: false,
                flagged: true,
            }
        );
    }

    #[test]
    fn replay_cannot_roll_back_modseq_or_repeat_a_deletion() {
        assert_eq!(
            reconcile_condstore_delta(&[1], &[2, 2], &[(1, 99, true, false)], 7, &CP),
            CondstoreDeltaPlan::Apply {
                vanished_uids: vec![],
                flag_updates: BTreeMap::new(),
                max_observed_modseq: CP.highest_modseq,
            }
        );
    }

    #[test]
    fn invalid_fetch_data_rejects_the_whole_batch() {
        for (uid, modseq) in [(0, 101), (1, 0), (1, MAX_MODSEQ + 1)] {
            let changes = [(1, 102, true, false), (uid, modseq, false, true)];
            assert_eq!(
                reconcile_condstore_delta(&[1, 2], &[2], &changes, 7, &CP),
                CondstoreDeltaPlan::FullResync
            );
        }
    }

    #[test]
    fn parse_select_uidvalidity_accepts_valid_and_rejects_zero_or_malformed() {
        assert_eq!(
            parse_select_uidvalidity("* OK [UIDVALIDITY 3857529045] UIDs valid\r\n"),
            Some(3857529045)
        );
        assert_eq!(parse_select_uidvalidity("OK [uidvalidity 42] ok"), Some(42));
        assert_eq!(parse_select_uidvalidity("[UIDVALIDITY 1]"), Some(1));
        for bad in [
            "* OK [UIDVALIDITY 0] zero invalid",
            "* OK [UIDVALIDITY 012] leading zero",
            "* OK [UIDVALIDITY 4294967296] overflow",
            "* OK [UIDVALIDITY -1] negative",
            "* OK [UIDVALIDITY] missing value",
            "* BAD [UIDVALIDITY 42] wrong status",
            "* NO [UIDVALIDITY 42] wrong status",
            "* 1 FETCH (BODY[UIDVALIDITY 42])",
            "* OK [UIDVALIDITY 42]\r\n* OK [UIDVALIDITY 43]",
            "* OK [UIDVALIDITY 42\x00]",
        ] {
            assert_eq!(parse_select_uidvalidity(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn parse_select_modseq_recognizes_nomodseq_and_highestmodseq_zero() {
        for line in [
            "* OK [NOMODSEQ] Sorry, this mailbox doesn't support modsequences\r\n",
            "* ok [nomodseq] fallback",
            "OK [NOMODSEQ]",
            "[NOMODSEQ]",
        ] {
            assert_eq!(
                parse_select_modseq(line),
                Some(ServerModseqState::NoModseq),
                "{line:?}"
            );
        }
        for line in [
            "* OK [HIGHESTMODSEQ 0] Highest\r\n",
            "* ok [highestmodseq 0]",
            "[HIGHESTMODSEQ 0]",
        ] {
            assert_eq!(
                parse_select_modseq(line),
                Some(ServerModseqState::HighestModseqZero),
                "{line:?}"
            );
        }
    }

    #[test]
    fn parse_select_modseq_parses_valid_and_rejects_overflow_or_bad_lines() {
        assert_eq!(
            parse_select_modseq("* OK [HIGHESTMODSEQ 1] Highest"),
            Some(ServerModseqState::HighestModseq(1))
        );
        assert_eq!(
            parse_select_modseq("* OK [HIGHESTMODSEQ 9223372036854775807] Max 63-bit\r\n"),
            Some(ServerModseqState::HighestModseq(MAX_MODSEQ))
        );
        for invalid in [
            "* OK [HIGHESTMODSEQ 9223372036854775808] overflow",
            "* OK [HIGHESTMODSEQ 0123] leading zero",
            "* OK [HIGHESTMODSEQ -5] negative",
            "* OK [HIGHESTMODSEQ abc] non-digit",
            "* OK [HIGHESTMODSEQ] empty",
            "* OK [HIGHESTMODSEQ 1 2] extra token",
        ] {
            assert_eq!(
                parse_select_modseq(invalid),
                Some(ServerModseqState::Invalid),
                "{invalid:?}"
            );
        }
        for unrelated in [
            "* OK [UIDNEXT 4392] Predicted next UID",
            "* NO [HIGHESTMODSEQ 100]",
            "* BAD [NOMODSEQ]",
            "* 1 FETCH (BODY[HIGHESTMODSEQ 100])",
            "* OK [HIGHESTMODSEQ 100]\r\n* OK [NOMODSEQ]",
        ] {
            assert_eq!(parse_select_modseq(unrelated), None, "{unrelated:?}");
        }
    }

    #[test]
    fn evaluate_mailbox_sync_plan_handles_uidvalidity_change_and_missing() {
        assert_eq!(
            evaluate_mailbox_sync_plan(None, ServerModseqState::HighestModseq(100), &CP),
            MailboxSyncPlan::FullResync(FullResyncReason::UidValidityMissing)
        );
        assert_eq!(
            evaluate_mailbox_sync_plan(Some(0), ServerModseqState::HighestModseq(100), &CP),
            MailboxSyncPlan::FullResync(FullResyncReason::UidValidityMissing)
        );
        assert_eq!(
            evaluate_mailbox_sync_plan(Some(8), ServerModseqState::HighestModseq(100), &CP),
            MailboxSyncPlan::FullResync(FullResyncReason::UidValidityChanged)
        );
    }

    #[test]
    fn evaluate_mailbox_sync_plan_falls_back_on_nomodseq_zero_invalid_and_rollback() {
        assert_eq!(
            evaluate_mailbox_sync_plan(Some(7), ServerModseqState::NoModseq, &CP),
            MailboxSyncPlan::FullResync(FullResyncReason::NoModseq)
        );
        assert_eq!(
            evaluate_mailbox_sync_plan(Some(7), ServerModseqState::HighestModseqZero, &CP),
            MailboxSyncPlan::FullResync(FullResyncReason::HighestModseqZero)
        );
        assert_eq!(
            evaluate_mailbox_sync_plan(Some(7), ServerModseqState::Invalid, &CP),
            MailboxSyncPlan::FullResync(FullResyncReason::InvalidServerModseq)
        );
        assert_eq!(
            evaluate_mailbox_sync_plan(Some(7), ServerModseqState::HighestModseq(99), &CP),
            MailboxSyncPlan::FullResync(FullResyncReason::ModseqRollback)
        );
        let bad_cp = CondstoreCheckpoint {
            highest_modseq: 0,
            ..CP
        };
        assert_eq!(
            evaluate_mailbox_sync_plan(Some(7), ServerModseqState::HighestModseq(100), &bad_cp),
            MailboxSyncPlan::FullResync(FullResyncReason::InvalidCheckpoint)
        );
    }

    #[test]
    fn evaluate_mailbox_sync_plan_selects_qresync_or_condstore_delta() {
        assert_eq!(
            evaluate_mailbox_sync_plan(Some(7), ServerModseqState::HighestModseq(100), &CP),
            MailboxSyncPlan::QresyncDelta
        );
        assert_eq!(
            evaluate_mailbox_sync_plan(Some(7), ServerModseqState::HighestModseq(250), &CP),
            MailboxSyncPlan::QresyncDelta
        );
        let condstore_only = CondstoreCheckpoint {
            qresync_supported: false,
            ..CP
        };
        assert_eq!(
            evaluate_mailbox_sync_plan(
                Some(7),
                ServerModseqState::HighestModseq(100),
                &condstore_only
            ),
            MailboxSyncPlan::CondstoreDelta
        );
    }

    #[test]
    fn try_build_condstore_flag_fetch_command_rejects_zero_and_overflow() {
        assert_eq!(try_build_condstore_flag_fetch_command(0), None);
        assert_eq!(try_build_condstore_flag_fetch_command(MAX_MODSEQ + 1), None);
        assert_eq!(try_build_condstore_flag_fetch_command(u64::MAX), None);
        assert_eq!(
            try_build_condstore_flag_fetch_command(1).as_deref(),
            Some("UID FETCH 1:* (FLAGS) (CHANGEDSINCE 1)")
        );
        assert_eq!(
            try_build_condstore_flag_fetch_command(MAX_MODSEQ).as_deref(),
            Some("UID FETCH 1:* (FLAGS) (CHANGEDSINCE 9223372036854775807)")
        );
    }

    #[test]
    fn try_parse_qresync_vanished_distinguishes_malformed_from_budget_exceeded() {
        assert_eq!(
            try_parse_qresync_vanished("* VANISHED 1:65537"),
            Err(VanishedParseError::BudgetExceeded)
        );
        assert_eq!(
            try_parse_qresync_vanished("* VANISHED 1:40000,1:40000"),
            Err(VanishedParseError::BudgetExceeded)
        );
        assert_eq!(
            try_parse_qresync_vanished("* VANISHED 1:*"),
            Err(VanishedParseError::Malformed)
        );
        assert_eq!(
            try_parse_qresync_vanished("* VANISHED 5:3,1"),
            Ok(vec![1, 3, 4, 5])
        );
    }

    #[test]
    fn vanished_parser_rejects_tabs_nul_bare_cr_and_control_bytes() {
        for bad in [
            "* VANISHED\t1:3",
            "* VANISHED (EARLIER)\t1:3",
            "* VANISHED 1:3\r",
            "* VANISHED 1:3\x00",
            "* VANISHED 1:3\x0b",
            "* VANISHED 1:3\x0c",
            "* VANISHED 1:3\x7f",
            "\r\n* VANISHED 1:3",
        ] {
            assert_eq!(
                try_parse_qresync_vanished(bad),
                Err(VanishedParseError::Malformed),
                "{bad:?}"
            );
            assert!(parse_qresync_vanished(bad).is_empty(), "{bad:?}");
        }
    }

    #[test]
    fn vanished_parser_handles_complex_descending_and_overlapping_ranges() {
        assert_eq!(
            parse_qresync_vanished("* VANISHED (EARLIER) 100:95,97:92,95:95,3:1,1:2"),
            vec![1, 2, 3, 92, 93, 94, 95, 96, 97, 98, 99, 100]
        );
    }

    #[test]
    fn vanished_parser_handles_single_uid_boundaries_and_whitespace_padding() {
        assert_eq!(
            parse_qresync_vanished("  *  VaNiShEd  (eArLiEr)  1  \n"),
            vec![1]
        );
        assert_eq!(
            parse_qresync_vanished("* VANISHED 4294967295\r\n"),
            vec![u32::MAX]
        );
        assert_eq!(
            parse_qresync_vanished("4294967295:4294967295"),
            vec![u32::MAX]
        );
    }

    #[test]
    fn reconcile_handles_same_modseq_wire_order_tie_breaking() {
        let changes = [
            (5, 110, false, true),
            (5, 110, true, false),
            (5, 109, false, false),
        ];
        let CondstoreDeltaPlan::Apply {
            flag_updates,
            max_observed_modseq,
            ..
        } = reconcile_condstore_delta(&[5], &[], &changes, 7, &CP)
        else {
            panic!("expected apply");
        };
        assert_eq!(max_observed_modseq, 110);
        assert_eq!(
            flag_updates[&5],
            CondstoreFlags {
                modseq: 110,
                seen: true,
                flagged: false,
            }
        );
    }

    #[test]
    fn reconcile_ignores_zero_in_local_and_vanished_uids_and_keeps_empty_mailbox_valid() {
        let empty_cp = CondstoreCheckpoint { last_uid: 0, ..CP };
        assert!(empty_cp.is_valid());
        assert_eq!(
            reconcile_condstore_delta(&[0, 5], &[0, 5, 5], &[], 7, &empty_cp),
            CondstoreDeltaPlan::Apply {
                vanished_uids: vec![5],
                flag_updates: BTreeMap::new(),
                max_observed_modseq: 100,
            }
        );
    }
}
