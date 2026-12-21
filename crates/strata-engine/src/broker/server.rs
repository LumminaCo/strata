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
        let mut physical = self.checkout(&pool, &p, secret).await?;
        let mut disconnected = false;
        let outcome: Result<()> = async {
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
                    result = physical.run(&p, op) => result,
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
                physical.reusable = physical.db.set_schema(&schema).await.is_ok();
            }
            Ok(())
        }
        .await;
        if outcome.is_ok()
            && !disconnected
            && physical.reusable
            && physical.db.reset_session().await.is_ok()
        {
            physical.last_used = Instant::now();
            pool.idle.lock().await.push(physical);
        } else {
            physical.db.close().await;
        }
        outcome
    }
}

impl Physical {
    async fn run(&mut self, p: &Profile, op: Op) -> Reply {
        let conn = &mut *self.db;
        match op {
            Op::Begin => encode(conn.begin().await?),
            Op::Finish(true) => encode(conn.commit().await?),
            Op::Finish(false) => encode(conn.rollback().await?),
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
                let mut stream = conn.execute(&sql, token.clone()).await?;
                let mut events = Vec::new();
                let mut rows = 0;
                let mut bytes = 0;
                while let Some(event) = stream.next().await {
                    let event = event?;
                    if matches!(event, ExecEvent::Row(_)) {
                        rows += 1;
                    }
                    let value = encode(event)?;
                    bytes += value.to_string().len() + 1;
                    if bytes > MAX_FRAME - 1024 {
                        return Err(CoreError::config(
                            "Broker result exceeds 64 MiB. Narrow the query or use an independent session",
                        ));
                    }
                    events.push(value);
                    if rows >= cap.clamp(1, 200_000) {
                        token.cancel();
                        let _ = timeout(Duration::from_secs(2), conn.cancel_handle()()).await;
                        self.reusable = false;
                        break;
                    }
                }
                Ok(serde_json::Value::Array(events))
            }
        }
    }
}
