//! Stateless planning and replay. The caller commits each page's changes and
//! returned checkpoint together, scoped to the same account and mailbox.
#[path = "protocol_sync_adapter.rs"]
mod protocol_sync_adapter;

use crate::{
    error::AppError,
    imap_condstore::CondstoreCheckpoint,
    jmap_client::{build_email_changes, JmapEmailChanges},
    mail_routes::MailAppState,
    ms_graph_client::{GraphCursor, GraphDeltaPage, GraphLink, GraphMessageSummary},
};
use axum::{http::header, response::Response, routing::post, Json, Router};
use protocol_sync_adapter::{
    DeltaPage, DeltaSyncResult, ImapRound, ProtocolSyncPlan, SyncCheckpoint,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{num::NonZeroU32, sync::Arc};

pub fn routes() -> Router<Arc<MailAppState>> {
    Router::new()
        .route("/api/sync/protocol/plan", post(plan))
        .route("/api/sync/protocol/checkpoint", post(checkpoint))
        .layer(axum::middleware::map_response(
            |mut response: Response| async move {
                response.headers_mut().insert(
                    header::CACHE_CONTROL,
                    header::HeaderValue::from_static("no-store"),
                );
                response
            },
        ))
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Cursor {
    Next(GraphLink),
    Delta(GraphLink),
}

#[derive(Clone, Deserialize)]
#[serde(tag = "protocol", rename_all = "snake_case", deny_unknown_fields)]
enum Checkpoint {
    Imap {
        uid_validity: u32,
        highest_modseq: u64,
        last_uid: u32,
        #[serde(default)]
        qresync_supported: bool,
    },
    Jmap {
        account_id: String,
        state: String,
    },
    MicrosoftGraph {
        folder_id: String,
        cursor: Option<Cursor>,
    },
}

fn invalid() -> AppError {
    AppError::BadRequest("Invalid protocol checkpoint or delta page.".into())
}

impl Checkpoint {
    fn build(self) -> Result<ProtocolSyncPlan, AppError> {
        let cp = match self {
            Self::Imap {
                uid_validity,
                highest_modseq,
                last_uid,
                qresync_supported,
            } => SyncCheckpoint::Imap(CondstoreCheckpoint {
                uid_validity,
                highest_modseq,
                last_uid,
                qresync_supported,
            }),
            Self::Jmap { account_id, state } => {
                if state.trim().is_empty() {
                    return Err(invalid());
                }
                SyncCheckpoint::Jmap { account_id, state }
            }
            Self::MicrosoftGraph { folder_id, cursor } => SyncCheckpoint::MicrosoftGraph {
                folder_id,
                cursor: cursor.map(|c| match c {
                    Cursor::Next(link) => GraphCursor::Next(link),
                    Cursor::Delta(link) => GraphCursor::Delta(link),
                }),
            },
        };
        ProtocolSyncPlan::new(cp).map_err(|_| invalid())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PlanRequest {
    checkpoint: Checkpoint,
    max_changes: Option<NonZeroU32>,
}

async fn plan(Json(request): Json<PlanRequest>) -> Result<Json<Value>, AppError> {
    let limit = request.max_changes;
    if limit.is_some() && !matches!(&request.checkpoint, Checkpoint::Jmap { .. }) {
        return Err(invalid());
    }
    let mut plan = request.checkpoint.clone().build()?;
    if let Some(limit) = limit {
        plan = plan.with_jmap_limit(limit);
    }
    let output = match &request.checkpoint {
        Checkpoint::Imap { .. } => {
            let commands = plan.imap_commands().ok_or_else(invalid)?;
            json!({"protocol":"imap","select_params":commands.select_params,"fetch_flags":commands.fetch_flags,"last_uid":commands.last_uid})
        }
        Checkpoint::Jmap { account_id, state } => {
            json!({"protocol":"jmap","request":build_email_changes(account_id,state,limit)})
        }
        Checkpoint::MicrosoftGraph { folder_id, cursor } => {
            let resume = cursor.as_ref().map(|c| match c {
                Cursor::Next(link) | Cursor::Delta(link) => link.as_str(),
            });
            json!({"protocol":"microsoft_graph","folder_id":folder_id,"resume_url":resume})
        }
    };
    Ok(Json(output))
}

#[derive(Deserialize)]
#[serde(tag = "protocol", rename_all = "snake_case", deny_unknown_fields)]
enum Page {
    Imap {
        uid_validity: u32,
        local_uids: Vec<u32>,
        vanished: Vec<u32>,
        flags: Vec<(u32, u64, bool, bool)>,
        new_uids: Vec<u32>,
        highest_modseq: Option<u64>,
    },
    Jmap {
        changes: JmapEmailChanges,
    },
    MicrosoftGraph {
        folder_id: String,
        delta: GraphDeltaPage<GraphMessageSummary>,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AdvanceRequest {
    checkpoint: Checkpoint,
    page: Page,
}

fn encode(cp: SyncCheckpoint) -> Value {
    match cp {
        SyncCheckpoint::Imap(c) => {
            json!({"protocol":"imap","uid_validity":c.uid_validity,"highest_modseq":c.highest_modseq,"last_uid":c.last_uid,"qresync_supported":c.qresync_supported})
        }
        SyncCheckpoint::Jmap { account_id, state } => {
            json!({"protocol":"jmap","account_id":account_id,"state":state})
        }
        SyncCheckpoint::MicrosoftGraph { folder_id, cursor } => {
            let cursor = cursor.map(|c| match c {
                GraphCursor::Next(link) => json!({"next":link.as_str()}),
                GraphCursor::Delta(link) => json!({"delta":link.as_str()}),
            });
            json!({"protocol":"microsoft_graph","folder_id":folder_id,"cursor":cursor})
        }
    }
}

async fn checkpoint(Json(request): Json<AdvanceRequest>) -> Result<Json<Value>, AppError> {
    if let (
        Checkpoint::MicrosoftGraph { folder_id, .. },
        Page::MicrosoftGraph {
            folder_id: target, ..
        },
    ) = (&request.checkpoint, &request.page)
    {
        if folder_id != target {
            return Err(invalid());
        }
    }
    if let (
        Checkpoint::Imap {
            highest_modseq: previous,
            uid_validity,
            ..
        },
        Page::Imap {
            highest_modseq: Some(next),
            uid_validity: current,
            ..
        },
    ) = (&request.checkpoint, &request.page)
    {
        if uid_validity == current && next < previous {
            return Err(invalid());
        }
    }
    let plan = request.checkpoint.build()?;
    let page = match request.page {
        Page::Imap {
            uid_validity,
            ref local_uids,
            ref vanished,
            ref flags,
            ref new_uids,
            highest_modseq,
        } => DeltaPage::Imap(ImapRound {
            uid_validity,
            local_uids,
            vanished,
            flags,
            new_uids,
            highest_modseq,
        }),
        Page::Jmap { changes } => {
            if changes.new_state.trim().is_empty() {
                return Err(invalid());
            }
            DeltaPage::Jmap(changes)
        }
        Page::MicrosoftGraph { delta, .. } => DeltaPage::MicrosoftGraph(delta),
    };
    Ok(Json(match plan.apply(page).map_err(|_| invalid())? {
        DeltaSyncResult::FullResync => {
            json!({"full_resync":true,"checkpoint":null,"has_more":false})
        }
        DeltaSyncResult::Apply {
            checkpoint,
            has_more,
            ..
        } => json!({"full_resync":false,"checkpoint":encode(checkpoint),"has_more":has_more}),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn planned(cp: Value, limit: Value) -> Result<Value, AppError> {
        let request = serde_json::from_value(json!({"checkpoint":cp,"max_changes":limit}))
            .map_err(|_| invalid())?;
        Ok(plan(Json(request)).await?.0)
    }
    async fn advance(cp: Value, page: Value) -> Result<Value, AppError> {
        let request =
            serde_json::from_value(json!({"checkpoint":cp,"page":page})).map_err(|_| invalid())?;
        Ok(checkpoint(Json(request)).await?.0)
    }
    fn imap() -> Value {
        json!({"protocol":"imap","uid_validity":4,"highest_modseq":7,"last_uid":3,"qresync_supported":true})
    }
    fn round() -> Value {
        json!({"protocol":"imap","uid_validity":4,"local_uids":[1,2,3],"vanished":[1],"flags":[[2,9,true,false]],"new_uids":[5,4]})
    }
    #[tokio::test]
    async fn imap_commands_and_round_trip() {
        let result = planned(imap(), Value::Null).await.unwrap();
        assert!(result["fetch_flags"]
            .as_str()
            .unwrap()
            .contains("CHANGEDSINCE 7"));
        assert!(result["select_params"].is_string());
        let result = advance(imap(), round()).await.unwrap();
        let cp = &result["checkpoint"];
        assert_eq!(cp["highest_modseq"], 9);
        assert_eq!(cp["last_uid"], 5);
        assert_eq!(result["has_more"], false);
        assert!(planned(cp.clone(), Value::Null).await.is_ok());
    }
    #[tokio::test]
    async fn imap_reset_and_stale_updates() {
        let mut page = round();
        page["uid_validity"] = json!(5);
        let result = advance(imap(), page).await.unwrap();
        assert_eq!(result["full_resync"], true);
        assert!(result["checkpoint"].is_null());
        let mut page = round();
        page["new_uids"] = json!([3]);
        assert!(advance(imap(), page).await.is_err());
        let mut page = round();
        page["highest_modseq"] = json!(6);
        assert!(advance(imap(), page).await.is_err());
        let mut cp = imap();
        cp["uid_validity"] = json!(0);
        assert!(planned(cp, Value::Null).await.is_err());
        assert!(planned(imap(), json!(1)).await.is_err());
    }
    #[tokio::test]
    async fn jmap_limit_and_state_binding() {
        let cp = json!({"protocol":"jmap","account_id":"a","state":"s"});
        let output = planned(cp.clone(), json!(10)).await.unwrap();
        let call = &output["request"]["methodCalls"][0];
        assert_eq!(call[0], "Email/changes");
        assert_eq!(call[1]["maxChanges"], 10);
        assert_eq!(call[1]["sinceState"], "s");
        assert!(planned(cp.clone(), json!(0)).await.is_err());
        let page = json!({"protocol":"jmap","changes":{"accountId":"a","oldState":"s","newState":"t","hasMoreChanges":true,"created":["1"],"updated":[],"destroyed":[]}});
        let result = advance(cp.clone(), page.clone()).await.unwrap();
        assert_eq!(result["checkpoint"]["state"], "t");
        assert_eq!(result["has_more"], true);
        for (key, value) in [
            ("accountId", "b"),
            ("oldState", "x"),
            ("newState", "s"),
            ("newState", " "),
        ] {
            let mut bad = page.clone();
            bad["changes"][key] = json!(value);
            assert!(advance(cp.clone(), bad).await.is_err());
        }
        assert!(advance(cp, round()).await.is_err());
    }
    #[tokio::test]
    async fn graph_pagination_scope_and_link_validation() {
        let cp = json!({"protocol":"microsoft_graph","folder_id":"inbox"});
        let link =
            "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=a";
        let mut page = json!({"protocol":"microsoft_graph","folder_id":"inbox","delta":{"value":[],"@odata.nextLink":link}});
        let result = advance(cp.clone(), page.clone()).await.unwrap();
        assert_eq!(result["has_more"], true);
        let next = result["checkpoint"].clone();
        assert_eq!(
            planned(next.clone(), Value::Null).await.unwrap()["resume_url"],
            link
        );
        assert!(advance(next.clone(), page.clone()).await.is_err());
        page["folder_id"] = json!("other");
        assert!(advance(cp.clone(), page.clone()).await.is_err());
        page["folder_id"] = json!("inbox");
        page["delta"] = json!({"value":[],"@odata.deltaLink":"https://example.org/v1.0/bad"});
        assert!(advance(cp, page.clone()).await.is_err());
        let end = link.replace("skiptoken", "deltatoken");
        page["delta"]["@odata.deltaLink"] = json!(end);
        let result = advance(next, page).await.unwrap();
        assert_eq!(result["has_more"], false);
        assert_eq!(result["checkpoint"]["cursor"]["delta"], end);
    }
}
