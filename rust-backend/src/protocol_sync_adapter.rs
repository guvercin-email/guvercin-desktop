//! One page per dispatch. The caller owns account/folder isolation and must
//! commit the ordered changes and checkpoint together before requesting more.
//! IMAP sessions own capability negotiation, tagged success and UID discovery.
//! JMAP starts from an Email/get state, never an Email/query queryState.

use crate::{
    imap_condstore::{self as imap, CondstoreCheckpoint, CondstoreDeltaPlan, CondstoreFlags},
    jmap_client::{JmapClient, JmapEmailChanges},
    ms_graph_client::{GraphChange, GraphClient, GraphCursor, GraphDeltaPage, GraphMessageSummary},
};
use anyhow::{bail, ensure, Result};
use std::{collections::BTreeMap, num::NonZeroU32};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MailProtocolKind {
    Imap,
    Jmap,
    MicrosoftGraph,
}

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
            SyncCheckpoint::Imap(cp) => ensure!(
                cp.uid_validity != 0 && (1..=i64::MAX as u64).contains(&cp.highest_modseq),
                "Invalid CONDSTORE checkpoint"
            ),
            SyncCheckpoint::Jmap { account_id, state } => ensure!(
                !account_id.trim().is_empty() && !state.is_empty(),
                "Missing JMAP account or state"
            ),
            SyncCheckpoint::MicrosoftGraph { folder_id, .. } => {
                ensure!(!folder_id.trim().is_empty(), "Missing Graph folder")
            }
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
        let page = match (&self.checkpoint, source) {
            (SyncCheckpoint::Imap(_), SyncSource::Imap(round)) => DeltaPage::Imap(round),
            (SyncCheckpoint::Jmap { account_id, state }, SyncSource::Jmap(client)) => {
                ensure!(
                    client.session().primary_mail_account()? == account_id.as_str(),
                    "JMAP account mismatch"
                );
                DeltaPage::Jmap(client.email_changes(state, self.max_changes).await?)
            }
            (
                SyncCheckpoint::MicrosoftGraph { folder_id, cursor },
                SyncSource::MicrosoftGraph(client),
            ) => DeltaPage::MicrosoftGraph(match cursor {
                None => client.message_delta(folder_id).await?,
                Some(GraphCursor::Next(link) | GraphCursor::Delta(link)) => {
                    client.resume_message_delta(link).await?
                }
            }),
            _ => bail!("Protocol and client mismatch"),
        };
        self.apply(page)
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
                let mut added = round.new_uids.to_vec();
                added.sort_unstable();
                added.dedup();
                ensure!(added.iter().all(|uid| *uid > cp.last_uid), "Stale new UID");
                let last_uid = added.last().copied().unwrap_or(cp.last_uid);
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
                        && !page.new_state.is_empty(),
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
                (
                    MailChanges::MicrosoftGraph(page.changes),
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
}
