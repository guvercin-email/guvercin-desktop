//! One page per dispatch. The caller owns account/folder isolation and must
//! commit the ordered changes and checkpoint together before requesting more.
//! IMAP sessions own capability negotiation, tagged success and UID discovery.
//! JMAP starts from an Email/get state, never an Email/query queryState.

use crate::{
    imap_condstore::{self as imap, CondstoreCheckpoint, CondstoreDeltaPlan, CondstoreFlags},
    jmap_client::{
        validate_email_change_ids, JmapClient, JmapEmailChanges, JmapError, JmapPaginationGuard,
    },
    ms_graph_client::{
        deduplicate_message_changes, GraphChange, GraphClient, GraphCursor, GraphDeltaPage,
        GraphError, GraphMessageSummary, GraphPaginationGuard,
    },
};
use anyhow::{bail, ensure, Result};
use reqwest::StatusCode;
use std::{collections::BTreeMap, num::NonZeroU32, time::Duration};

pub const DEFAULT_MAX_SYNC_PAGES: usize = 100;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MailProtocolKind {
    Imap,
    Jmap,
    MicrosoftGraph,
}

/// Unified sync error classification across IMAP, JMAP, and Microsoft Graph.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SyncErrorClass {
    /// Transient transport, throttling (429/503), or 5xx error; retry with backoff.
    Retryable { retry_after: Option<Duration> },
    /// Credentials/token invalid, expired, or lacking scopes; re-auth required.
    AuthExpired,
    /// Sync cursor/history invalidated (JMAP `cannotCalculateChanges`, Graph HTTP 410 Gone).
    FullResyncRequired,
    /// Non-retryable protocol violation, unsafe URL, malformed payload, or caller misuse.
    Permanent,
}

pub fn classify_jmap_error(err: &JmapError) -> SyncErrorClass {
    if err.requires_full_resync() {
        SyncErrorClass::FullResyncRequired
    } else if err.is_auth_expired() {
        SyncErrorClass::AuthExpired
    } else if err.is_retryable() {
        SyncErrorClass::Retryable { retry_after: None }
    } else {
        SyncErrorClass::Permanent
    }
}

pub fn classify_graph_error(err: &GraphError) -> SyncErrorClass {
    if err.requires_full_resync() {
        SyncErrorClass::FullResyncRequired
    } else if err.is_auth_expired() {
        SyncErrorClass::AuthExpired
    } else if err.is_retryable() {
        SyncErrorClass::Retryable {
            retry_after: err.retry_after(),
        }
    } else {
        SyncErrorClass::Permanent
    }
}

/// Classify an `anyhow::Error` returned by `ProtocolSyncPlan::dispatch` or
/// `ProtocolSyncSession` into actionable sync recovery semantics.
pub fn classify_sync_error(err: &anyhow::Error) -> SyncErrorClass {
    if let Some(jmap_err) = err.downcast_ref::<JmapError>() {
        return classify_jmap_error(jmap_err);
    }
    if let Some(graph_err) = err.downcast_ref::<GraphError>() {
        return classify_graph_error(graph_err);
    }
    SyncErrorClass::Permanent
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SyncCheckpoint {
    Imap(CondstoreCheckpoint),
    Jmap {
        account_id: String,
        state: String,
    },
    MicrosoftGraph {
        folder_id: String,
        cursor: Option<GraphCursor>,
    },
}

impl SyncCheckpoint {
    pub fn kind(&self) -> MailProtocolKind {
        match self {
            Self::Imap(_) => MailProtocolKind::Imap,
            Self::Jmap { .. } => MailProtocolKind::Jmap,
            Self::MicrosoftGraph { .. } => MailProtocolKind::MicrosoftGraph,
        }
    }
}

pub struct ProtocolSyncPlan {
    checkpoint: SyncCheckpoint,
    max_changes: Option<NonZeroU32>,
}

pub struct ImapCommands {
    pub select_params: Option<String>,
    pub fetch_flags: String,
    pub last_uid: u32,
}

/// Supply only completed IMAP rounds. Include new UIDs after fetching their
/// messages, and explicit HIGHESTMODSEQ if returned by the server.
pub struct ImapRound<'a> {
    pub uid_validity: u32,
    pub local_uids: &'a [u32],
    pub vanished: &'a [u32],
    pub flags: &'a [(u32, u64, bool, bool)],
    pub new_uids: &'a [u32],
    pub highest_modseq: Option<u64>,
}

pub enum SyncSource<'a> {
    Imap(ImapRound<'a>),
    Jmap(&'a JmapClient),
    MicrosoftGraph(&'a GraphClient),
}

pub enum DeltaPage<'a> {
    Imap(ImapRound<'a>),
    Jmap(JmapEmailChanges),
    MicrosoftGraph(GraphDeltaPage<GraphMessageSummary>),
}

pub enum MailChanges {
    Imap {
        removed: Vec<u32>,
        flags: BTreeMap<u32, CondstoreFlags>,
        added: Vec<u32>,
    },
    Jmap {
        created: Vec<String>,
        updated: Vec<String>,
        destroyed: Vec<String>,
    },
    // A partial upsert and a removal for the same ID may occur in one page.
    MicrosoftGraph(Vec<GraphChange<GraphMessageSummary>>),
}

#[allow(clippy::large_enum_variant)]
pub enum DeltaSyncResult {
    FullResync,
    Apply {
        changes: MailChanges,
        checkpoint: SyncCheckpoint,
        has_more: bool,
    },
}

impl ProtocolSyncPlan {
    pub fn new(checkpoint: SyncCheckpoint) -> Result<Self> {
        match &checkpoint {
            SyncCheckpoint::Imap(cp) => {
                ensure!(cp.is_valid(), "Invalid CONDSTORE checkpoint")
            }
            SyncCheckpoint::Jmap { account_id, state } => ensure!(
                !account_id.trim().is_empty()
                    && !account_id.chars().any(char::is_control)
                    && !state.trim().is_empty()
                    && !state.chars().any(char::is_control),
                "Missing JMAP account or state"
            ),
            SyncCheckpoint::MicrosoftGraph { folder_id, .. } => ensure!(
                !folder_id.trim().is_empty()
                    && !matches!(folder_id.as_str(), "." | "..")
                    && !folder_id.chars().any(char::is_control),
                "Missing Graph folder"
            ),
        }
        Ok(Self {
            checkpoint,
            max_changes: None,
        })
    }

    pub fn with_jmap_limit(mut self, limit: NonZeroU32) -> Self {
        self.max_changes = Some(limit);
        self
    }

    pub fn kind(&self) -> MailProtocolKind {
        self.checkpoint.kind()
    }

    pub fn checkpoint(&self) -> &SyncCheckpoint {
        &self.checkpoint
    }

    pub fn imap_commands(&self) -> Option<ImapCommands> {
        let SyncCheckpoint::Imap(cp) = &self.checkpoint else {
            return None;
        };
        Some(ImapCommands {
            select_params: imap::build_qresync_select_params(cp),
            fetch_flags: imap::build_condstore_flag_fetch_command(cp.highest_modseq),
            last_uid: cp.last_uid,
        })
    }

    pub async fn dispatch(&self, source: SyncSource<'_>) -> Result<DeltaSyncResult> {
        match (&self.checkpoint, source) {
            (SyncCheckpoint::Imap(_), SyncSource::Imap(round)) => {
                self.apply(DeltaPage::Imap(round))
            }
            (SyncCheckpoint::Jmap { account_id, state }, SyncSource::Jmap(client)) => {
                ensure!(
                    client.session().primary_mail_account()? == account_id.as_str(),
                    "JMAP account mismatch"
                );
                self.apply_jmap_result(client.email_changes(state, self.max_changes).await)
            }
            (
                SyncCheckpoint::MicrosoftGraph { folder_id, cursor },
                SyncSource::MicrosoftGraph(client),
            ) => {
                let result = match cursor {
                    None => client.message_delta(folder_id).await,
                    Some(GraphCursor::Next(link) | GraphCursor::Delta(link)) => {
                        client.resume_message_delta(link).await
                    }
                };
                self.apply_graph_result(result)
            }
            _ => bail!("Protocol and client mismatch"),
        }
    }

    /// Reconcile a JMAP `Email/changes` result, transitioning `cannotCalculateChanges`
    /// cleanly into `DeltaSyncResult::FullResync`.
    pub fn apply_jmap_result(
        &self,
        result: std::result::Result<JmapEmailChanges, JmapError>,
    ) -> Result<DeltaSyncResult> {
        ensure!(
            matches!(self.checkpoint, SyncCheckpoint::Jmap { .. }),
            "Protocol and JMAP result mismatch"
        );
        match result {
            Ok(page) => self.apply(DeltaPage::Jmap(page)),
            Err(JmapError::CannotCalculateChanges) => Ok(DeltaSyncResult::FullResync),
            Err(err) => Err(err.into()),
        }
    }

    /// Reconcile a Microsoft Graph delta result, transitioning HTTP 410 Gone
    /// cursor expiry cleanly into `DeltaSyncResult::FullResync`.
    pub fn apply_graph_result(
        &self,
        result: std::result::Result<GraphDeltaPage<GraphMessageSummary>, GraphError>,
    ) -> Result<DeltaSyncResult> {
        ensure!(
            matches!(self.checkpoint, SyncCheckpoint::MicrosoftGraph { .. }),
            "Protocol and Graph result mismatch"
        );
        match result {
            Ok(page) => self.apply(DeltaPage::MicrosoftGraph(page)),
            Err(GraphError::Http(StatusCode::GONE)) => Ok(DeltaSyncResult::FullResync),
            Err(err) => Err(err.into()),
        }
    }

    /// Pure reconciliation for live clients and replay of parsed pages.
    pub fn apply(&self, page: DeltaPage<'_>) -> Result<DeltaSyncResult> {
        let (changes, checkpoint, has_more) = match (&self.checkpoint, page) {
            (SyncCheckpoint::Imap(cp), DeltaPage::Imap(round)) => {
                let CondstoreDeltaPlan::Apply {
                    vanished_uids,
                    flag_updates,
                    max_observed_modseq,
                } = imap::reconcile_condstore_delta(
                    round.local_uids,
                    round.vanished,
                    round.flags,
                    round.uid_validity,
                    cp,
                )
                else {
                    return Ok(DeltaSyncResult::FullResync);
                };
                let highest_modseq = round.highest_modseq.unwrap_or(max_observed_modseq);
                if !(1..=i64::MAX as u64).contains(&highest_modseq) {
                    return Ok(DeltaSyncResult::FullResync);
                }
                ensure!(
                    highest_modseq >= cp.highest_modseq,
                    "IMAP HIGHESTMODSEQ rolled back"
                );
                let mut added = round.new_uids.to_vec();
                added.sort_unstable();
                added.dedup();
                ensure!(added.iter().all(|uid| *uid > cp.last_uid), "Stale new UID");
                let last_uid = added.last().copied().unwrap_or(cp.last_uid);
                // If a newly arrived UID was also expunged within the same round,
                // advance last_uid monotonically without inserting a ghost message.
                added.retain(|uid| !round.vanished.contains(uid));
                (
                    MailChanges::Imap {
                        removed: vanished_uids,
                        flags: flag_updates,
                        added,
                    },
                    SyncCheckpoint::Imap(CondstoreCheckpoint {
                        last_uid,
                        highest_modseq,
                        ..*cp
                    }),
                    false,
                )
            }
            (SyncCheckpoint::Jmap { account_id, state }, DeltaPage::Jmap(page)) => {
                ensure!(
                    page.account_id == *account_id
                        && page.old_state == *state
                        && !page.new_state.trim().is_empty()
                        && !page.new_state.chars().any(char::is_control),
                    "JMAP checkpoint mismatch"
                );
                ensure!(
                    page.new_state != *state
                        || (!page.has_more_changes
                            && page.created.is_empty()
                            && page.updated.is_empty()
                            && page.destroyed.is_empty()),
                    "Stalled JMAP state"
                );
                validate_email_change_ids(&page)?;
                (
                    MailChanges::Jmap {
                        created: page.created,
                        updated: page.updated,
                        destroyed: page.destroyed,
                    },
                    SyncCheckpoint::Jmap {
                        account_id: page.account_id,
                        state: page.new_state,
                    },
                    page.has_more_changes,
                )
            }
            (
                SyncCheckpoint::MicrosoftGraph { folder_id, cursor },
                DeltaPage::MicrosoftGraph(page),
            ) => {
                let has_more = matches!(&page.cursor, GraphCursor::Next(_));
                ensure!(
                    !has_more || cursor.as_ref() != Some(&page.cursor),
                    "Stalled Graph page"
                );
                ensure!(
                    has_more || cursor.as_ref() != Some(&page.cursor) || page.changes.is_empty(),
                    "Stalled Graph delta cursor"
                );
                let compacted = deduplicate_message_changes(page.changes);
                (
                    MailChanges::MicrosoftGraph(compacted),
                    SyncCheckpoint::MicrosoftGraph {
                        folder_id: folder_id.clone(),
                        cursor: Some(page.cursor),
                    },
                    has_more,
                )
            }
            _ => bail!("Protocol and page mismatch"),
        };
        Ok(DeltaSyncResult::Apply {
            changes,
            checkpoint,
            has_more,
        })
    }
}

enum SessionGuard {
    Imap { completed: bool },
    Jmap(JmapPaginationGuard),
    MicrosoftGraph(GraphPaginationGuard),
}

/// Stateful multi-page sync session enforcing end-to-end monotonic checkpoint
/// transitions, cycle detection, and max-page bounds across all three protocols.
pub struct ProtocolSyncSession {
    checkpoint: SyncCheckpoint,
    guard: SessionGuard,
    pages_applied: usize,
    completed: bool,
    needs_full_resync: bool,
}

impl ProtocolSyncSession {
    pub fn new(checkpoint: SyncCheckpoint, max_pages: usize) -> Result<Self> {
        // Validate the starting checkpoint through ProtocolSyncPlan.
        ProtocolSyncPlan::new(checkpoint.clone())?;
        ensure!(max_pages > 0, "max_pages must be positive");
        let guard = match &checkpoint {
            SyncCheckpoint::Imap(_) => SessionGuard::Imap { completed: false },
            SyncCheckpoint::Jmap { state, .. } => {
                SessionGuard::Jmap(JmapPaginationGuard::new(state, max_pages)?)
            }
            SyncCheckpoint::MicrosoftGraph { cursor, .. } => SessionGuard::MicrosoftGraph(
                GraphPaginationGuard::with_initial_cursor(max_pages, cursor.as_ref())?,
            ),
        };
        Ok(Self {
            checkpoint,
            guard,
            pages_applied: 0,
            completed: false,
            needs_full_resync: false,
        })
    }

    pub fn checkpoint(&self) -> &SyncCheckpoint {
        &self.checkpoint
    }

    pub fn pages_applied(&self) -> usize {
        self.pages_applied
    }

    pub fn is_complete(&self) -> bool {
        self.completed
    }

    pub fn needs_full_resync(&self) -> bool {
        self.needs_full_resync
    }

    pub fn advance(&mut self, page: DeltaPage<'_>) -> Result<DeltaSyncResult> {
        ensure!(!self.completed, "Sync session already completed");
        ensure!(!self.needs_full_resync, "Sync session requires full resync");

        // Pre-validate pagination loop guard before mutating session state.
        match (&mut self.guard, &page) {
            (SessionGuard::Imap { completed }, DeltaPage::Imap(_)) => {
                ensure!(!*completed, "IMAP round already completed");
            }
            (SessionGuard::Jmap(guard), DeltaPage::Jmap(changes)) => {
                let mut probe = guard.clone();
                probe.record_page(changes)?;
            }
            (SessionGuard::MicrosoftGraph(guard), DeltaPage::MicrosoftGraph(delta)) => {
                let mut probe = guard.clone();
                probe.record_cursor(&delta.cursor)?;
            }
            _ => bail!("Protocol and page mismatch"),
        }

        let plan = ProtocolSyncPlan::new(self.checkpoint.clone())?;
        // Capture page metadata needed to advance the live guard only after
        // `plan.apply` succeeds.
        let jmap_meta = match &page {
            DeltaPage::Jmap(changes) => Some(changes.clone()),
            _ => None,
        };
        let graph_cursor = match &page {
            DeltaPage::MicrosoftGraph(delta) => Some(delta.cursor.clone()),
            _ => None,
        };

        let result = plan.apply(page)?;
        match &result {
            DeltaSyncResult::FullResync => {
                self.needs_full_resync = true;
                self.completed = true;
            }
            DeltaSyncResult::Apply {
                checkpoint,
                has_more,
                ..
            } => {
                match &mut self.guard {
                    SessionGuard::Imap { completed } => {
                        *completed = true;
                    }
                    SessionGuard::Jmap(guard) => {
                        if let Some(changes) = jmap_meta.as_ref() {
                            guard.record_page(changes)?;
                        }
                    }
                    SessionGuard::MicrosoftGraph(guard) => {
                        if let Some(cursor) = graph_cursor.as_ref() {
                            guard.record_cursor(cursor)?;
                        }
                    }
                }
                self.checkpoint = checkpoint.clone();
                self.pages_applied += 1;
                if !*has_more {
                    self.completed = true;
                }
            }
        }
        Ok(result)
    }

    pub fn advance_jmap_result(
        &mut self,
        result: std::result::Result<JmapEmailChanges, JmapError>,
    ) -> Result<DeltaSyncResult> {
        ensure!(
            matches!(self.checkpoint, SyncCheckpoint::Jmap { .. }),
            "Protocol and JMAP result mismatch"
        );
        match result {
            Ok(page) => self.advance(DeltaPage::Jmap(page)),
            Err(JmapError::CannotCalculateChanges) => {
                self.needs_full_resync = true;
                self.completed = true;
                Ok(DeltaSyncResult::FullResync)
            }
            Err(err) => Err(err.into()),
        }
    }

    pub fn advance_graph_result(
        &mut self,
        result: std::result::Result<GraphDeltaPage<GraphMessageSummary>, GraphError>,
    ) -> Result<DeltaSyncResult> {
        ensure!(
            matches!(self.checkpoint, SyncCheckpoint::MicrosoftGraph { .. }),
            "Protocol and Graph result mismatch"
        );
        match result {
            Ok(page) => self.advance(DeltaPage::MicrosoftGraph(page)),
            Err(GraphError::Http(StatusCode::GONE)) => {
                self.needs_full_resync = true;
                self.completed = true;
                Ok(DeltaSyncResult::FullResync)
            }
            Err(err) => Err(err.into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ms_graph_client::GraphLink;
    fn imap_checkpoint() -> CondstoreCheckpoint {
        CondstoreCheckpoint {
            uid_validity: 4,
            highest_modseq: 7,
            last_uid: 3,
            qresync_supported: true,
        }
    }
    fn round() -> ImapRound<'static> {
        ImapRound {
            uid_validity: 4,
            local_uids: &[1, 2, 3],
            vanished: &[1, 1],
            flags: &[(1, 8, true, true), (2, 9, true, false)],
            new_uids: &[5, 4, 5],
            highest_modseq: None,
        }
    }
    #[tokio::test]
    async fn imap_dispatch_tracks_flags_and_new_uids() -> Result<()> {
        let plan = ProtocolSyncPlan::new(SyncCheckpoint::Imap(imap_checkpoint()))?;
        let commands = plan.imap_commands().unwrap();
        assert_eq!(
            commands.select_params.as_deref(),
            Some("(QRESYNC (4 7 1:3))")
        );
        assert!(commands.fetch_flags.contains("CHANGEDSINCE 7"));
        let DeltaSyncResult::Apply {
            changes:
                MailChanges::Imap {
                    removed,
                    flags,
                    added,
                },
            checkpoint: SyncCheckpoint::Imap(cp),
            has_more: false,
        } = plan.dispatch(SyncSource::Imap(round())).await?
        else {
            panic!()
        };
        assert_eq!(removed, vec![1]);
        assert_eq!(added, vec![4, 5]);
        assert_eq!(flags.len(), 1);
        assert!(flags[&2].seen);
        assert_eq!((cp.highest_modseq, cp.last_uid), (9, 5));
        Ok(())
    }
    #[test]
    fn invalid_or_reset_mailbox_cannot_advance() -> Result<()> {
        assert!(
            ProtocolSyncPlan::new(SyncCheckpoint::Imap(CondstoreCheckpoint {
                highest_modseq: 0,
                ..imap_checkpoint()
            }))
            .is_err()
        );
        let plan = ProtocolSyncPlan::new(SyncCheckpoint::Imap(imap_checkpoint()))?;
        assert!(matches!(
            plan.apply(DeltaPage::Imap(ImapRound {
                uid_validity: 5,
                ..round()
            }))?,
            DeltaSyncResult::FullResync
        ));
        Ok(())
    }
    fn jmap(state: &str) -> DeltaPage<'static> {
        DeltaPage::Jmap(JmapEmailChanges {
            account_id: "a".into(),
            old_state: "old".into(),
            new_state: state.into(),
            has_more_changes: true,
            created: vec!["m".into()],
            updated: vec![],
            destroyed: vec!["d".into()],
        })
    }
    #[test]
    fn jmap_rejects_replay_and_mixed_protocols() -> Result<()> {
        let plan = ProtocolSyncPlan::new(SyncCheckpoint::Jmap {
            account_id: "a".into(),
            state: "old".into(),
        })?;
        assert!(plan.apply(DeltaPage::Imap(round())).is_err());
        assert!(plan.apply(jmap("old")).is_err());
        let DeltaSyncResult::Apply {
            checkpoint,
            has_more: true,
            changes: MailChanges::Jmap { destroyed, .. },
        } = plan.apply(jmap("new"))?
        else {
            panic!()
        };
        assert_eq!(destroyed, vec!["d"]);
        assert!(ProtocolSyncPlan::new(checkpoint)?
            .apply(jmap("new"))
            .is_err());
        Ok(())
    }
    #[test]
    fn graph_empty_next_page_and_final_tombstone() -> Result<()> {
        let plan = ProtocolSyncPlan::new(SyncCheckpoint::MicrosoftGraph {
            folder_id: "inbox".into(),
            cursor: None,
        })?;
        let link = GraphLink::parse("https://graph.microsoft.com/v1.0/me/messages/delta?skip=1")?;
        let next = || {
            DeltaPage::MicrosoftGraph(GraphDeltaPage {
                changes: vec![],
                cursor: GraphCursor::Next(link.clone()),
            })
        };
        let DeltaSyncResult::Apply {
            checkpoint,
            has_more: true,
            ..
        } = plan.apply(next())?
        else {
            panic!()
        };
        let plan = ProtocolSyncPlan::new(checkpoint)?;
        assert!(plan.apply(next()).is_err());
        let end = DeltaPage::MicrosoftGraph(GraphDeltaPage {
            changes: vec![GraphChange::Removed {
                id: "m".into(),
                reason: None,
            }],
            cursor: GraphCursor::Delta(GraphLink::parse(
                "https://graph.microsoft.com/v1.0/me/messages/delta?end=2",
            )?),
        });
        let DeltaSyncResult::Apply {
            has_more: false,
            changes: MailChanges::MicrosoftGraph(items),
            ..
        } = plan.apply(end)?
        else {
            panic!()
        };
        assert!(matches!(&items[..],[GraphChange::Removed{id,..}] if id=="m"));
        Ok(())
    }

    fn graph_summary(
        id: &str,
        subject: Option<&str>,
        is_read: Option<bool>,
    ) -> GraphMessageSummary {
        GraphMessageSummary {
            id: id.into(),
            internet_message_id: None,
            conversation_id: None,
            subject: subject.map(str::to_owned),
            from: None,
            to_recipients: None,
            received_date_time: None,
            is_read,
            has_attachments: None,
            body_preview: None,
        }
    }

    fn jmap_page(
        old_state: &str,
        new_state: &str,
        has_more_changes: bool,
        created: &[&str],
    ) -> JmapEmailChanges {
        JmapEmailChanges {
            account_id: "a".into(),
            old_state: old_state.into(),
            new_state: new_state.into(),
            has_more_changes,
            created: created.iter().map(|s| (*s).into()).collect(),
            updated: vec![],
            destroyed: vec![],
        }
    }

    #[test]
    fn classify_jmap_errors_across_resync_auth_retryable_and_permanent() {
        assert_eq!(
            classify_jmap_error(&JmapError::CannotCalculateChanges),
            SyncErrorClass::FullResyncRequired
        );
        assert_eq!(
            classify_jmap_error(&JmapError::Status(StatusCode::UNAUTHORIZED)),
            SyncErrorClass::AuthExpired
        );
        assert_eq!(
            classify_jmap_error(&JmapError::Status(StatusCode::FORBIDDEN)),
            SyncErrorClass::AuthExpired
        );
        assert_eq!(
            classify_jmap_error(&JmapError::InvalidToken),
            SyncErrorClass::AuthExpired
        );
        assert_eq!(
            classify_jmap_error(&JmapError::Status(StatusCode::TOO_MANY_REQUESTS)),
            SyncErrorClass::Retryable { retry_after: None }
        );
        assert_eq!(
            classify_jmap_error(&JmapError::Status(StatusCode::SERVICE_UNAVAILABLE)),
            SyncErrorClass::Retryable { retry_after: None }
        );
        assert_eq!(
            classify_jmap_error(&JmapError::Method {
                method: "Email/changes",
                kind: "serverUnavailable".into(),
            }),
            SyncErrorClass::Retryable { retry_after: None }
        );
        assert_eq!(
            classify_jmap_error(&JmapError::UnsafeUrl),
            SyncErrorClass::Permanent
        );
        assert_eq!(
            classify_jmap_error(&JmapError::InvalidResponse("bad")),
            SyncErrorClass::Permanent
        );
    }

    #[test]
    fn classify_graph_errors_across_resync_auth_retryable_and_permanent() {
        use crate::ms_graph_client::GraphRateLimit;

        assert_eq!(
            classify_graph_error(&GraphError::Http(StatusCode::GONE)),
            SyncErrorClass::FullResyncRequired
        );
        assert_eq!(
            classify_graph_error(&GraphError::Http(StatusCode::UNAUTHORIZED)),
            SyncErrorClass::AuthExpired
        );
        assert_eq!(
            classify_graph_error(&GraphError::Http(StatusCode::FORBIDDEN)),
            SyncErrorClass::AuthExpired
        );
        assert_eq!(
            classify_graph_error(&GraphError::InvalidToken),
            SyncErrorClass::AuthExpired
        );
        assert_eq!(
            classify_graph_error(&GraphError::RateLimited(GraphRateLimit {
                status: StatusCode::TOO_MANY_REQUESTS,
                retry_after: Some(Duration::from_secs(30)),
            })),
            SyncErrorClass::Retryable {
                retry_after: Some(Duration::from_secs(30)),
            }
        );
        assert_eq!(
            classify_graph_error(&GraphError::Http(StatusCode::BAD_GATEWAY)),
            SyncErrorClass::Retryable { retry_after: None }
        );
        assert_eq!(
            classify_graph_error(&GraphError::InvalidUrl),
            SyncErrorClass::Permanent
        );
    }

    #[test]
    fn classify_sync_error_downcasts_anyhow_wrapped_protocol_errors() {
        use crate::ms_graph_client::GraphRateLimit;

        let jmap_err: anyhow::Error = JmapError::CannotCalculateChanges.into();
        assert_eq!(
            classify_sync_error(&jmap_err),
            SyncErrorClass::FullResyncRequired
        );

        let graph_429: anyhow::Error = GraphError::RateLimited(GraphRateLimit {
            status: StatusCode::SERVICE_UNAVAILABLE,
            retry_after: Some(Duration::from_secs(15)),
        })
        .into();
        assert_eq!(
            classify_sync_error(&graph_429),
            SyncErrorClass::Retryable {
                retry_after: Some(Duration::from_secs(15)),
            }
        );

        let graph_401: anyhow::Error = GraphError::Http(StatusCode::UNAUTHORIZED).into();
        assert_eq!(classify_sync_error(&graph_401), SyncErrorClass::AuthExpired);

        let generic = anyhow::anyhow!("protocol mismatch");
        assert_eq!(classify_sync_error(&generic), SyncErrorClass::Permanent);
    }

    #[test]
    fn jmap_cannot_calculate_changes_transitions_plan_and_session_to_full_resync() -> Result<()> {
        let cp = SyncCheckpoint::Jmap {
            account_id: "a".into(),
            state: "s1".into(),
        };
        let plan = ProtocolSyncPlan::new(cp.clone())?;
        assert!(matches!(
            plan.apply_jmap_result(Err(JmapError::CannotCalculateChanges))?,
            DeltaSyncResult::FullResync
        ));
        // Non-resync JMAP error propagates and preserves its typed error for classification.
        let err = plan
            .apply_jmap_result(Err(JmapError::Status(StatusCode::UNAUTHORIZED)))
            .err()
            .unwrap();
        assert_eq!(classify_sync_error(&err), SyncErrorClass::AuthExpired);

        let mut session = ProtocolSyncSession::new(cp, 10)?;
        assert!(matches!(
            session.advance_jmap_result(Err(JmapError::CannotCalculateChanges))?,
            DeltaSyncResult::FullResync
        ));
        assert!(session.needs_full_resync());
        assert!(session.is_complete());
        // Cannot advance further after FullResync.
        assert!(session
            .advance(DeltaPage::Jmap(jmap_page("s1", "s2", false, &[])))
            .is_err());
        Ok(())
    }

    #[test]
    fn graph_410_gone_transitions_plan_and_session_to_full_resync() -> Result<()> {
        let link =
            GraphLink::parse("https://graph.microsoft.com/v1.0/me/messages/delta?$deltatoken=old")?;
        let cp = SyncCheckpoint::MicrosoftGraph {
            folder_id: "inbox".into(),
            cursor: Some(GraphCursor::Delta(link)),
        };
        let plan = ProtocolSyncPlan::new(cp.clone())?;
        assert!(matches!(
            plan.apply_graph_result(Err(GraphError::Http(StatusCode::GONE)))?,
            DeltaSyncResult::FullResync
        ));
        let err = plan
            .apply_graph_result(Err(GraphError::Http(StatusCode::TOO_MANY_REQUESTS)))
            .err()
            .unwrap();
        assert_eq!(classify_sync_error(&err), SyncErrorClass::Permanent);

        let mut session = ProtocolSyncSession::new(cp, 10)?;
        assert!(matches!(
            session.advance_graph_result(Err(GraphError::Http(StatusCode::GONE)))?,
            DeltaSyncResult::FullResync
        ));
        assert!(session.needs_full_resync());
        assert!(session.is_complete());
        Ok(())
    }

    #[test]
    fn imap_highestmodseq_zero_triggers_full_resync_and_rollback_is_rejected() -> Result<()> {
        let plan = ProtocolSyncPlan::new(SyncCheckpoint::Imap(imap_checkpoint()))?;
        // HIGHESTMODSEQ=0 / NOMODSEQ fallback -> FullResync.
        assert!(matches!(
            plan.apply(DeltaPage::Imap(ImapRound {
                highest_modseq: Some(0),
                ..round()
            }))?,
            DeltaSyncResult::FullResync
        ));
        // Out-of-range 64-bit MODSEQ -> FullResync.
        assert!(matches!(
            plan.apply(DeltaPage::Imap(ImapRound {
                highest_modseq: Some(i64::MAX as u64 + 1),
                ..round()
            }))?,
            DeltaSyncResult::FullResync
        ));
        // Positive MODSEQ strictly lower than previous checkpoint -> monotonic rollback error.
        assert!(plan
            .apply(DeltaPage::Imap(ImapRound {
                highest_modseq: Some(6),
                ..round()
            }))
            .is_err());
        Ok(())
    }

    #[test]
    fn imap_expunged_new_uid_advances_last_uid_without_emitting_ghost_addition() -> Result<()> {
        let plan = ProtocolSyncPlan::new(SyncCheckpoint::Imap(imap_checkpoint()))?;
        let DeltaSyncResult::Apply {
            changes: MailChanges::Imap { added, removed, .. },
            checkpoint: SyncCheckpoint::Imap(cp),
            ..
        } = plan.apply(DeltaPage::Imap(ImapRound {
            uid_validity: 4,
            local_uids: &[1, 2, 3],
            vanished: &[1, 5],
            flags: &[],
            new_uids: &[4, 5],
            highest_modseq: Some(12),
        }))?
        else {
            panic!("expected apply");
        };
        assert_eq!(removed, vec![1]);
        assert_eq!(added, vec![4]);
        assert_eq!(cp.last_uid, 5);
        assert_eq!(cp.highest_modseq, 12);
        Ok(())
    }

    #[test]
    fn jmap_end_to_end_multi_page_session_advances_monotonically_to_completion() -> Result<()> {
        let mut session = ProtocolSyncSession::new(
            SyncCheckpoint::Jmap {
                account_id: "a".into(),
                state: "s0".into(),
            },
            5,
        )?;
        for (old, new, more, id) in [
            ("s0", "s1", true, "m1"),
            ("s1", "s2", true, "m2"),
            ("s2", "s3", false, "m3"),
        ] {
            let res = session.advance(DeltaPage::Jmap(jmap_page(old, new, more, &[id])))?;
            assert!(matches!(res, DeltaSyncResult::Apply { has_more, .. } if has_more == more));
        }
        assert_eq!(session.pages_applied(), 3);
        assert!(session.is_complete());
        assert!(!session.needs_full_resync());
        assert_eq!(
            session.checkpoint(),
            &SyncCheckpoint::Jmap {
                account_id: "a".into(),
                state: "s3".into(),
            }
        );
        // Reject further calls once completed.
        assert!(session
            .advance(DeltaPage::Jmap(jmap_page("s3", "s4", false, &[])))
            .is_err());
        Ok(())
    }

    #[test]
    fn jmap_session_blocks_state_cycles_and_max_pages_overflow() -> Result<()> {
        let mut cycle_session = ProtocolSyncSession::new(
            SyncCheckpoint::Jmap {
                account_id: "a".into(),
                state: "s0".into(),
            },
            10,
        )?;
        cycle_session.advance(DeltaPage::Jmap(jmap_page("s0", "s1", true, &["m1"])))?;
        cycle_session.advance(DeltaPage::Jmap(jmap_page("s1", "s2", true, &["m2"])))?;
        // 2-step cycle s2 -> s1 must be rejected.
        assert!(cycle_session
            .advance(DeltaPage::Jmap(jmap_page("s2", "s1", true, &["m3"])))
            .is_err());
        assert_eq!(cycle_session.pages_applied(), 2);

        let mut bounded = ProtocolSyncSession::new(
            SyncCheckpoint::Jmap {
                account_id: "a".into(),
                state: "s0".into(),
            },
            2,
        )?;
        bounded.advance(DeltaPage::Jmap(jmap_page("s0", "s1", true, &["m1"])))?;
        // 2nd page still claiming hasMoreChanges=true exceeds max_pages=2.
        assert!(bounded
            .advance(DeltaPage::Jmap(jmap_page("s1", "s2", true, &["m2"])))
            .is_err());
        Ok(())
    }

    #[test]
    fn graph_end_to_end_multi_page_session_compacts_tombstones_and_reaches_delta() -> Result<()> {
        let mut session = ProtocolSyncSession::new(
            SyncCheckpoint::MicrosoftGraph {
                folder_id: "inbox".into(),
                cursor: None,
            },
            5,
        )?;
        let n1 =
            GraphLink::parse("https://graph.microsoft.com/v1.0/me/messages/delta?$skiptoken=1")?;
        let n2 =
            GraphLink::parse("https://graph.microsoft.com/v1.0/me/messages/delta?$skiptoken=2")?;
        let d1 = GraphLink::parse(
            "https://graph.microsoft.com/v1.0/me/messages/delta?$deltatoken=final",
        )?;

        let DeltaSyncResult::Apply {
            changes: MailChanges::MicrosoftGraph(p1),
            has_more: true,
            ..
        } = session.advance(DeltaPage::MicrosoftGraph(GraphDeltaPage {
            changes: vec![
                GraphChange::Removed {
                    id: "dup".into(),
                    reason: Some("deleted".into()),
                },
                GraphChange::Removed {
                    id: "dup".into(),
                    reason: None,
                },
                GraphChange::Upsert(graph_summary("m1", Some("Hello"), Some(false))),
                GraphChange::Upsert(graph_summary("m1", None, Some(true))),
            ],
            cursor: GraphCursor::Next(n1),
        }))?
        else {
            panic!("expected page 1 apply");
        };
        assert_eq!(p1.len(), 2);
        assert!(matches!(
            &p1[0],
            GraphChange::Removed { id, reason } if id == "dup" && reason.as_deref() == Some("deleted")
        ));
        assert!(matches!(
            &p1[1],
            GraphChange::Upsert(m) if m.id == "m1" && m.subject.as_deref() == Some("Hello") && m.is_read == Some(true)
        ));

        session.advance(DeltaPage::MicrosoftGraph(GraphDeltaPage {
            changes: vec![],
            cursor: GraphCursor::Next(n2),
        }))?;
        let DeltaSyncResult::Apply {
            has_more: false,
            checkpoint,
            ..
        } = session.advance(DeltaPage::MicrosoftGraph(GraphDeltaPage {
            changes: vec![],
            cursor: GraphCursor::Delta(d1.clone()),
        }))?
        else {
            panic!("expected delta completion");
        };
        assert!(session.is_complete());
        assert_eq!(session.pages_applied(), 3);
        assert_eq!(
            checkpoint,
            SyncCheckpoint::MicrosoftGraph {
                folder_id: "inbox".into(),
                cursor: Some(GraphCursor::Delta(d1)),
            }
        );
        Ok(())
    }

    #[test]
    fn graph_session_blocks_next_link_cycles_stalled_delta_and_max_pages() -> Result<()> {
        let n1 =
            GraphLink::parse("https://graph.microsoft.com/v1.0/me/messages/delta?$skiptoken=1")?;
        let n2 =
            GraphLink::parse("https://graph.microsoft.com/v1.0/me/messages/delta?$skiptoken=2")?;
        let d1 = GraphLink::parse(
            "https://graph.microsoft.com/v1.0/me/messages/delta?$deltatoken=same",
        )?;

        // Cycle N1 -> N2 -> N1 rejected.
        let mut session = ProtocolSyncSession::new(
            SyncCheckpoint::MicrosoftGraph {
                folder_id: "inbox".into(),
                cursor: None,
            },
            10,
        )?;
        session.advance(DeltaPage::MicrosoftGraph(GraphDeltaPage {
            changes: vec![],
            cursor: GraphCursor::Next(n1.clone()),
        }))?;
        session.advance(DeltaPage::MicrosoftGraph(GraphDeltaPage {
            changes: vec![],
            cursor: GraphCursor::Next(n2.clone()),
        }))?;
        assert!(session
            .advance(DeltaPage::MicrosoftGraph(GraphDeltaPage {
                changes: vec![],
                cursor: GraphCursor::Next(n1.clone()),
            }))
            .is_err());

        // Same deltaLink with non-empty changes is stalled and rejected; empty is allowed as no-op.
        let delta_plan = ProtocolSyncPlan::new(SyncCheckpoint::MicrosoftGraph {
            folder_id: "inbox".into(),
            cursor: Some(GraphCursor::Delta(d1.clone())),
        })?;
        assert!(delta_plan
            .apply(DeltaPage::MicrosoftGraph(GraphDeltaPage {
                changes: vec![GraphChange::Removed {
                    id: "x".into(),
                    reason: None,
                }],
                cursor: GraphCursor::Delta(d1.clone()),
            }))
            .is_err());
        assert!(delta_plan
            .apply(DeltaPage::MicrosoftGraph(GraphDeltaPage {
                changes: vec![],
                cursor: GraphCursor::Delta(d1),
            }))
            .is_ok());

        // Max pages cap enforced.
        let mut bounded = ProtocolSyncSession::new(
            SyncCheckpoint::MicrosoftGraph {
                folder_id: "inbox".into(),
                cursor: None,
            },
            2,
        )?;
        bounded.advance(DeltaPage::MicrosoftGraph(GraphDeltaPage {
            changes: vec![],
            cursor: GraphCursor::Next(n1),
        }))?;
        assert!(bounded
            .advance(DeltaPage::MicrosoftGraph(GraphDeltaPage {
                changes: vec![],
                cursor: GraphCursor::Next(n2),
            }))
            .is_err());
        Ok(())
    }

    #[test]
    fn imap_session_completes_in_one_round_and_handles_uidvalidity_resync() -> Result<()> {
        let mut session = ProtocolSyncSession::new(SyncCheckpoint::Imap(imap_checkpoint()), 5)?;
        let res = session.advance(DeltaPage::Imap(round()))?;
        assert!(matches!(
            res,
            DeltaSyncResult::Apply {
                has_more: false,
                ..
            }
        ));
        assert!(session.is_complete());
        assert!(!session.needs_full_resync());
        assert_eq!(session.pages_applied(), 1);
        assert!(session.advance(DeltaPage::Imap(round())).is_err());

        let mut resync_session =
            ProtocolSyncSession::new(SyncCheckpoint::Imap(imap_checkpoint()), 5)?;
        let res = resync_session.advance(DeltaPage::Imap(ImapRound {
            uid_validity: 99,
            ..round()
        }))?;
        assert!(matches!(res, DeltaSyncResult::FullResync));
        assert!(resync_session.needs_full_resync());
        assert!(resync_session.is_complete());
        Ok(())
    }

    #[test]
    fn checkpoint_validation_rejects_control_chars_traversal_and_blank_fields() {
        for bad_cp in [
            SyncCheckpoint::Jmap {
                account_id: "  ".into(),
                state: "s1".into(),
            },
            SyncCheckpoint::Jmap {
                account_id: "a".into(),
                state: "   ".into(),
            },
            SyncCheckpoint::Jmap {
                account_id: "a\n".into(),
                state: "s1".into(),
            },
            SyncCheckpoint::Jmap {
                account_id: "a".into(),
                state: "s\x001".into(),
            },
            SyncCheckpoint::MicrosoftGraph {
                folder_id: ".".into(),
                cursor: None,
            },
            SyncCheckpoint::MicrosoftGraph {
                folder_id: "..".into(),
                cursor: None,
            },
            SyncCheckpoint::MicrosoftGraph {
                folder_id: "inbox\r\n".into(),
                cursor: None,
            },
            SyncCheckpoint::Imap(CondstoreCheckpoint {
                uid_validity: 0,
                ..imap_checkpoint()
            }),
            SyncCheckpoint::Imap(CondstoreCheckpoint {
                highest_modseq: i64::MAX as u64 + 1,
                ..imap_checkpoint()
            }),
        ] {
            assert!(ProtocolSyncPlan::new(bad_cp).is_err());
        }
    }

    #[test]
    fn protocol_mismatches_rejected_across_apply_results_and_sessions() -> Result<()> {
        let imap_plan = ProtocolSyncPlan::new(SyncCheckpoint::Imap(imap_checkpoint()))?;
        assert!(imap_plan
            .apply_jmap_result(Err(JmapError::CannotCalculateChanges))
            .is_err());
        assert!(imap_plan
            .apply_graph_result(Err(GraphError::Http(StatusCode::GONE)))
            .is_err());

        let mut jmap_session = ProtocolSyncSession::new(
            SyncCheckpoint::Jmap {
                account_id: "a".into(),
                state: "s1".into(),
            },
            5,
        )?;
        assert!(jmap_session.advance(DeltaPage::Imap(round())).is_err());
        assert!(jmap_session
            .advance_graph_result(Err(GraphError::Http(StatusCode::GONE)))
            .is_err());
        assert!(ProtocolSyncSession::new(SyncCheckpoint::Imap(imap_checkpoint()), 0).is_err());
        Ok(())
    }
}
