//! Versioned, per-account JSON inside an authenticated guvercin backup.
//!
//! The caller must match the account and provider even for lightweight restores.
//! Links, meeting notes and radar decisions belong to full backups only. Resolve
//! their locators against the restored cache before activating them. A missing,
//! ambiguous or different mailbox generation must leave a link unresolved.
//! Device-local private notes and Cold Vault data have no representation here.

use std::{
    collections::{hash_map::Entry, HashMap, HashSet},
    hash::Hash,
    io::{self, Write},
    num::NonZeroU32,
};

use serde::{Deserialize, Serialize};

const SCHEMA_VERSION: u32 = 1;
const MAX_EXTRAS_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, thiserror::Error)]
pub(crate) enum BackupExtrasError {
    #[error("Backup extras exceed 8 MiB.")]
    TooLarge,
    #[error("Unsupported backup extras schema version.")]
    Version,
    #[error("Invalid backup extras.")]
    Invalid,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct BackupExtrasV1 {
    pub schema_version: u32,
    #[serde(default)]
    pub smart_views: Vec<SmartView>,
    #[serde(default)]
    pub favorite_folders: Vec<FavoriteFolder>,
    #[serde(default)]
    pub workspace_links: Vec<WorkspaceLink>,
    #[serde(default)]
    pub meeting_notes: Vec<MeetingNote>,
    #[serde(default)]
    pub radar_items: Vec<RadarItem>,
}

impl Default for BackupExtrasV1 {
    fn default() -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            smart_views: Vec::new(),
            favorite_folders: Vec::new(),
            workspace_links: Vec::new(),
            meeting_notes: Vec::new(),
            radar_items: Vec::new(),
        }
    }
}

/// The query itself travels in the account's saved searches. Match both name
/// and query hash before applying options to a destination search.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SmartView {
    pub name: String,
    pub query_hash: String,
    pub pinned: bool,
    pub position: u32,
    pub show_unread: bool,
    pub syntax: u8,
    pub revision: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct FavoriteFolder {
    pub path: String,
    pub position: u32,
    pub revision: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct MailRef {
    pub folder: String,
    pub uid: NonZeroU32,
    pub uid_validity: NonZeroU32,
    pub message_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct EventRef {
    pub calendar_id: i64,
    pub uid: String,
    pub occurrence_start_ms: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct TaskRef {
    pub list_id: i64,
    pub uid: String,
}

/// Calendar and list IDs must be remapped to the destination account before
/// comparing references. Mail and task row IDs are absent from the cache export.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum RecordRef {
    Mail(MailRef),
    Event(EventRef),
    Task(TaskRef),
    Contact {
        address_book: Option<String>,
        uid: String,
    },
    MeetingNote(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Relation {
    Related,
    Source,
    Attendee,
    Action,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WorkspaceLink {
    pub left: RecordRef,
    pub right: RecordRef,
    pub relation: Relation,
    pub revision: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct MeetingNote {
    pub note_uuid: String,
    pub event: EventRef,
    pub agenda: String,
    pub decisions: String,
    pub lines: Vec<NoteLine>,
    pub revision: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct NoteLine {
    pub id: String,
    pub text: String,
    pub done: bool,
    pub task: Option<TaskRef>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RadarKind {
    Receipt,
    Renewal,
    Trial,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RadarStatus {
    Confirmed,
    Dismissed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct RadarItem {
    pub mail: MailRef,
    pub kind: RadarKind,
    pub item_key: String,
    pub status: RadarStatus,
    pub amount_minor: Option<i64>,
    pub currency: Option<String>,
    pub due_day: Option<String>,
    pub task: Option<TaskRef>,
    pub revision: u64,
}

impl RecordRef {
    fn valid(&self) -> bool {
        match self {
            Self::Mail(mail) => !mail.folder.is_empty(),
            Self::Event(event) => !event.uid.is_empty(),
            Self::Task(task) => !task.uid.is_empty(),
            Self::Contact { uid, .. } | Self::MeetingNote(uid) => !uid.is_empty(),
        }
    }
}

impl MeetingNote {
    fn valid(&self) -> bool {
        // Task mappings belong to a specific line within this revision.
        let mut ids = HashSet::new();
        !self.note_uuid.is_empty()
            && !self.event.uid.is_empty()
            && self.lines.iter().all(|line| {
                !line.id.is_empty()
                    && ids.insert(&line.id)
                    && line.task.as_ref().is_none_or(|task| !task.uid.is_empty())
            })
    }
}

impl RadarItem {
    fn valid(&self) -> bool {
        !self.mail.folder.is_empty()
            && !self.item_key.is_empty()
            && self.amount_minor.is_some() == self.currency.is_some()
            && self.task.as_ref().is_none_or(|task| !task.uid.is_empty())
    }
}

impl BackupExtrasV1 {
    fn validate(&self) -> Result<(), BackupExtrasError> {
        if self.schema_version != SCHEMA_VERSION {
            return Err(BackupExtrasError::Version);
        }
        if self.smart_views.iter().any(|view| {
            view.name.is_empty() || view.query_hash.is_empty() || !matches!(view.syntax, 1 | 2)
        }) || self
            .favorite_folders
            .iter()
            .any(|folder| folder.path.is_empty())
            || self
                .workspace_links
                .iter()
                .any(|link| link.left == link.right || !link.left.valid() || !link.right.valid())
            || !self.meeting_notes.iter().all(MeetingNote::valid)
            || !self.radar_items.iter().all(RadarItem::valid)
        {
            return Err(BackupExtrasError::Invalid);
        }
        Ok(())
    }
}

/// Stop at the first over-budget write, including expansion from JSON escaping.
struct LimitedBuffer(Vec<u8>);

impl Write for LimitedBuffer {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > MAX_EXTRAS_BYTES - self.0.len() {
            return Err(io::ErrorKind::FileTooLarge.into());
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub(crate) fn encode_backup_extras(extras: &BackupExtrasV1) -> Result<Vec<u8>, BackupExtrasError> {
    extras.validate()?;
    let mut output = LimitedBuffer(Vec::new());
    serde_json::to_writer(&mut output, extras).map_err(|error| {
        if error.is_io() {
            BackupExtrasError::TooLarge
        } else {
            BackupExtrasError::Invalid
        }
    })?;
    Ok(output.0)
}

pub(crate) fn decode_backup_extras(bytes: &[u8]) -> Result<BackupExtrasV1, BackupExtrasError> {
    if bytes.len() > MAX_EXTRAS_BYTES {
        return Err(BackupExtrasError::TooLarge);
    }
    // Serde also accepts structs as positional sequences. Require a named
    // schema_version in a JSON object, even for an otherwise empty snapshot.
    if !bytes.trim_ascii_start().starts_with(b"{") {
        return Err(BackupExtrasError::Invalid);
    }
    let extras: BackupExtrasV1 =
        serde_json::from_slice(bytes).map_err(|_| BackupExtrasError::Invalid)?;
    extras.validate()?;
    Ok(extras)
}

/// Keep the first position of each key and clone only the winning record.
/// Visiting local rows first makes equal revisions local wins, even when one
/// input contains repeated keys in an arbitrary revision order.
fn merge_records<'a, T: Clone, K: Eq + Hash>(
    existing: &'a [T],
    incoming: &'a [T],
    identify: impl Fn(&'a T) -> (K, u64),
) -> Vec<T> {
    let mut positions = HashMap::new();
    let mut winners: Vec<(u64, &T)> = Vec::new();
    for record in existing.iter().chain(incoming) {
        let (key, revision) = identify(record);
        match positions.entry(key) {
            Entry::Vacant(entry) => {
                entry.insert(winners.len());
                winners.push((revision, record));
            }
            Entry::Occupied(entry) => {
                let winner = &mut winners[*entry.get()];
                if revision > winner.0 {
                    *winner = (revision, record);
                }
            }
        }
    }
    winners
        .into_iter()
        .map(|(_, record)| record.clone())
        .collect()
}

/// Merge two snapshots for the same account, with locators in the same namespace.
/// Missing rows never delete local state. A revision replaces the entire record,
/// including a meeting note's action mappings.
pub(crate) fn merge_restored_extras(
    existing: &BackupExtrasV1,
    incoming: &BackupExtrasV1,
) -> Result<BackupExtrasV1, BackupExtrasError> {
    existing.validate()?;
    incoming.validate()?;
    Ok(BackupExtrasV1 {
        schema_version: SCHEMA_VERSION,
        smart_views: merge_records(&existing.smart_views, &incoming.smart_views, |view| {
            ((&view.name, &view.query_hash), view.revision)
        }),
        favorite_folders: merge_records(
            &existing.favorite_folders,
            &incoming.favorite_folders,
            |folder| (&folder.path, folder.revision),
        ),
        workspace_links: merge_records(
            &existing.workspace_links,
            &incoming.workspace_links,
            |link| {
                let (a, b) = if link.left < link.right {
                    (&link.left, &link.right)
                } else {
                    (&link.right, &link.left)
                };
                ((a, b, link.relation), link.revision)
            },
        ),
        meeting_notes: merge_records(&existing.meeting_notes, &incoming.meeting_notes, |note| {
            (&note.note_uuid, note.revision)
        }),
        radar_items: merge_records(&existing.radar_items, &incoming.radar_items, |item| {
            ((&item.mail, item.kind, &item.item_key), item.revision)
        }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample() -> BackupExtrasV1 {
        let mail = MailRef {
            folder: "INBOX".into(),
            uid: NonZeroU32::new(42).unwrap(),
            uid_validity: NonZeroU32::new(7).unwrap(),
            message_id: Some("<renewal@example.test>".into()),
        };
        let event = EventRef {
            calendar_id: 3,
            uid: "weekly".into(),
            occurrence_start_ms: Some(1_800_000_000_000),
        };
        BackupExtrasV1 {
            smart_views: vec![SmartView {
                name: "Unread".into(),
                query_hash: "a".repeat(64),
                pinned: true,
                position: 0,
                show_unread: true,
                syntax: 2,
                revision: 2,
            }],
            favorite_folders: vec![FavoriteFolder {
                path: "Work/Receipts".into(),
                position: 1,
                revision: 2,
            }],
            workspace_links: vec![WorkspaceLink {
                left: RecordRef::Mail(mail.clone()),
                right: RecordRef::Event(event.clone()),
                relation: Relation::Source,
                revision: 2,
            }],
            meeting_notes: vec![MeetingNote {
                note_uuid: "062a8b79-4439-4a92-8e86-39efa3c46a76".into(),
                event,
                agenda: "Yenileme\nGörüşme".into(),
                decisions: "Renew".into(),
                lines: vec![NoteLine {
                    id: "line-1".into(),
                    text: "Check terms".into(),
                    done: false,
                    task: Some(TaskRef {
                        list_id: 5,
                        uid: "review".into(),
                    }),
                }],
                revision: 2,
            }],
            radar_items: vec![RadarItem {
                mail,
                kind: RadarKind::Renewal,
                item_key: "invoice-1".into(),
                status: RadarStatus::Confirmed,
                amount_minor: Some(1250),
                currency: Some("TRY".into()),
                due_day: Some("2027-01-15".into()),
                task: None,
                revision: 2,
            }],
            ..BackupExtrasV1::default()
        }
    }

    #[test]
    fn round_trip_all_collections_and_default_missing_ones() {
        let extras = sample();
        let encoded = encode_backup_extras(&extras).unwrap();
        assert_eq!(decode_backup_extras(&encoded).unwrap(), extras);
        let wire: serde_json::Value = serde_json::from_slice(&encoded).unwrap();
        assert_eq!(wire["schema_version"], 1);
        assert_eq!(wire.as_object().unwrap().len(), 6);
        assert_eq!(
            decode_backup_extras(br#"{"schema_version":1}"#).unwrap(),
            BackupExtrasV1::default()
        );
    }

    #[test]
    fn restoring_twice_preserves_every_collection_and_local_only_rows() {
        let mut local = BackupExtrasV1::default();
        local.favorite_folders.push(FavoriteFolder {
            path: "Personal/Receipts".into(),
            position: 0,
            revision: 9,
        });
        let incoming = sample();
        let once = merge_restored_extras(&local, &incoming).unwrap();
        let mut expected = incoming.clone();
        expected
            .favorite_folders
            .insert(0, local.favorite_folders[0].clone());
        assert_eq!(once, expected);
        let twice = merge_restored_extras(&once, &incoming).unwrap();
        assert_eq!(twice, once);
        assert_eq!(
            encode_backup_extras(&twice).unwrap(),
            encode_backup_extras(&once).unwrap()
        );
    }

    #[test]
    fn only_strictly_newer_revisions_replace_local_records() {
        let local = sample();
        let mut incoming = sample();
        incoming.smart_views[0].pinned = false;
        incoming.smart_views[0].revision = 1;
        incoming.favorite_folders[0].position = 8;
        incoming.favorite_folders[0].revision = 3;
        incoming.workspace_links[0].revision = 1;
        incoming.meeting_notes[0].decisions = "Cancel".into();
        incoming.meeting_notes[0].lines.clear();
        incoming.radar_items[0].status = RadarStatus::Dismissed;
        incoming.radar_items[0].revision = 4;

        let merged = merge_restored_extras(&local, &incoming).unwrap();
        assert_eq!(merged.smart_views, local.smart_views);
        assert_eq!(merged.favorite_folders, incoming.favorite_folders);
        assert_eq!(merged.workspace_links, local.workspace_links);
        assert_eq!(merged.meeting_notes, local.meeting_notes);
        assert_eq!(merged.radar_items, incoming.radar_items);

        incoming.meeting_notes[0].revision = 3;
        let newer = merge_restored_extras(&merged, &incoming).unwrap();
        assert_eq!(newer.meeting_notes, incoming.meeting_notes);
        assert_eq!(merge_restored_extras(&newer, &local).unwrap(), newer);
    }

    #[test]
    fn duplicate_keys_on_both_sides_select_the_highest_revision_once() {
        let mut local = sample();
        let mut incoming = sample();
        let mut newest = local.meeting_notes[0].clone();
        newest.revision = 8;
        newest.agenda = "Latest".into();
        local.meeting_notes.push(newest.clone());
        incoming.meeting_notes[0].revision = 7;
        incoming.meeting_notes.push(local.meeting_notes[0].clone());
        let link = &mut incoming.workspace_links[0];
        std::mem::swap(&mut link.left, &mut link.right);
        let merged = merge_restored_extras(&local, &incoming).unwrap();
        assert_eq!(merged.meeting_notes, vec![newest]);
        assert_eq!(merged.workspace_links, local.workspace_links);
        assert_eq!(merge_restored_extras(&merged, &incoming).unwrap(), merged);
    }

    #[test]
    fn reused_uids_and_same_name_different_queries_remain_distinct() {
        let local = sample();
        let mut incoming = sample();
        let mail = &mut incoming.radar_items[0].mail;
        mail.uid_validity = NonZeroU32::new(8).unwrap();
        incoming.workspace_links[0].left = RecordRef::Mail(mail.clone());
        incoming.smart_views[0].query_hash = "b".repeat(64);
        let merged = merge_restored_extras(&local, &incoming).unwrap();
        assert_eq!(merged.workspace_links.len(), 2);
        assert_eq!(merged.radar_items.len(), 2);
        assert_eq!(merged.smart_views.len(), 2);
        assert_eq!(merge_restored_extras(&merged, &incoming).unwrap(), merged);
    }

    #[test]
    fn exact_byte_limit_is_inclusive_and_one_byte_more_fails_both_ways() {
        let mut extras = sample();
        let padding = MAX_EXTRAS_BYTES - encode_backup_extras(&extras).unwrap().len();
        extras.meeting_notes[0]
            .agenda
            .extend(std::iter::repeat_n('x', padding));
        let mut bytes = encode_backup_extras(&extras).unwrap();
        assert_eq!(bytes.len(), 8 * 1024 * 1024);
        assert_eq!(decode_backup_extras(&bytes).unwrap(), extras);
        bytes.push(b' ');
        assert!(matches!(
            decode_backup_extras(&bytes),
            Err(BackupExtrasError::TooLarge)
        ));
        extras.meeting_notes[0].agenda.push('x');
        assert!(matches!(
            encode_backup_extras(&extras),
            Err(BackupExtrasError::TooLarge)
        ));
    }

    #[test]
    fn unknown_versions_cannot_be_read_written_or_merged() {
        let current = sample();
        let future = BackupExtrasV1 {
            schema_version: 2,
            ..BackupExtrasV1::default()
        };
        assert!(matches!(
            decode_backup_extras(br#"{"schema_version":2}"#),
            Err(BackupExtrasError::Version)
        ));
        assert!(matches!(
            encode_backup_extras(&future),
            Err(BackupExtrasError::Version)
        ));
        assert!(matches!(
            merge_restored_extras(&current, &future),
            Err(BackupExtrasError::Version)
        ));
        assert!(matches!(
            merge_restored_extras(&future, &current),
            Err(BackupExtrasError::Version)
        ));
    }

    #[test]
    fn rejects_private_notes_and_vault_fields_even_inside_allowed_records() {
        for field in ["private_notes", "cold_vault_blobs"] {
            let mut wire = serde_json::to_value(sample()).unwrap();
            wire[field] = json!(["device-only"]);
            assert!(decode_backup_extras(&serde_json::to_vec(&wire).unwrap()).is_err());
            let mut wire = serde_json::to_value(sample()).unwrap();
            wire["meeting_notes"][0]["lines"][0][field] = json!("device-only");
            assert!(decode_backup_extras(&serde_json::to_vec(&wire).unwrap()).is_err());
        }
    }

    #[test]
    fn rejects_ambiguous_note_action_mappings() {
        let mut extras = sample();
        let lines = &mut extras.meeting_notes[0].lines;
        let mut duplicate = lines[0].clone();
        duplicate.task = None;
        lines.push(duplicate);
        assert!(matches!(
            encode_backup_extras(&extras),
            Err(BackupExtrasError::Invalid)
        ));
        let bytes = serde_json::to_vec(&extras).unwrap();
        assert!(matches!(
            decode_backup_extras(&bytes),
            Err(BackupExtrasError::Invalid)
        ));
    }

    #[test]
    fn rejects_malformed_envelopes_and_unusable_identities() {
        for bytes in [
            "{}",
            "[1,[],[],[],[],[]]",
            r#"{"schema_version":1,"schema_version":1}"#,
            r#"{"schema_version":1}{}"#,
            r#"{"schema_version":1,"favorite_folders":[{"path":"","position":1,"revision":2}]}"#,
        ] {
            assert!(matches!(
                decode_backup_extras(bytes.as_bytes()),
                Err(BackupExtrasError::Invalid)
            ));
        }
        let mut wire = serde_json::to_value(sample()).unwrap();
        wire["radar_items"][0]["mail"]["uid_validity"] = json!(0);
        assert!(decode_backup_extras(&serde_json::to_vec(&wire).unwrap()).is_err());
    }
}
