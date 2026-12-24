//! RFC 2177 IMAP IDLE push for an account's INBOX.
//!
//! A supervisor task keeps one dedicated IDLE connection per account. Each
//! round checks CAPABILITY, EXAMINEs INBOX and IDLEs until the server reports a
//! change or the refresh interval (well under the RFC's 29 minutes) elapses.
//! Changes wake a debounced sync task that runs an incremental INBOX sync on
//! the account's command connection, so bursts of untagged responses never
//! hammer the server. Lost connections are retried with bounded exponential
//! backoff, servers without IDLE leave the account on polling, and dropping
//! the [`IdleHandle`] cancels everything, including a blocked IDLE read.

use std::{
    collections::HashMap,
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex},
    time::Duration,
};

use once_cell::sync::Lazy;
use serde::Serialize;
use tokio::{
    sync::{mpsc, watch},
    task::JoinHandle,
    time::Instant,
};

pub(crate) use crate::imap_session::IdleWait;

/// Re-IDLE well before the 29 minute limit of RFC 2177 so servers and NAT
/// devices never drop a silent connection.
pub(crate) const IDLE_REFRESH: Duration = Duration::from_secs(20 * 60);
/// Changes reported within this window are coalesced into one more sync.
pub(crate) const SYNC_DEBOUNCE: Duration = Duration::from_secs(2);
/// How often a server without IDLE is probed again.
pub(crate) const UNSUPPORTED_RECHECK: Duration = Duration::from_secs(60 * 60);

pub(crate) type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Observable IDLE state of one account.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum IdleStatus {
    /// Connected and IDLE is advertised; between two IDLE rounds.
    Supported,
    /// An IDLE command is running and push notifications are live.
    Active,
    /// The server does not advertise IDLE; the account relies on polling.
    FallbackPolling,
    /// The IDLE connection was lost or could not be opened; retrying.
    Disconnected,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct IdleStatusSnapshot {
    pub status: IdleStatus,
    pub mailbox: &'static str,
    /// Consecutive failed connection attempts since the last healthy round.
    pub reconnect_attempts: u32,
    pub last_change_at: Option<String>,
    pub last_error: Option<String>,
}

/// Per-account IDLE status, readable from request handlers.
#[derive(Default)]
pub struct IdleStatusRegistry {
    accounts: Mutex<HashMap<i64, OwnedStatus>>,
}

/// A status together with the supervisor that wrote it last. A replaced
/// supervisor may still be closing its connection when its successor starts,
/// and its cleanup must not erase the successor's status.
struct OwnedStatus {
    owner: Owner,
    snapshot: IdleStatusSnapshot,
}

/// Identifies one supervisor run within the registry.
type Owner = u64;

fn next_owner() -> Owner {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

static GLOBAL_REGISTRY: Lazy<Arc<IdleStatusRegistry>> = Lazy::new(Default::default);

/// The registry used by the running app.
pub(crate) fn global_registry() -> Arc<IdleStatusRegistry> {
    GLOBAL_REGISTRY.clone()
}

/// IDLE status of `account_id`, or `None` when no IDLE supervisor runs for it.
pub(crate) fn idle_status(account_id: i64) -> Option<IdleStatusSnapshot> {
    GLOBAL_REGISTRY.get(account_id)
}

impl IdleStatusRegistry {
    pub fn get(&self, account_id: i64) -> Option<IdleStatusSnapshot> {
        self.lock()
            .get(&account_id)
            .map(|entry| entry.snapshot.clone())
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<i64, OwnedStatus>> {
        self.accounts
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn update(&self, account_id: i64, owner: Owner, change: impl FnOnce(&mut IdleStatusSnapshot)) {
        let mut accounts = self.lock();
        let entry = accounts.entry(account_id).or_insert_with(|| OwnedStatus {
            owner,
            snapshot: IdleStatusSnapshot {
                status: IdleStatus::Disconnected,
                mailbox: "INBOX",
                reconnect_attempts: 0,
                last_change_at: None,
                last_error: None,
            },
        });
        entry.owner = owner;
        change(&mut entry.snapshot);
    }

    fn set(&self, account_id: i64, owner: Owner, status: IdleStatus) {
        self.update(account_id, owner, |entry| {
            entry.status = status;
            if matches!(status, IdleStatus::Supported | IdleStatus::FallbackPolling) {
                entry.reconnect_attempts = 0;
                entry.last_error = None;
            }
        });
    }

    /// Clears the status unless another supervisor has written it since.
    fn remove(&self, account_id: i64, owner: Owner) {
        let mut accounts = self.lock();
        if accounts
            .get(&account_id)
            .is_some_and(|entry| entry.owner == owner)
        {
            accounts.remove(&account_id);
        }
    }
}

/// Bounded exponential backoff: `base`, `base * factor`, … capped at `max`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct BackoffPolicy {
    pub base: Duration,
    pub factor: u32,
    pub max: Duration,
}

impl Default for BackoffPolicy {
    /// 5s → 15s → 45s → 120s, then 120s.
    fn default() -> Self {
        Self {
            base: Duration::from_secs(5),
            factor: 3,
            max: Duration::from_secs(120),
        }
    }
}

impl BackoffPolicy {
    /// Delay before retry number `attempt` (0-based).
    pub fn delay(&self, attempt: u32) -> Duration {
        if self.factor <= 1 || self.base.is_zero() {
            return self.base.min(self.max);
        }
        let mut delay = self.base;
        for _ in 0..attempt {
            if delay >= self.max {
                break;
            }
            delay = delay.saturating_mul(self.factor.max(1));
        }
        delay.min(self.max)
    }
}

#[derive(Debug, Default)]
pub(crate) struct Backoff {
    policy: BackoffPolicy,
    attempt: u32,
}

impl Backoff {
    pub fn new(policy: BackoffPolicy) -> Self {
        Self { policy, attempt: 0 }
    }

    /// The delay for the next retry; each call moves one step further.
    pub fn next_delay(&mut self) -> Duration {
        let delay = self.policy.delay(self.attempt);
        self.attempt = self.attempt.saturating_add(1);
        delay
    }

    pub fn attempts(&self) -> u32 {
        self.attempt
    }

    pub fn reset(&mut self) {
        self.attempt = 0;
    }
}

/// Leading-edge debounce: the first wake fires at once, later wakes fire at
/// most once per `window`, and every wake queued meanwhile is coalesced.
pub(crate) struct Debouncer {
    rx: mpsc::Receiver<()>,
    window: Duration,
    last_fire: Option<Instant>,
}

impl Debouncer {
    pub fn new(rx: mpsc::Receiver<()>, window: Duration) -> Self {
        Self {
            rx,
            window,
            last_fire: None,
        }
    }

    /// Wait for the next sync to fire. Returns the number of wakes it
    /// covers, or `None` once every sender is gone and nothing is queued.
    pub async fn next(&mut self) -> Option<usize> {
        self.rx.recv().await?;
        let mut wakes = 1;
        if let Some(last) = self.last_fire {
            tokio::time::sleep_until(last + self.window).await;
        }
        while self.rx.try_recv().is_ok() {
            wakes += 1;
        }
        self.last_fire = Some(Instant::now());
        Some(wakes)
    }
}

/// Why opening the IDLE connection failed.
#[derive(Debug)]
pub(crate) enum ConnectError {
    /// Worth retrying later, such as a network error.
    Transient(String),
    /// The account is gone; the supervisor stops.
    Fatal(String),
}

/// The I/O a supervisor drives. Production code talks to the account's
/// servers and database; tests substitute loopback servers and channels.
pub(crate) trait IdleBackend: Send + Sync + 'static {
    /// Open the dedicated IDLE connection.
    fn connect(&self) -> BoxFuture<'_, Result<(), ConnectError>>;
    /// Blocking: run one IDLE round on INBOX.
    fn wait(&self, refresh: Duration) -> Result<IdleWait, String>;
    /// Unblock a `wait` running on another thread. Safe to call any time.
    fn interrupt(&self);
    /// Blocking: close the IDLE connection.
    fn disconnect(&self);
    /// Run an incremental INBOX sync.
    fn sync(&self, cancel: watch::Receiver<bool>) -> BoxFuture<'_, Result<(), String>>;
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct IdleConfig {
    pub refresh: Duration,
    pub debounce: Duration,
    pub unsupported_recheck: Duration,
    pub backoff: BackoffPolicy,
}

impl Default for IdleConfig {
    fn default() -> Self {
        Self {
            refresh: IDLE_REFRESH,
            debounce: SYNC_DEBOUNCE,
            unsupported_recheck: UNSUPPORTED_RECHECK,
            backoff: BackoffPolicy::default(),
        }
    }
}

/// Owns a running supervisor. Dropping it cancels the supervisor, which then
/// interrupts any IDLE read, closes its connection and clears its status.
pub(crate) struct IdleHandle {
    cancel: watch::Sender<bool>,
    task: Option<JoinHandle<()>>,
}

impl IdleHandle {
    pub fn spawn<B: IdleBackend>(
        account_id: i64,
        backend: Arc<B>,
        config: IdleConfig,
        registry: Arc<IdleStatusRegistry>,
    ) -> Self {
        let (cancel, cancelled) = watch::channel(false);
        let task = tokio::spawn(run_idle(account_id, backend, config, registry, cancelled));
        Self {
            cancel,
            task: Some(task),
        }
    }

    pub fn is_finished(&self) -> bool {
        self.task.as_ref().is_none_or(JoinHandle::is_finished)
    }

    /// Signal cancellation without waiting for an in-flight sync.
    pub fn cancel(&self) {
        let _ = self.cancel.send(true);
    }

    /// Wait for cleanup without holding the account sync lock.
    #[cfg(test)]
    pub async fn shutdown(mut self) {
        self.cancel();
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
}

impl Drop for IdleHandle {
    fn drop(&mut self) {
        self.cancel();
    }
}

pub(crate) async fn cancelled(cancel: &mut watch::Receiver<bool>) {
    // A dropped sender also means cancel.
    let _ = cancel.wait_for(|cancelled| *cancelled).await;
}

pub(crate) fn is_cancelled(cancel: &watch::Receiver<bool>) -> bool {
    *cancel.borrow() || cancel.has_changed().is_err()
}

/// Sleep for `delay`, returning `false` if cancelled first.
async fn sleep_or_cancel(delay: Duration, cancel: &mut watch::Receiver<bool>) -> bool {
    tokio::select! {
        () = tokio::time::sleep(delay) => true,
        () = cancelled(cancel) => false,
    }
}

async fn run_sync_loop<B: IdleBackend>(
    account_id: i64,
    backend: Arc<B>,
    mut debouncer: Debouncer,
    mut cancel: watch::Receiver<bool>,
) {
    loop {
        let wakes = tokio::select! {
            () = cancelled(&mut cancel) => break,
            wakes = debouncer.next() => match wakes {
                Some(wakes) => wakes,
                None => break,
            },
        };
        if is_cancelled(&cancel) {
            break;
        }
        tracing::debug!(account_id, wakes, "IDLE change; syncing INBOX");
        if let Err(error) = backend.sync(cancel.clone()).await {
            tracing::debug!(account_id, %error, "IDLE-triggered INBOX sync failed");
        }
    }
}

async fn run_blocking<B: IdleBackend, T: Send + 'static>(
    backend: &Arc<B>,
    call: impl FnOnce(&B) -> T + Send + 'static,
) -> Option<T> {
    let backend = backend.clone();
    tokio::task::spawn_blocking(move || call(&backend))
        .await
        .ok()
}

pub(crate) async fn run_idle<B: IdleBackend>(
    account_id: i64,
    backend: Arc<B>,
    config: IdleConfig,
    registry: Arc<IdleStatusRegistry>,
    mut cancel: watch::Receiver<bool>,
) {
    let (wake, wakes) = mpsc::channel(16);
    let sync_task = tokio::spawn(run_sync_loop(
        account_id,
        backend.clone(),
        Debouncer::new(wakes, config.debounce),
        cancel.clone(),
    ));
    let owner = next_owner();
    let mut backoff = Backoff::new(config.backoff);
    let mut lost_connection = false;

    'connect: while !is_cancelled(&cancel) {
        let connected = tokio::select! {
            result = backend.connect() => result,
            () = cancelled(&mut cancel) => break,
        };
        match connected {
            Ok(()) if lost_connection => {
                // Mail may have arrived while the connection was down.
                lost_connection = false;
                let _ = wake.try_send(());
            }
            Ok(()) => {}
            Err(ConnectError::Fatal(error)) => {
                tracing::debug!(account_id, %error, "IDLE supervisor stopping");
                break;
            }
            Err(ConnectError::Transient(error)) => {
                let delay = backoff.next_delay();
                registry.update(account_id, owner, |entry| {
                    entry.status = IdleStatus::Disconnected;
                    entry.reconnect_attempts = backoff.attempts();
                    entry.last_error = Some(error);
                });
                lost_connection = true;
                if !sleep_or_cancel(delay, &mut cancel).await {
                    break;
                }
                continue;
            }
        }

        loop {
            registry.set(account_id, owner, IdleStatus::Active);
            let refresh = config.refresh;
            let waiter = backend.clone();
            let mut round = tokio::task::spawn_blocking(move || waiter.wait(refresh));
            let result = tokio::select! {
                result = &mut round => result.unwrap_or_else(|error| Err(error.to_string())),
                () = cancelled(&mut cancel) => {
                    backend.interrupt();
                    let _ = round.await;
                    break 'connect;
                }
            };
            match result {
                Ok(IdleWait::Changed) => {
                    backoff.reset();
                    registry.update(account_id, owner, |entry| {
                        entry.status = IdleStatus::Supported;
                        entry.reconnect_attempts = 0;
                        entry.last_error = None;
                        entry.last_change_at = Some(chrono::Utc::now().to_rfc3339());
                    });
                    let _ = wake.try_send(());
                }
                Ok(IdleWait::TimedOut) => {
                    backoff.reset();
                    registry.set(account_id, owner, IdleStatus::Supported);
                }
                Ok(IdleWait::Unsupported) => {
                    backoff.reset();
                    registry.set(account_id, owner, IdleStatus::FallbackPolling);
                    run_blocking(&backend, |backend| backend.disconnect()).await;
                    if !sleep_or_cancel(config.unsupported_recheck, &mut cancel).await {
                        break 'connect;
                    }
                    continue 'connect;
                }
                Err(error) => {
                    tracing::debug!(account_id, %error, "IDLE connection lost");
                    backend.interrupt();
                    run_blocking(&backend, |backend| backend.disconnect()).await;
                    let delay = backoff.next_delay();
                    registry.update(account_id, owner, |entry| {
                        entry.status = IdleStatus::Disconnected;
                        entry.reconnect_attempts = backoff.attempts();
                        entry.last_error = Some(error);
                    });
                    lost_connection = true;
                    if !sleep_or_cancel(delay, &mut cancel).await {
                        break 'connect;
                    }
                    continue 'connect;
                }
            }
        }
    }

    backend.interrupt();
    run_blocking(&backend, |backend| backend.disconnect()).await;
    registry.remove(account_id, owner);
    drop(wake);
    let _ = sync_task.await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Write},
        net::{TcpListener, TcpStream},
        sync::atomic::{AtomicUsize, Ordering},
    };

    use crate::imap_session::{self, ImapState};

    #[test]
    fn retry_details_remain_visible_until_a_healthy_round() {
        let registry = IdleStatusRegistry::default();
        registry.update(1, 1, |entry| {
            entry.reconnect_attempts = 2;
            entry.last_error = Some("Connection lost".into());
        });
        registry.set(1, 1, IdleStatus::Active);
        let during_retry = registry.get(1).unwrap();
        assert_eq!(during_retry.reconnect_attempts, 2);
        assert_eq!(during_retry.last_error.as_deref(), Some("Connection lost"));
        registry.set(1, 1, IdleStatus::Supported);
        let healthy = registry.get(1).unwrap();
        assert_eq!(healthy.reconnect_attempts, 0);
        assert!(healthy.last_error.is_none());
    }

    #[test]
    fn backoff_steps_are_bounded() {
        let policy = BackoffPolicy::default();
        let steps: Vec<_> = (0..7)
            .map(|attempt| policy.delay(attempt).as_secs())
            .collect();
        assert_eq!(steps, [5, 15, 45, 120, 120, 120, 120]);
        assert_eq!(policy.delay(u32::MAX), Duration::from_secs(120));

        let mut backoff = Backoff::new(policy);
        assert_eq!(backoff.next_delay(), Duration::from_secs(5));
        assert_eq!(backoff.next_delay(), Duration::from_secs(15));
        assert_eq!(backoff.attempts(), 2);
        backoff.reset();
        assert_eq!(backoff.attempts(), 0);
        assert_eq!(backoff.next_delay(), Duration::from_secs(5));

        let flat = BackoffPolicy {
            base: Duration::from_secs(7),
            factor: 0,
            max: Duration::from_secs(60),
        };
        assert_eq!(flat.delay(u32::MAX), Duration::from_secs(7));
    }

    #[test]
    fn refresh_interval_is_below_the_rfc_limit() {
        const { assert!(IDLE_REFRESH.as_secs() <= 24 * 60) };
        assert_eq!(IdleConfig::default().refresh, IDLE_REFRESH);
    }

    #[tokio::test]
    async fn debouncer_fires_immediately_then_coalesces_bursts() {
        let (tx, rx) = mpsc::channel(64);
        let window = Duration::from_millis(300);
        let mut debouncer = Debouncer::new(rx, window);

        let started = std::time::Instant::now();
        tx.send(()).await.unwrap();
        assert_eq!(debouncer.next().await, Some(1));
        assert!(started.elapsed() < window, "leading edge must not wait");

        for _ in 0..10 {
            tx.send(()).await.unwrap();
        }
        let burst = std::time::Instant::now();
        assert_eq!(debouncer.next().await, Some(10));
        assert!(burst.elapsed() >= window - Duration::from_millis(20));

        drop(tx);
        assert_eq!(debouncer.next().await, None);
    }

    #[tokio::test]
    async fn cancellation_skips_a_queued_debounce_delay() {
        let (wake, wakes) = mpsc::channel(1);
        let (cancel, cancelled) = watch::channel(false);
        let mut debounce = Debouncer::new(wakes, Duration::from_secs(3600));
        debounce.last_fire = Some(Instant::now());
        wake.send(()).await.unwrap();
        let sync = tokio::spawn(run_sync_loop(
            1,
            Arc::new(GoneAccount(AtomicUsize::new(0))),
            debounce,
            cancelled,
        ));
        tokio::task::yield_now().await;
        cancel.send(true).unwrap();
        tokio::time::timeout(Duration::from_secs(1), sync)
            .await
            .unwrap()
            .unwrap();
    }

    #[test]
    fn status_serializes_in_snake_case() {
        let registry = IdleStatusRegistry::default();
        registry.set(4, 1, IdleStatus::FallbackPolling);
        let json = serde_json::to_value(registry.get(4).unwrap()).unwrap();
        assert_eq!(json["status"], "fallback_polling");
        assert_eq!(json["mailbox"], "INBOX");
        registry.remove(4, 1);
        assert!(registry.get(4).is_none());
    }

    /// What the mock server does when the client issues IDLE.
    #[derive(Clone, Copy)]
    enum OnIdle {
        /// Report one new message on the first IDLE, stay silent afterwards.
        ExistsOnce,
        ExistsBeforeContinuation,
        RejectedBeforeContinuation,
        MalformedNotification,
        FlagChangeDuringExamine,
        ValidityChangeDuringExamine,
        /// Never report anything.
        Silent,
    }

    struct MockServer {
        port: u16,
        idles: Arc<AtomicUsize>,
    }

    fn mock_imap(idle_capable: bool, on_idle: OnIdle) -> MockServer {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let idles = Arc::new(AtomicUsize::new(0));
        let counter = idles.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { return };
                let counter = counter.clone();
                std::thread::spawn(move || serve(stream, idle_capable, on_idle, &counter));
            }
        });
        MockServer { port, idles }
    }

    fn serve(mut stream: TcpStream, idle_capable: bool, on_idle: OnIdle, idles: &AtomicUsize) {
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let _ = write!(stream, "* OK mock ready\r\n");
        let capabilities = if idle_capable {
            "IMAP4rev1 IDLE"
        } else {
            "IMAP4rev1"
        };
        let mut exists = 2;
        let mut examined = false;
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => return,
                Ok(_) => {}
            }
            let Some((tag, command)) = line.trim_end().split_once(' ') else {
                return;
            };
            let command = command.to_ascii_uppercase();
            let reply = if command == "CAPABILITY" {
                format!("* CAPABILITY {capabilities}\r\n{tag} OK done\r\n")
            } else if command.starts_with("LOGIN") || command == "NOOP" {
                format!("{tag} OK done\r\n")
            } else if command.starts_with("EXAMINE") {
                if !examined && matches!(on_idle, OnIdle::FlagChangeDuringExamine) {
                    let _ = write!(stream, "* 1 FETCH (FLAGS (\\Seen))\r\n");
                }
                let validity = if examined && matches!(on_idle, OnIdle::ValidityChangeDuringExamine)
                {
                    2
                } else {
                    1
                };
                examined = true;
                format!(
                    "* {exists} EXISTS\r\n* OK [UIDVALIDITY {validity}] ok\r\n{tag} OK [READ-ONLY] done\r\n"
                )
            } else if command == "LOGOUT" {
                let _ = write!(stream, "* BYE bye\r\n{tag} OK done\r\n");
                return;
            } else if command == "IDLE" {
                if !idle_capable {
                    format!("{tag} BAD unknown command\r\n")
                } else {
                    let round = idles.fetch_add(1, Ordering::SeqCst);
                    if matches!(on_idle, OnIdle::RejectedBeforeContinuation) {
                        let _ = write!(stream, "* 2 EXISTS\r\n{tag} OK idle ended\r\n");
                        continue;
                    }
                    if matches!(on_idle, OnIdle::ExistsBeforeContinuation) {
                        exists += 1;
                        let _ = write!(stream, "* {exists} EXISTS\r\n");
                    }
                    let _ = write!(stream, "+ idling\r\n");
                    if matches!(on_idle, OnIdle::MalformedNotification) {
                        let _ = write!(stream, "* invalid notification\r\n");
                    }
                    if round == 0 && matches!(on_idle, OnIdle::ExistsOnce) {
                        std::thread::sleep(Duration::from_millis(50));
                        exists += 1;
                        let _ = write!(stream, "* {exists} EXISTS\r\n");
                    }
                    let mut done = String::new();
                    match reader.read_line(&mut done) {
                        Ok(n) if n > 0 && done.trim_end() == "DONE" => {
                            format!("{tag} OK idle done\r\n")
                        }
                        _ => return,
                    }
                }
            } else {
                format!("{tag} BAD unknown command\r\n")
            };
            if stream.write_all(reply.as_bytes()).is_err() {
                return;
            }
        }
    }

    /// Talks to a loopback mock server through the real IMAP session code and
    /// reports syncs on a channel.
    struct LoopbackBackend {
        port: u16,
        imap: Arc<ImapState>,
        known_mailbox: Mutex<imap_session::IdleMailboxState>,
        synced: mpsc::UnboundedSender<()>,
        connects: AtomicUsize,
    }

    const ACCOUNT: i64 = 1;

    impl LoopbackBackend {
        fn new(port: u16) -> (Arc<Self>, mpsc::UnboundedReceiver<()>) {
            let (synced, syncs) = mpsc::unbounded_channel();
            let backend = Arc::new(Self {
                port,
                imap: Arc::new(ImapState::new()),
                known_mailbox: Mutex::new(None),
                synced,
                connects: AtomicUsize::new(0),
            });
            (backend, syncs)
        }
    }

    impl IdleBackend for LoopbackBackend {
        fn connect(&self) -> BoxFuture<'_, Result<(), ConnectError>> {
            Box::pin(async move {
                self.connects.fetch_add(1, Ordering::SeqCst);
                let (imap, port) = (self.imap.clone(), self.port);
                tokio::task::spawn_blocking(move || {
                    imap_session::connect_and_login(
                        &imap,
                        ACCOUNT,
                        "user",
                        "secret",
                        "127.0.0.1",
                        port,
                        "NONE",
                    )
                })
                .await
                .unwrap()
                .map_err(ConnectError::Transient)
            })
        }

        fn wait(&self, refresh: Duration) -> Result<IdleWait, String> {
            let mut known = self.known_mailbox.lock().unwrap();
            imap_session::idle_wait(&self.imap, ACCOUNT, "INBOX", refresh, &mut known)
        }

        fn interrupt(&self) {
            imap_session::interrupt(&self.imap, ACCOUNT);
        }

        fn disconnect(&self) {
            imap_session::disconnect(&self.imap, ACCOUNT);
        }

        fn sync(&self, _: watch::Receiver<bool>) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async move {
                let _ = self.synced.send(());
                Ok(())
            })
        }
    }

    fn fast_config() -> IdleConfig {
        IdleConfig {
            refresh: Duration::from_secs(30),
            debounce: Duration::from_millis(50),
            unsupported_recheck: Duration::from_secs(3600),
            backoff: BackoffPolicy {
                base: Duration::from_millis(20),
                factor: 3,
                max: Duration::from_millis(100),
            },
        }
    }

    async fn wait_for_status(
        registry: &IdleStatusRegistry,
        status: IdleStatus,
    ) -> IdleStatusSnapshot {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(snapshot) = registry.get(ACCOUNT) {
                    if snapshot.status == status {
                        return snapshot;
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("status never became {status:?}"))
    }

    #[test]
    fn idle_round_reports_exists_as_a_change() {
        let server = mock_imap(true, OnIdle::ExistsOnce);
        let imap = Arc::new(ImapState::new());
        imap_session::connect_and_login(&imap, 7, "u", "p", "127.0.0.1", server.port, "NONE")
            .unwrap();
        let mut known = None;
        let outcome =
            imap_session::idle_wait(&imap, 7, "INBOX", Duration::from_secs(10), &mut known);
        assert_eq!(outcome, Ok(IdleWait::Changed));
        assert_eq!(known, Some((Some(1), 3)));
        // The next round sees the same count and times out quietly.
        let outcome =
            imap_session::idle_wait(&imap, 7, "INBOX", Duration::from_millis(200), &mut known);
        assert_eq!(outcome, Ok(IdleWait::TimedOut));
        assert_eq!(server.idles.load(Ordering::SeqCst), 2);
        imap_session::disconnect(&imap, 7);
    }

    #[test]
    fn idle_reports_uidvalidity_change_with_an_unchanged_message_count() {
        let server = mock_imap(true, OnIdle::ValidityChangeDuringExamine);
        let imap = Arc::new(ImapState::new());
        imap_session::connect_and_login(&imap, 7, "u", "p", "127.0.0.1", server.port, "NONE")
            .unwrap();
        let mut known = None;
        let refresh = Duration::from_millis(100);
        assert_eq!(
            imap_session::idle_wait(&imap, 7, "Projects", refresh, &mut known),
            Ok(IdleWait::TimedOut)
        );
        assert_eq!(known, Some((Some(1), 2)));
        assert_eq!(
            imap_session::idle_wait(&imap, 7, "Projects", refresh, &mut known),
            Ok(IdleWait::Changed)
        );
        assert_eq!(known, Some((Some(2), 2)));
        assert_eq!(server.idles.load(Ordering::SeqCst), 1);
        imap_session::disconnect(&imap, 7);
    }

    #[test]
    fn idle_handles_untagged_responses_before_the_continuation() {
        for (behavior, expected) in [
            (OnIdle::ExistsBeforeContinuation, Ok(IdleWait::Changed)),
            (
                OnIdle::RejectedBeforeContinuation,
                Err("IMAP IDLE ended before its continuation".to_owned()),
            ),
        ] {
            let server = mock_imap(true, behavior);
            let imap = Arc::new(ImapState::new());
            imap_session::connect_and_login(&imap, 7, "u", "p", "127.0.0.1", server.port, "NONE")
                .unwrap();
            let outcome =
                imap_session::idle_wait(&imap, 7, "INBOX", Duration::from_millis(200), &mut None);
            match expected {
                Ok(change) => assert_eq!(outcome, Ok(change)),
                Err(message) => assert!(outcome.unwrap_err().contains(&message)),
            }
            imap_session::disconnect(&imap, 7);
        }
    }

    #[test]
    fn idle_returns_an_error_for_a_malformed_notification() {
        let server = mock_imap(true, OnIdle::MalformedNotification);
        let imap = Arc::new(ImapState::new());
        imap_session::connect_and_login(&imap, 7, "u", "p", "127.0.0.1", server.port, "NONE")
            .unwrap();
        assert!(
            imap_session::idle_wait(&imap, 7, "INBOX", Duration::from_secs(1), &mut None).is_err()
        );
        imap_session::disconnect(&imap, 7);
    }

    #[test]
    fn idle_round_without_capability_is_unsupported() {
        let server = mock_imap(false, OnIdle::Silent);
        let imap = Arc::new(ImapState::new());
        imap_session::connect_and_login(&imap, 8, "u", "p", "127.0.0.1", server.port, "NONE")
            .unwrap();
        let mut known = None;
        let outcome =
            imap_session::idle_wait(&imap, 8, "INBOX", Duration::from_secs(10), &mut known);
        assert_eq!(outcome, Ok(IdleWait::Unsupported));
        assert_eq!(server.idles.load(Ordering::SeqCst), 0);
        imap_session::disconnect(&imap, 8);
    }

    #[test]
    fn change_between_rounds_is_not_missed() {
        let server = mock_imap(true, OnIdle::Silent);
        let imap = Arc::new(ImapState::new());
        imap_session::connect_and_login(&imap, 9, "u", "p", "127.0.0.1", server.port, "NONE")
            .unwrap();
        let mut known = Some((Some(1), 1));
        let outcome =
            imap_session::idle_wait(&imap, 9, "INBOX", Duration::from_secs(10), &mut known);
        assert_eq!(outcome, Ok(IdleWait::Changed));
        assert_eq!(known, Some((Some(1), 2)));
        assert_eq!(server.idles.load(Ordering::SeqCst), 0);
        imap_session::disconnect(&imap, 9);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn flag_changes_during_examine_trigger_sync_without_a_count_change() {
        let server = mock_imap(true, OnIdle::FlagChangeDuringExamine);
        let (backend, mut syncs) = LoopbackBackend::new(server.port);
        let handle = IdleHandle::spawn(
            ACCOUNT,
            backend,
            fast_config(),
            Arc::new(IdleStatusRegistry::default()),
        );
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(3), syncs.recv())
                .await
                .unwrap(),
            Some(())
        );
        handle.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn untagged_exists_wakes_idle_and_triggers_sync() {
        let server = mock_imap(true, OnIdle::ExistsOnce);
        let (backend, mut syncs) = LoopbackBackend::new(server.port);
        let registry = Arc::new(IdleStatusRegistry::default());
        let handle = IdleHandle::spawn(ACCOUNT, backend.clone(), fast_config(), registry.clone());

        tokio::time::timeout(Duration::from_secs(5), syncs.recv())
            .await
            .expect("EXISTS must trigger a sync")
            .unwrap();
        // IDLE resumes after the change.
        let snapshot = wait_for_status(&registry, IdleStatus::Active).await;
        assert!(snapshot.last_change_at.is_some());
        tokio::time::timeout(Duration::from_secs(5), async {
            while server.idles.load(Ordering::SeqCst) < 2 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("client must re-enter IDLE");

        tokio::time::timeout(Duration::from_secs(5), handle.shutdown())
            .await
            .expect("shutdown must not hang");
        assert!(registry.get(ACCOUNT).is_none());
        assert_eq!(backend.connects.load(Ordering::SeqCst), 1);
        assert!(syncs.try_recv().is_err(), "one change, one sync");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn quiet_idle_renewals_keep_the_authenticated_connection() {
        let server = mock_imap(true, OnIdle::Silent);
        let (backend, mut syncs) = LoopbackBackend::new(server.port);
        let config = IdleConfig {
            refresh: Duration::from_millis(100),
            ..fast_config()
        };
        let handle = IdleHandle::spawn(
            ACCOUNT,
            backend.clone(),
            config,
            Arc::new(IdleStatusRegistry::default()),
        );

        tokio::time::timeout(Duration::from_secs(5), async {
            while server.idles.load(Ordering::SeqCst) < 4 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("IDLE must renew on the same socket");
        handle.shutdown().await;
        assert_eq!(backend.connects.load(Ordering::SeqCst), 1);
        assert!(syncs.try_recv().is_err());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn server_without_idle_falls_back_to_polling() {
        let server = mock_imap(false, OnIdle::Silent);
        let (backend, mut syncs) = LoopbackBackend::new(server.port);
        let registry = Arc::new(IdleStatusRegistry::default());
        let handle = IdleHandle::spawn(ACCOUNT, backend.clone(), fast_config(), registry.clone());

        let snapshot = wait_for_status(&registry, IdleStatus::FallbackPolling).await;
        assert_eq!(snapshot.last_error, None);
        assert_eq!(server.idles.load(Ordering::SeqCst), 0);
        // The fallback connection is closed while the account polls.
        assert!(!imap_session::has_session(&backend.imap, ACCOUNT));

        tokio::time::timeout(Duration::from_secs(5), handle.shutdown())
            .await
            .expect("shutdown must not hang");
        assert!(syncs.try_recv().is_err());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn cancellation_ends_a_blocked_idle_wait() {
        let server = mock_imap(true, OnIdle::Silent);
        let (backend, _syncs) = LoopbackBackend::new(server.port);
        let registry = Arc::new(IdleStatusRegistry::default());
        let config = IdleConfig {
            refresh: Duration::from_secs(600),
            ..fast_config()
        };
        let handle = IdleHandle::spawn(ACCOUNT, backend.clone(), config, registry.clone());
        wait_for_status(&registry, IdleStatus::Active).await;
        tokio::time::timeout(Duration::from_secs(5), async {
            while server.idles.load(Ordering::SeqCst) < 1 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        let started = std::time::Instant::now();
        tokio::time::timeout(Duration::from_secs(5), handle.shutdown())
            .await
            .expect("cancel must interrupt the blocked IDLE read");
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(registry.get(ACCOUNT).is_none());
        assert!(!imap_session::has_session(&backend.imap, ACCOUNT));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dropping_the_handle_cancels_the_supervisor() {
        let server = mock_imap(true, OnIdle::Silent);
        let (backend, _syncs) = LoopbackBackend::new(server.port);
        let registry = Arc::new(IdleStatusRegistry::default());
        let handle = IdleHandle::spawn(ACCOUNT, backend.clone(), fast_config(), registry.clone());
        wait_for_status(&registry, IdleStatus::Active).await;
        drop(handle);
        tokio::time::timeout(Duration::from_secs(5), async {
            while registry.get(ACCOUNT).is_some() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("dropped handle must stop the IDLE task");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn unreachable_server_backs_off_and_reconnects() {
        // Reserve a port, then close it so connects are refused.
        let port = {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.local_addr().unwrap().port()
        };
        let (backend, _syncs) = LoopbackBackend::new(port);
        let registry = Arc::new(IdleStatusRegistry::default());
        let handle = IdleHandle::spawn(ACCOUNT, backend.clone(), fast_config(), registry.clone());

        let snapshot = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(snapshot) = registry.get(ACCOUNT) {
                    if snapshot.reconnect_attempts >= 3 {
                        return snapshot;
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("supervisor must keep retrying");
        assert_eq!(snapshot.status, IdleStatus::Disconnected);
        assert!(snapshot.last_error.is_some());
        assert!(backend.connects.load(Ordering::SeqCst) >= 3);

        tokio::time::timeout(Duration::from_secs(5), handle.shutdown())
            .await
            .expect("shutdown during backoff must not hang");
        assert!(registry.get(ACCOUNT).is_none());
    }

    /// Never connects; counts calls so the test can see the supervisor stop.
    struct GoneAccount(AtomicUsize);

    impl IdleBackend for GoneAccount {
        fn connect(&self) -> BoxFuture<'_, Result<(), ConnectError>> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Err(ConnectError::Fatal("Account does not exist".into())) })
        }
        fn wait(&self, _: Duration) -> Result<IdleWait, String> {
            unreachable!()
        }
        fn interrupt(&self) {}
        fn disconnect(&self) {}
        fn sync(&self, _: watch::Receiver<bool>) -> BoxFuture<'_, Result<(), String>> {
            unreachable!()
        }
    }

    /// Never connects; `disconnect` blocks until the test releases it, so a
    /// cancelled supervisor can be held inside its cleanup.
    struct Unreachable {
        error: &'static str,
        release: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
    }

    impl IdleBackend for Unreachable {
        fn connect(&self) -> BoxFuture<'_, Result<(), ConnectError>> {
            Box::pin(async { Err(ConnectError::Transient(self.error.into())) })
        }
        fn wait(&self, _: Duration) -> Result<IdleWait, String> {
            unreachable!()
        }
        fn interrupt(&self) {}
        fn disconnect(&self) {
            if let Some(release) = self.release.lock().unwrap().take() {
                let _ = release.recv();
            }
        }
        fn sync(&self, _: watch::Receiver<bool>) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_stopping_supervisor_keeps_its_replacements_status() {
        let registry = Arc::new(IdleStatusRegistry::default());
        let config = IdleConfig {
            backoff: BackoffPolicy {
                base: Duration::from_secs(3600),
                factor: 1,
                max: Duration::from_secs(3600),
            },
            ..fast_config()
        };
        let (release, released) = std::sync::mpsc::channel();
        let old = IdleHandle::spawn(
            ACCOUNT,
            Arc::new(Unreachable {
                error: "old",
                release: Mutex::new(Some(released)),
            }),
            config,
            registry.clone(),
        );
        wait_for_status(&registry, IdleStatus::Disconnected).await;
        // The worker is replaced while the old supervisor is still closing.
        old.cancel();
        let new = IdleHandle::spawn(
            ACCOUNT,
            Arc::new(Unreachable {
                error: "new",
                release: Mutex::new(None),
            }),
            config,
            registry.clone(),
        );
        tokio::time::timeout(Duration::from_secs(5), async {
            while registry
                .get(ACCOUNT)
                .and_then(|snapshot| snapshot.last_error)
                .as_deref()
                != Some("new")
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("replacement must report its status");

        release.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(5), old.shutdown())
            .await
            .unwrap();
        let snapshot = registry
            .get(ACCOUNT)
            .expect("replacement status was erased");
        assert_eq!(snapshot.last_error.as_deref(), Some("new"));

        tokio::time::timeout(Duration::from_secs(5), new.shutdown())
            .await
            .unwrap();
        assert!(registry.get(ACCOUNT).is_none());
    }

    #[tokio::test]
    async fn deleted_account_stops_the_supervisor() {
        let backend = Arc::new(GoneAccount(AtomicUsize::new(0)));
        let registry = Arc::new(IdleStatusRegistry::default());
        let handle = IdleHandle::spawn(ACCOUNT, backend.clone(), fast_config(), registry.clone());
        tokio::time::timeout(Duration::from_secs(5), async {
            while !handle.is_finished() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(backend.0.load(Ordering::SeqCst), 1);
        assert!(registry.get(ACCOUNT).is_none());
    }
}
