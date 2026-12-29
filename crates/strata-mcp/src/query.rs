use std::{
    sync::Arc,
    time::{Duration, Instant},
};

use serde_json::{Value, json};
use strata_core::{AgentAccess, CoreError, DbKind, Environment, Limits, Profile, Secret};
use strata_engine::{Engine, WireCell};
use strata_sql::{Dialect, StmtClass, strict_statement};
use tokio_util::sync::CancellationToken;

use crate::{Arguments, Failure, ToolResult};

const CANCEL_GRACE: Duration = Duration::from_millis(1_500);
const CLEANUP_TIMEOUT: Duration = Duration::from_secs(2);

pub(crate) async fn execute(
    engine: &Engine,
    profile: Profile,
    args: &Arguments,
    tool: &str,
    secret: &Secret,
    cancelled: &CancellationToken,
) -> Result<ToolResult, Failure> {
    let settings = engine.config().settings;
    let seconds = args
        .timeout_s
        .unwrap_or(settings.agent_statement_timeout_s)
        .clamp(1, 120);
    execute_with_timeout(
        engine,
        profile,
        args,
        tool,
        secret,
        cancelled,
        Duration::from_secs(u64::from(seconds)),
    )
    .await
}

async fn execute_with_timeout(
    engine: &Engine,
    mut profile: Profile,
    args: &Arguments,
    tool: &str,
    secret: &Secret,
    cancelled: &CancellationToken,
    timeout: Duration,
) -> Result<ToolResult, Failure> {
    let sql = args
        .sql
        .as_deref()
        .ok_or(Failure::deny("SQL is required"))?;
    let dialect = match profile.kind {
        DbKind::Postgres => Dialect::Postgres,
        DbKind::SqlServer => Dialect::SqlServer,
        DbKind::Oracle => Dialect::Oracle,
    };
    let (sql, class) = strict_statement(sql, dialect).map_err(Failure::deny)?;
    let write = tool == "run_write";
    let explain = tool == "explain_query";
    let dry_run = args.dry_run.unwrap_or(false);
    let class_name = format!("{class:?}").to_ascii_lowercase();
    let denied = |reason| Failure::deny(reason).with_class(&class_name);
    if write {
        if profile.agent_access != AgentAccess::Write
            || profile.env == Environment::Prod
            || profile.read_only
        {
            return Err(denied("Write access is disabled for this connection"));
        }
        match class {
            StmtClass::Ddl
                if profile.allow_agent_ddl && !(dry_run && profile.kind == DbKind::Oracle) => {}
            StmtClass::Ddl => {
                return Err(denied(
                    "DDL is disabled for this connection or cannot be rolled back",
                ));
            }
            StmtClass::Write if strata_sql::agent_dml(sql, dialect) => {}
            _ => {
                return Err(denied(
                    "run_write accepts a single recognized write statement",
                ));
            }
        }
    } else if class != StmtClass::Read || !strata_sql::agent_read_allowed(sql, dialect) {
        return Err(denied("The query does not pass the read-only policy"));
    }

    let settings = engine.config().settings;
    let limit = args
        .max_rows
        .unwrap_or(settings.agent_default_row_limit)
        .clamp(1, settings.agent_max_row_limit.min(10_000));
    let timeout_ms = timeout.as_millis().clamp(1, u128::from(u32::MAX)) as u32;
    let core = Arc::new(
        engine
            .core_with_limits(Limits {
                fetch_size: limit + 1,
                row_cap: limit + 1,
                timeout_ms,
            })
            .map_err(Failure::database)?,
    );
    if let Some(database) = &args.database {
        profile.database = database.clone();
    }
    let oracle_plan = explain && profile.kind == DbKind::Oracle;
    profile.read_only = !write && !oracle_plan;
    let started = Instant::now();
    let deadline = tokio::time::Instant::now() + timeout;
    let id = tokio::select! {
        biased;
        _ = cancelled.cancelled() => {
            return Err(Failure::database(CoreError::Cancelled).with_class(&class_name));
        }
        _ = tokio::time::sleep_until(deadline) => {
            return Err(Failure::database(CoreError::Timeout).with_class(&class_name));
        }
        result = core.open_session(&profile, secret) => {
            result.map_err(|err| Failure::database(err).with_class(&class_name))?
        }
    };
    let run_cancel = cancelled.child_token();
    let execution = async {
        let transactional = !write || dry_run || class != StmtClass::Ddl;
        if transactional {
            core.set_manual_transactions(id, true).await?;
        }
        let plan;
        let statement = if oracle_plan {
            let (statement, _) = strata_sql::oracle_execution(sql);
            core.run_batch(
                id,
                &format!("EXPLAIN PLAN SET STATEMENT_ID = 'STRATA_MCP' FOR {statement}"),
                1,
                Some(&run_cancel),
            )
            .await?;
            "SELECT PLAN_TABLE_OUTPUT FROM TABLE(DBMS_XPLAN.DISPLAY(NULL,'STRATA_MCP','TYPICAL'))"
        } else if explain && profile.kind == DbKind::Postgres {
            plan = format!("EXPLAIN {sql}");
            &plan
        } else {
            if explain && profile.kind == DbKind::SqlServer {
                core.set_explain(id, true).await?;
            }
            sql
        };
        let batch = core
            .run_batch(id, statement, limit + 1, Some(&run_cancel))
            .await?;
        if explain && profile.kind == DbKind::SqlServer {
            core.set_explain(id, false).await?;
        }
        if transactional && core.transaction_open(id).await? {
            if write && !dry_run {
                core.commit(id).await?;
            } else {
                core.rollback(id).await?;
            }
        }
        Ok::<_, CoreError>(batch)
    };
    tokio::pin!(execution);
    let result = tokio::select! {
        biased;
        result = &mut execution => result,
        _ = cancelled.cancelled() => {
            run_cancel.cancel();
            let _ = tokio::time::timeout(CANCEL_GRACE, &mut execution).await;
            Err(CoreError::Cancelled)
        }
        _ = tokio::time::sleep_until(deadline) => {
            run_cancel.cancel();
            match tokio::time::timeout(CANCEL_GRACE, &mut execution).await {
                Ok(Ok(batch)) if write && !dry_run => Ok(batch),
                _ => Err(CoreError::Timeout),
            }
        }
    };
    let should_rollback = matches!(
        result,
        Err(ref err) if !matches!(err, CoreError::Timeout | CoreError::Cancelled)
    );
    let cleanup = tokio::spawn({
        let core = Arc::clone(&core);
        async move {
            if should_rollback && core.transaction_open(id).await.unwrap_or(false) {
                let _ = tokio::time::timeout(CLEANUP_TIMEOUT, core.rollback(id)).await;
            }
            let _ = tokio::time::timeout(CLEANUP_TIMEOUT, core.close_session(id)).await;
        }
    });
    let _ = tokio::time::timeout(CLEANUP_TIMEOUT, cleanup).await;
    let batch = result.map_err(|err| Failure::database(err).with_class(&class_name))?;
    let truncated =
        batch.rows.len() > limit || batch.capped || !batch.exhausted || batch.next_result;
    let rows = batch
        .rows
        .into_iter()
        .take(limit)
        .map(|row| row.into_iter().map(WireCell::from).collect::<Vec<_>>())
        .collect::<Vec<_>>();
    let row_count = rows.len() as u32;
    let elapsed_ms = started.elapsed().as_millis().min(u128::from(u32::MAX)) as u32;
    let affected = batch.affected.unwrap_or_default();
    let payload = if write {
        json!({"affected_rows": affected, "dry_run": dry_run, "elapsed_ms": elapsed_ms})
    } else if explain {
        let plan = serde_json::to_value(&rows)
            .unwrap_or_default()
            .as_array()
            .map(|rows| {
                rows.iter()
                    .filter_map(|row| row.get(0).and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default();
        json!({"plan": plan, "truncated": truncated, "elapsed_ms": elapsed_ms})
    } else {
        json!({"columns": batch.columns, "rows": rows, "row_count": row_count,
            "truncated": truncated, "elapsed_ms": elapsed_ms})
    };
    Ok(ToolResult {
        value: payload,
        rows: Some(if write {
            affected.try_into().unwrap_or(u32::MAX)
        } else {
            row_count
        }),
        class: Some(class_name),
    })
}

#[cfg(test)]
mod tests {
    use std::{
        pin::Pin,
        sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        },
        task::{Context, Poll},
        time::{Duration, Instant},
    };

    use serde_json::json;
    use strata_core::{
        CancelHandle, CoreError, DbConnection, DbKind, Driver, ExecEvent, ExecStream, Introspector,
        Profile, Result, Secret, ServerInfo, Stream, async_trait,
    };
    use strata_engine::Engine;
    use strata_store::Paths;
    use tokio_util::sync::CancellationToken;

    use super::execute_with_timeout;
    use crate::Arguments;

    struct PendingStream {
        cancel: Option<CancellationToken>,
    }

    impl Stream for PendingStream {
        type Item = Result<ExecEvent>;

        fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
            if let Some(token) = &self.cancel {
                if token.is_cancelled() {
                    return Poll::Ready(None);
                }
                let waker = cx.waker().clone();
                let token = token.clone();
                tokio::spawn(async move {
                    token.cancelled().await;
                    waker.wake();
                });
            }
            Poll::Pending
        }
    }

    struct HungDriver {
        connect_delay: Option<Duration>,
        hang_connect: bool,
        hang_rollback: bool,
        hang_close: bool,
        observe_cancel: bool,
        cancelled: Arc<AtomicBool>,
    }

    struct HungConnection {
        hang_rollback: bool,
        hang_close: bool,
        observe_cancel: bool,
        cancelled: Arc<AtomicBool>,
    }

    #[async_trait]
    impl Driver for HungDriver {
        fn kind(&self) -> DbKind {
            DbKind::Postgres
        }

        async fn connect(
            &self,
            _profile: &Profile,
            _secret: &Secret,
        ) -> Result<Box<dyn DbConnection>> {
            if self.hang_connect {
                std::future::pending::<()>().await;
            }
            if let Some(delay) = self.connect_delay {
                tokio::time::sleep(delay).await;
            }
            Ok(Box::new(HungConnection {
                hang_rollback: self.hang_rollback,
                hang_close: self.hang_close,
                observe_cancel: self.observe_cancel,
                cancelled: Arc::clone(&self.cancelled),
            }))
        }

        async fn introspector(
            &self,
            _profile: &Profile,
            _secret: &Secret,
        ) -> Result<Box<dyn Introspector>> {
            Err(CoreError::config("unused"))
        }
    }

    #[async_trait]
    impl DbConnection for HungConnection {
        async fn execute(&mut self, _sql: &str, cancel: CancellationToken) -> Result<ExecStream> {
            Ok(Box::pin(PendingStream {
                cancel: self.observe_cancel.then_some(cancel),
            }))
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
            if self.hang_rollback {
                std::future::pending::<()>().await;
            }
            Ok(())
        }
        async fn server_info(&mut self) -> Result<ServerInfo> {
            Ok(ServerInfo {
                version: "Hung 1".into(),
                database: "db".into(),
                schema: Some("public".into()),
                user: "user".into(),
            })
        }
        async fn ping(&mut self) -> Result<()> {
            Ok(())
        }
        async fn close(&mut self) {
            if self.hang_close {
                std::future::pending::<()>().await;
            }
        }
        fn is_closed(&self) -> bool {
            false
        }
    }

    fn test_profile() -> Profile {
        serde_json::from_value(json!({
            "id": "0193a0c2-0000-7000-8000-000000000099",
            "name": "Hung",
            "kind": "postgres",
            "env": "dev",
            "host": "localhost",
            "port": 5432,
            "database": "db",
            "user": "user",
            "secret": "env:UNUSED",
            "read_only": true,
            "agent_access": "read"
        }))
        .expect("profile")
    }

    fn test_paths(label: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "strata-mcp-timeout-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[tokio::test]
    async fn mcp_query_enforces_timeout_even_when_driver_and_rollback_hang() {
        let dir = test_paths("query");
        let cancelled = Arc::new(AtomicBool::new(false));
        let engine = Engine::open_with_drivers(
            Paths::under(dir.clone()),
            vec![Arc::new(HungDriver {
                connect_delay: None,
                hang_connect: false,
                hang_rollback: true,
                hang_close: false,
                observe_cancel: true,
                cancelled: Arc::clone(&cancelled),
            })],
        )
        .expect("engine");
        let args = Arguments {
            sql: Some("SELECT 1".into()),
            ..Arguments::default()
        };
        let started = Instant::now();
        let err = execute_with_timeout(
            &engine,
            test_profile(),
            &args,
            "run_query",
            &Secret::new("secret".into()),
            &CancellationToken::new(),
            Duration::from_millis(120),
        )
        .await
        .err()
        .expect("query must time out");
        assert_eq!(err.decision, "error");
        assert_eq!(err.message, "The database operation timed out");
        assert!(started.elapsed() < Duration::from_secs(1));
        assert!(cancelled.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn mcp_query_enforces_timeout_when_open_session_hangs() {
        let dir = test_paths("open");
        let engine = Engine::open_with_drivers(
            Paths::under(dir.clone()),
            vec![Arc::new(HungDriver {
                connect_delay: None,
                hang_connect: true,
                hang_rollback: false,
                hang_close: false,
                observe_cancel: true,
                cancelled: Arc::new(AtomicBool::new(false)),
            })],
        )
        .expect("engine");
        let args = Arguments {
            sql: Some("SELECT 1".into()),
            ..Arguments::default()
        };
        let started = Instant::now();
        let err = execute_with_timeout(
            &engine,
            test_profile(),
            &args,
            "run_query",
            &Secret::new("secret".into()),
            &CancellationToken::new(),
            Duration::from_millis(120),
        )
        .await
        .err()
        .expect("open_session must time out");
        assert_eq!(err.decision, "error");
        assert_eq!(err.message, "The database operation timed out");
        assert!(started.elapsed() < Duration::from_secs(1));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn mcp_query_enforces_total_timeout_and_bounds_hung_close() {
        let dir = test_paths("close");
        let cancelled = Arc::new(AtomicBool::new(false));
        let engine = Engine::open_with_drivers(
            Paths::under(dir.clone()),
            vec![Arc::new(HungDriver {
                connect_delay: Some(Duration::from_millis(80)),
                hang_connect: false,
                hang_rollback: true,
                hang_close: true,
                observe_cancel: true,
                cancelled: Arc::clone(&cancelled),
            })],
        )
        .expect("engine");
        let args = Arguments {
            sql: Some("SELECT 1".into()),
            ..Arguments::default()
        };
        let started = Instant::now();
        let err = execute_with_timeout(
            &engine,
            test_profile(),
            &args,
            "run_query",
            &Secret::new("secret".into()),
            &CancellationToken::new(),
            Duration::from_millis(160),
        )
        .await
        .err()
        .expect("query must time out even if close hangs");
        assert_eq!(err.decision, "error");
        assert_eq!(err.message, "The database operation timed out");
        assert!(started.elapsed() < Duration::from_secs(4));
        assert!(cancelled.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(dir);
    }
}
