use super::{
    Op, Reply, Settings,
    transport::{MAX_FRAME, receive, send},
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};
use strata_core::{
    CoreError, DbConnection, DbKind, Driver, ExecEvent, Profile, Result, Secret, SessionMode,
};
use strata_driver_mssql::SqlServer;
use strata_driver_oracle::Oracle;
use strata_driver_postgres::Postgres;
use strata_sql::{Dialect, StmtClass, classify};
use tokio::{
    net::TcpStream,
    sync::{Mutex, Semaphore},
    time::timeout,
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

#[derive(Default)]
pub(super) struct Broker {
    pools: Mutex<HashMap<Uuid, Arc<Pool>>>,
    oracle: Oracle,
}

// The first frame is either a profile ID to evict or a checkout request.
#[derive(Deserialize)]
#[serde(untagged)]
enum Request {
    Release(Uuid),
    Checkout(Box<(Profile, String, Settings, Op)>),
}

struct Pool {
    capacity: usize,
    permits: Semaphore,
    idle: Mutex<Vec<Physical>>,
}
struct Physical {
    db: Box<dyn DbConnection>,
    target: serde_json::Value,
    secret: Secret,
    last_used: Instant,
    reusable: bool,
}

pub(super) fn encode(value: impl Serialize) -> Reply {
    serde_json::to_value(value).map_err(|_| CoreError::config("Could not encode broker response"))
}

async fn close_all(conns: Vec<Physical>) {
    for mut conn in conns {
        conn.db.close().await;
    }
}

impl Broker {
    pub(super) async fn sweep(&self) {
        let mut evicted = Vec::new();
        self.pools.lock().await.retain(|_, pool| {
            if let Ok(mut idle) = pool.idle.try_lock() {
                let mut kept = Vec::with_capacity(idle.len());
                for conn in idle.drain(..) {
                    if conn.last_used.elapsed() < Duration::from_secs(60) {
                        kept.push(conn);
                    } else {
                        evicted.push(conn);
                    }
                }
                *idle = kept;
                !idle.is_empty() || Arc::strong_count(pool) > 1
            } else {
                true
            }
        });
        close_all(evicted).await;
    }

    async fn pool(&self, p: &Profile) -> Result<Arc<Pool>> {
        p.validate()?;
        let capacity = match p.options.session_mode {
            SessionMode::Independent => {
                return Err(CoreError::config("Independent profiles bypass the broker"));
            }
            SessionMode::Shared => 1,
            SessionMode::Pool => usize::from(p.options.pool_size.unwrap_or(1)),
        };
        let mut pools = self.pools.lock().await;
        if let Some(pool) = pools.get(&p.id) {
            if pool.capacity == capacity {
                return Ok(pool.clone());
            }
            if Arc::strong_count(pool) > 1 {
                return Err(CoreError::config(
                    "Finish active work before changing the session limit",
                ));
            }
        }
        let pool = Arc::new(Pool {
            capacity,
            permits: Semaphore::new(capacity),
            idle: Mutex::default(),
        });
        pools.insert(p.id, pool.clone());
        Ok(pool)
    }

    async fn checkout(&self, pool: &Pool, p: &Profile, secret: Secret) -> Result<Physical> {
        // Different databases, credentials or driver options must never share a login.
        let target = encode((
            p.kind,
            &p.host,
            p.port,
            &p.database,
            &p.user,
            &p.tls,
            &p.options,
        ))?;
        let mut evicted = Vec::new();
        let reused = {
            let mut idle = pool.idle.lock().await;
            let mut kept = Vec::with_capacity(idle.len());
            for conn in idle.drain(..) {
                if !conn.db.is_closed() && conn.last_used.elapsed() < Duration::from_secs(60) {
                    kept.push(conn);
                } else {
                    evicted.push(conn);
                }
            }
            *idle = kept;
            if let Some(i) = idle
                .iter()
                .position(|c| c.target == target && c.secret.expose() == secret.expose())
            {
                Some(idle.swap_remove(i))
            } else {
                // Replace an idle connection before opening a different target in its slot.
                if let Some(replaced) = idle.pop() {
                    evicted.push(replaced);
                }
                None
            }
        };
        close_all(evicted).await;
        if let Some(reused) = reused {
            return Ok(reused);
        }
        let driver: &dyn Driver = match p.kind {
            DbKind::Postgres => &Postgres,
            DbKind::SqlServer => &SqlServer,
            DbKind::Oracle => &self.oracle,
        };
        let db = driver.connect(p, &secret).await?;
        Ok(Physical {
            db,
            target,
            secret,
            last_used: Instant::now(),
            reusable: true,
        })
    }

    pub(super) async fn handle(&self, mut io: TcpStream) -> Result<()> {
        let request = timeout(Duration::from_secs(5), receive(&mut io))
            .await
            .map_err(|_| CoreError::Timeout)??;
        let (p, password, settings, op) = match request {
            Request::Release(id) => {
                let pool = self.pools.lock().await.get(&id).cloned();
                if let Some(pool) = pool {
                    let evicted: Vec<_> = pool.idle.lock().await.drain(..).collect();
                    close_all(evicted).await;
                }
                return send(&mut io, &encode(())).await;
            }
            Request::Checkout(params) => *params,
        };
        let secret = Secret::new(password);
        let result = self.serve(&mut io, p, secret, settings, op).await;
        if let Err(error) = result {
            send(&mut io, &Reply::Err(error)).await?;
        }
        Ok(())
    }

    async fn serve(
        &self,
        io: &mut TcpStream,
        p: Profile,
        secret: Secret,
        settings: Settings,
        mut op: Op,
    ) -> Result<()> {
        let pool = self.pool(&p).await?;
        let wait = if settings.timeout == 0 {
            30_000
        } else {
            settings.timeout.min(30_000)
        };
        // This protocol never pipelines. EOF while queued removes just this waiter.
        let mut byte = [0];
        let _permit = tokio::select! {
            biased;
            _ = io.peek(&mut byte) => return Ok(()),
            permit = timeout(Duration::from_millis(wait.into()), pool.permits.acquire()) =>
                permit.map_err(|_| CoreError::Timeout)?.map_err(|_| CoreError::Cancelled)?,
        };
        let mut physical = tokio::select! {
            biased;
            _ = io.peek(&mut byte) => return Ok(()),
            physical = self.checkout(&pool, &p, secret) => physical?,
        };
        let mut disconnected = false;
        let setup_timeout = if settings.timeout > 0 {
            Duration::from_millis(u64::from(settings.timeout).max(5_000))
        } else {
            Duration::from_secs(10)
        };
        let outcome: Result<()> = async {
            let restore_schema = tokio::select! {
                biased;
                _ = io.peek(&mut byte) => {
                    disconnected = true;
                    physical.reusable = false;
                    return Ok(());
                }
                setup = timeout(setup_timeout, async {
                    let conn = &mut *physical.db;
                    conn.set_read_only(p.read_only).await?;
                    conn.set_statement_timeout(settings.timeout).await?;
                    let restore_schema = if p.kind == DbKind::Oracle && settings.schema.is_some() {
                        conn.server_info().await?.schema
                    } else {
                        None
                    };
                    if let Some(schema) = &settings.schema {
                        conn.set_schema(schema).await?;
                    }
                    if settings.output {
                        conn.set_dbms_output(true).await?;
                        physical.reusable = false;
                    }
                    if settings.explain {
                        conn.set_explain(true).await?;
                        physical.reusable = false;
                    }
                    Ok::<_, CoreError>(restore_schema)
                }) => {
                    match setup {
                        Ok(result) => result?,
                        Err(_) => {
                            physical.reusable = false;
                            return Err(CoreError::Timeout);
                        }
                    }
                }
            };
            let mut transaction = false;
            loop {
                let begin = matches!(op, Op::Begin);
                let finish = matches!(op, Op::Finish(_));
                if (begin && transaction) || (finish && !transaction) {
                    return Err(CoreError::config("Unexpected transaction boundary"));
                }
                let cancel = physical.db.cancel_handle();
                let result = tokio::select! {
                    biased;
                    _ = io.peek(&mut byte) => {
                        let _ = timeout(Duration::from_secs(2), cancel()).await;
                        disconnected = true;
                        physical.reusable = false;
                        return Ok(());
                    },
                    result = physical.run(&p, op, settings.timeout) => result,
                };
                if result.is_err() {
                    physical.reusable = false;
                }
                if begin && result.is_ok() {
                    transaction = true;
                }
                if finish {
                    transaction = false;
                }
                send(io, &result).await?;
                if !transaction {
                    break;
                }
                // The permit stays with this socket until commit, rollback or EOF.
                // Dropping a disconnected transaction drops the underlying DB session.
                op = receive(io).await?;
            }
            if physical.reusable
                && let Some(schema) = restore_schema
            {
                physical.reusable =
                    timeout(Duration::from_secs(3), physical.db.set_schema(&schema))
                        .await
                        .is_ok_and(|r| r.is_ok());
            }
            Ok(())
        }
        .await;
        if outcome.is_ok()
            && !disconnected
            && physical.reusable
            && timeout(Duration::from_secs(3), physical.db.reset_session())
                .await
                .is_ok_and(|r| r.is_ok())
        {
            physical.last_used = Instant::now();
            pool.idle.lock().await.push(physical);
        } else {
            let _ = timeout(Duration::from_secs(3), physical.db.close()).await;
        }
        outcome
    }
}

impl Physical {
    async fn run(&mut self, p: &Profile, op: Op, timeout_ms: u32) -> Reply {
        let conn = &mut *self.db;
        match op {
            Op::Begin => encode(conn.begin().await?),
            Op::Finish(true) => encode(conn.commit().await?),
            Op::Finish(false) => match timeout(Duration::from_secs(3), conn.rollback()).await {
                Ok(result) => encode(result?),
                Err(_) => {
                    self.reusable = false;
                    Err(CoreError::Timeout)
                }
            },
            Op::Ping => encode(conn.ping().await?),
            Op::Info => encode(conn.server_info().await?),
            Op::Path => encode(conn.resolution_path().await?),
            Op::Explain(on) => {
                self.reusable = false;
                encode(conn.set_explain(on).await?)
            }
            Op::Output(on) => {
                self.reusable = false;
                encode(conn.set_dbms_output(on).await?)
            }
            Op::Catalog(request) => request.run(&*conn.catalog(&p.database)?).await,
            Op::Execute(sql, cap) => {
                let dialect = match p.kind {
                    DbKind::Postgres => Dialect::Postgres,
                    DbKind::Oracle => Dialect::Oracle,
                    DbKind::SqlServer => Dialect::SqlServer,
                };
                let class = classify(&sql, dialect);
                if matches!(class, StmtClass::Session | StmtClass::TxControl) {
                    return Err(CoreError::config(
                        "Use Strata schema and transaction controls or an independent session",
                    ));
                }
                if p.read_only && class != StmtClass::Read {
                    return Err(CoreError::ReadOnlyViolation {
                        reason: "Only reads are allowed".into(),
                    });
                }
                if p.kind != DbKind::Postgres
                    && (class != StmtClass::Read || !strata_sql::agent_read_allowed(&sql, dialect))
                {
                    self.reusable = false;
                }
                // Detach a bounded result from the physical session. A tab can
                // fetch its remaining pages after another client has used it.
                let token = CancellationToken::new();
                let deadline = (timeout_ms > 0).then(|| {
                    tokio::time::Instant::now() + Duration::from_millis(u64::from(timeout_ms))
                });
                let sleep = async {
                    match deadline {
                        Some(at) => tokio::time::sleep_until(at).await,
                        None => std::future::pending::<()>().await,
                    }
                };
                tokio::pin!(sleep);
                let mut stream = tokio::select! {
                    biased;
                    () = &mut sleep => {
                        token.cancel();
                        self.reusable = false;
                        return Err(CoreError::Timeout);
                    }
                    stream = conn.execute(&sql, token.clone()) => stream?,
                };
                let mut events = Vec::new();
                let mut rows = 0;
                let mut bytes = 0;
                loop {
                    let next = tokio::select! {
                        biased;
                        () = &mut sleep => {
                            token.cancel();
                            let cancel = conn.cancel_handle();
                            let _ = timeout(Duration::from_secs(2), async {
                                let _ = cancel().await;
                                while stream.next().await.is_some() {}
                            })
                            .await;
                            self.reusable = false;
                            return Err(CoreError::Timeout);
                        }
                        item = stream.next() => item,
                    };
                    let Some(event) = next else {
                        break;
                    };
                    let event = event?;
                    if matches!(event, ExecEvent::Row(_)) {
                        rows += 1;
                    }
                    let value = encode(event)?;
                    bytes += value.to_string().len() + 1;
                    if bytes > MAX_FRAME - 1024 {
                        token.cancel();
                        let cancel = conn.cancel_handle();
                        let _ = timeout(Duration::from_secs(2), async {
                            let _ = cancel().await;
                            while stream.next().await.is_some() {}
                        })
                        .await;
                        self.reusable = false;
                        return Err(CoreError::config(
                            "Broker result exceeds 64 MiB. Narrow the query or use an independent session",
                        ));
                    }
                    events.push(value);
                    if rows >= cap.clamp(1, 200_000) {
                        token.cancel();
                        let cancel = conn.cancel_handle();
                        let _ = timeout(Duration::from_secs(2), async {
                            let _ = cancel().await;
                            while stream.next().await.is_some() {}
                        })
                        .await;
                        self.reusable = false;
                        break;
                    }
                }
                Ok(serde_json::Value::Array(events))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use futures_util::stream;
    use strata_core::{
        AgentAccess, CancelHandle, DriverOptions, Environment, ExecStream, ServerInfo, Tls,
        async_trait,
    };

    use super::*;

    struct HungConn {
        cancelled: Arc<AtomicBool>,
    }

    #[async_trait]
    impl DbConnection for HungConn {
        async fn execute(&mut self, _sql: &str, cancel: CancellationToken) -> Result<ExecStream> {
            Ok(Box::pin(stream::unfold(cancel, |token| async move {
                token.cancelled().await;
                None
            })))
        }

        fn cancel_handle(&self) -> CancelHandle {
            let cancelled = Arc::clone(&self.cancelled);
            Arc::new(move || {
                let cancelled = Arc::clone(&cancelled);
                Box::pin(async move {
                    cancelled.store(true, Ordering::SeqCst);
                    Ok(())
                })
            })
        }

        async fn set_read_only(&mut self, _on: bool) -> Result<()> {
            Ok(())
        }
        async fn set_statement_timeout(&mut self, _milliseconds: u32) -> Result<()> {
            Ok(())
        }
        async fn begin(&mut self) -> Result<()> {
            Ok(())
        }
        async fn commit(&mut self) -> Result<()> {
            Ok(())
        }
        async fn rollback(&mut self) -> Result<()> {
            std::future::pending::<()>().await;
            Ok(())
        }
        async fn server_info(&mut self) -> Result<ServerInfo> {
            Ok(ServerInfo {
                version: "Hung".into(),
                database: "db".into(),
                schema: Some("public".into()),
                user: "user".into(),
            })
        }
        async fn ping(&mut self) -> Result<()> {
            Ok(())
        }
        fn is_closed(&self) -> bool {
            false
        }
    }

    fn test_profile() -> Profile {
        Profile {
            id: Uuid::now_v7(),
            name: "shared".into(),
            kind: DbKind::Postgres,
            env: Environment::Dev,
            color: None,
            folder: None,
            host: "localhost".into(),
            port: 5432,
            database: "db".into(),
            user: "user".into(),
            secret: "env:UNUSED".into(),
            read_only: true,
            agent_access: AgentAccess::Read,
            allow_agent_ddl: false,
            tls: Tls::default(),
            options: DriverOptions {
                session_mode: SessionMode::Shared,
                ..DriverOptions::default()
            },
        }
    }

    #[tokio::test]
    async fn physical_execute_enforces_timeout_and_marks_unreusable() {
        let cancelled = Arc::new(AtomicBool::new(false));
        let mut physical = Physical {
            db: Box::new(HungConn {
                cancelled: Arc::clone(&cancelled),
            }),
            target: serde_json::Value::Null,
            secret: Secret::new("s".into()),
            last_used: Instant::now(),
            reusable: true,
        };
        let started = Instant::now();
        let result = physical
            .run(&test_profile(), Op::Execute("SELECT 1".into(), 10), 80)
            .await;
        assert!(matches!(result, Err(CoreError::Timeout)), "{result:?}");
        assert!(started.elapsed() < Duration::from_secs(1));
        assert!(cancelled.load(Ordering::SeqCst));
        assert!(!physical.reusable);
    }
}
