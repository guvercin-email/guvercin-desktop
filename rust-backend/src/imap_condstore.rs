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
    fn is_valid(&self) -> bool {
        self.uid_validity != 0 && (1..=MAX_MODSEQ).contains(&self.highest_modseq)
    }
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
    parse_vanished(line).unwrap_or_default()
}

fn parse_vanished(line: &str) -> Option<Vec<u32>> {
    let line = line.trim_ascii();
    if line.contains(['\r', '\n']) {
        return None;
    }
    let mut fields = line.split_ascii_whitespace();
    let first = fields.next()?;
    let name = if first == "*" { fields.next()? } else { first };
    let set = if name.eq_ignore_ascii_case("VANISHED") {
        let next = fields.next()?;
        if next.eq_ignore_ascii_case("(EARLIER)") {
            fields.next()?
        } else {
            next
        }
    } else if first != "*" {
        first
    } else {
        return None;
    };
    if fields.next().is_some() {
        return None;
    }

    let mut uids = Vec::new();
    for item in set.split(',') {
        let (start, end) = match item.split_once(':') {
            Some((a, b)) => (parse_uid(a)?, parse_uid(b)?),
            None => {
                let uid = parse_uid(item)?;
                (uid, uid)
            }
        };
        // Check the inclusive width before extend can reserve any memory.
        let width = u64::from(start.abs_diff(end)) + 1;
        if width > (MAX_VANISHED_UIDS - uids.len()) as u64 {
            return None;
        }
        uids.extend(start.min(end)..=start.max(end));
    }
    uids.sort_unstable();
    uids.dedup();
    Some(uids)
}

fn parse_uid(token: &str) -> Option<u32> {
    // IMAP nz-number excludes zero, leading zeros, and an explicit plus sign.
    if token.len() > 10 || token.starts_with('0') || !token.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    token.parse().ok()
}

/// Format a command without the tag or CRLF. Supply a positive 63-bit MODSEQ
/// from a mailbox that supports persistent modification sequences.
pub fn build_condstore_flag_fetch_command(last_modseq: u64) -> String {
    format!("UID FETCH 1:* (FLAGS) (CHANGEDSINCE {last_modseq})")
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
}
