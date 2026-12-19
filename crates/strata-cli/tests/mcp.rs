use std::fs;

use rmcp::{
    RoleClient, ServiceExt,
    model::{CallToolRequestParams, CallToolResult},
    service::RunningService,
    transport::{ConfigureCommandExt, TokioChildProcess},
};
use serde_json::{Value, json};
use strata_store::{Database, Paths};

async fn call(client: &RunningService<RoleClient, ()>, tool: &str, args: Value) -> CallToolResult {
    client
        .call_tool(
            CallToolRequestParams::new(tool.to_owned())
                .with_arguments(args.as_object().cloned().unwrap_or_default()),
        )
        .await
        .expect("complete the MCP call")
}

#[tokio::test]
#[ignore = "requires the Compose database fixtures"]
async fn native_stdio_guards_audits_and_redacts_agent_queries() {
    assert_eq!(
        std::env::var("STRATA_IT").as_deref(),
        Ok("1"),
        "Use ./x test-int"
    );
    let actual_password = std::env::var("POSTGRES_PASSWORD").expect("fixture secret");
    let scratch = tempfile::tempdir().expect("isolated Strata home");
    let paths = Paths::under(scratch.path().into());
    fs::write(
        &paths.config,
        r#"
version = 1

[settings]
agent_default_row_limit = 2
agent_max_row_limit = 5

[[connection]]
id = "0193a0c2-0000-7000-8000-000000000001"
name = "Reader"
kind = "postgres"
env = "prod"
host = "postgres"
port = 5432
database = "pagila"
user = "postgres"
secret = "env:POSTGRES_PASSWORD"
agent_access = "read"

[[connection]]
id = "0193a0c2-0000-7000-8000-000000000002"
name = "Writer"
kind = "postgres"
host = "postgres"
port = 5432
database = "pagila"
user = "postgres"
secret = "env:POSTGRES_PASSWORD"
agent_access = "write"

[[connection]]
id = "0193a0c2-0000-7000-8000-000000000003"
name = "Prompted"
kind = "postgres"
host = "postgres"
port = 5432
database = "pagila"
user = "postgres"
secret = "prompt"
agent_access = "read"

[[connection]]
id = "0193a0c2-0000-7000-8000-000000000004"
name = "Unlisted"
kind = "postgres"
host = "postgres"
port = 5432
database = "pagila"
user = "postgres"
secret = "env:POSTGRES_PASSWORD"

[[connection]]
id = "0193a0c2-0000-7000-8000-000000000005"
name = "TDS"
kind = "sqlserver"
host = "mssql"
port = 1433
database = "AdventureWorksLT2022"
user = "sa"
secret = "env:SQLCMDPASSWORD"
agent_access = "read"
[connection.options]
trust_server_cert = true

[[connection]]
id = "0193a0c2-0000-7000-8000-000000000006"
name = "Oracle"
kind = "oracle"
host = "oracle"
port = 1521
database = "FREEPDB1"
user = "hr"
secret = "env:ORACLE_APP_PASSWORD"
agent_access = "read"
"#,
    )
    .expect("write profiles");
    let transport = TokioChildProcess::new(
        tokio::process::Command::new(env!("CARGO_BIN_EXE_strata")).configure(|cmd| {
            cmd.arg("mcp")
                .arg("--only")
                .arg("Reader,Writer,Prompted,TDS,Oracle")
                .env("STRATA_HOME", scratch.path());
        }),
    )
    .expect("start Strata MCP");
    let client = ().serve(transport).await.expect("MCP initialize");
    let names = client.list_all_tools().await.unwrap();
    assert_eq!(names.len(), 9);
    assert!(names.iter().any(|tool| tool.name == "run_write"));

    let profiles = call(&client, "list_connections", json!({}))
        .await
        .structured_content
        .unwrap();
    assert_eq!(profiles["connections"].as_array().unwrap().len(), 5);
    assert!(
        !profiles.to_string().contains(&actual_password),
        "connection list redaction"
    );
    let detail = call(
        &client,
        "describe_table",
        json!({"connection":"Reader", "object":"strata_demo.people"}),
    )
    .await;
    assert_eq!(detail.is_error, Some(false));
    assert!(
        !detail.structured_content.unwrap()["detail"]["columns"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    let query = call(&client, "run_query", json!({"connection":"Reader","sql":"SELECT id FROM strata_demo.people ORDER BY id","max_rows":99})).await;
    assert_eq!(query.is_error, Some(false));
    let page = query.structured_content.unwrap();
    assert_eq!(page["row_count"], 5);
    assert_eq!(page["truncated"], true);
    for (connection, sql) in [
        (
            "Reader",
            "UPDATE strata_demo.people SET id = id WHERE id = -1",
        ),
        (
            "Reader",
            "WITH d AS (DELETE FROM strata_demo.people WHERE id = -1 RETURNING *) SELECT * FROM d",
        ),
        (
            "Reader",
            "SELECT id INTO TEMP TABLE mcp_denied_fixture FROM strata_demo.people LIMIT 1",
        ),
        (
            "Reader",
            "COMMIT; DELETE FROM strata_demo.people WHERE id = -1",
        ),
        ("Reader", "SET default_transaction_read_only = off"),
        ("Reader", "SELECT strata_demo.local_write_probe()"),
        ("Oracle", "CREATE TABLE mcp_denied_fixture (id NUMBER)"),
        ("TDS", "EXEC('SELECT 1')"),
        ("TDS", "SELECT 1; SELECT 2;"),
        ("Prompted", "SELECT 1"),
        ("Unlisted", "SELECT 1"),
    ] {
        let result = call(
            &client,
            "run_query",
            json!({"connection":connection,"sql":sql}),
        )
        .await;
        assert_eq!(result.structured_content.unwrap()["decision"], "denied");
    }

    let input = format!(
        "SELECT '{}' AS secret_probe",
        actual_password.replace('\'', "''")
    );
    let redacted = call(
        &client,
        "run_query",
        json!({"connection":"Reader","sql":input}),
    )
    .await;
    assert_eq!(redacted.is_error, Some(false));
    assert!(
        !redacted
            .structured_content
            .unwrap()
            .to_string()
            .contains(&actual_password),
        "query value redaction"
    );
    let dry_run = call(&client, "run_write", json!({"connection":"Writer","sql":"UPDATE strata_demo.people SET id=id WHERE id=-1","dry_run":true})).await;
    assert_eq!(dry_run.is_error, Some(false));
    assert_eq!(dry_run.structured_content.unwrap()["dry_run"], true);

    let tds = call(
        &client,
        "run_query",
        json!({"connection":"TDS","sql":"SELECT TOP (1) id FROM strata_demo.people"}),
    )
    .await;
    assert_eq!(tds.is_error, Some(false));
    let oracle = call(
        &client,
        "run_query",
        json!({"connection":"Oracle","sql":"SELECT id FROM people WHERE id = 1"}),
    )
    .await;
    assert_eq!(oracle.is_error, Some(false));

    let audit = Database::open(&paths.database).unwrap().audit(200).unwrap();
    assert!(
        audit
            .iter()
            .any(|entry| entry.decision == "allowed" && entry.tool == "describe_table")
    );
    assert_eq!(
        audit
            .iter()
            .filter(|entry| entry.decision == "denied")
            .count(),
        11
    );
    assert!(
        !audit.iter().any(|entry| entry
            .sql
            .as_ref()
            .is_some_and(|sql| sql.contains(&actual_password))),
        "audit redaction"
    );
    client.cancel().await.expect("stop MCP server");
}

#[tokio::test]
#[ignore = "requires the Compose PostgreSQL fixture"]
async fn broker_desktop_and_stdio_share_only_configured_sessions() {
    use std::{sync::Mutex, time::Duration};
    use strata_app::{AppService, Command, RunMode, RunRequest, Target};
    use tokio_util::sync::CancellationToken;
    use uuid::Uuid;

    assert_eq!(std::env::var("STRATA_IT").as_deref(), Ok("1"));
    let scratch = tempfile::tempdir().unwrap();
    let paths = Paths::under(scratch.path().into());
    let app = AppService::at(paths, false).unwrap();
    let dispatch = |cmd| app.dispatch(cmd, CancellationToken::new());
    let host = std::env::var("STRATA_TEST_PG_HOST").unwrap_or_else(|_| "postgres".into());
    let port = std::env::var("STRATA_TEST_PG_PORT").map_or(5432, |p| p.parse::<u16>().unwrap());
    let mut ids = Vec::new();
    for name in ["shared", "pool", "independent"] {
        let user = if name == "shared" {
            std::env::var("STRATA_TEST_SINGLE_USER").unwrap_or_else(|_| "postgres".into())
        } else {
            "postgres".into()
        };
        let profile = serde_json::from_value(json!({
            "name":name,"kind":"postgres","env":"dev","host":host,"port":port,
            "database":"pagila","user":user,"secret":"env:POSTGRES_PASSWORD",
            "readOnly":false,"agentAccess":"read","tls":"disable",
            "options":{"session_mode":name,"pool_size":2}
        }))
        .unwrap();
        let saved = dispatch(Command::SaveConnection {
            profile,
            password: None,
        })
        .await
        .unwrap();
        assert_eq!(saved["options"]["session_mode"], name);
        ids.push(serde_json::from_value::<Uuid>(saved["id"].clone()).unwrap());
    }
    let start = || async {
        let process = TokioChildProcess::new(
            tokio::process::Command::new(env!("CARGO_BIN_EXE_strata")).configure(|cmd| {
                cmd.arg("mcp").env("STRATA_HOME", scratch.path());
            }),
        )
        .unwrap();
        ().serve(process).await.unwrap()
    };
    let (agent, second) = tokio::join!(start(), start());
    let probe = "SELECT pid FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%strata_broker_probe%'";
    let query = |name: &str| call(&agent, "run_query", json!({"connection":name,"sql":probe}));
    let pid = |r: CallToolResult| {
        assert_eq!(r.is_error, Some(false), "{r:?}");
        r.structured_content.unwrap()["rows"][0][0]
            .as_i64()
            .unwrap()
    };
    let shared_pid = pid(query("shared").await);
    let detail = call(
        &second,
        "describe_table",
        json!({"connection":"shared","object":"strata_demo.people"}),
    )
    .await;
    assert_eq!(detail.is_error, Some(false), "{detail:?}");
    let open = |connection_id| async move {
        let session = dispatch(Command::OpenSession {
            connection_id,
            database: None,
            schema: None,
            password: None,
        })
        .await
        .unwrap();
        serde_json::from_value::<Uuid>(session["id"].clone()).unwrap()
    };
    let run = |session_id, sql: &'static str| {
        let app = &app;
        async move {
            let frames = Mutex::new(Vec::new());
            app.run(
                RunRequest {
                    session_id,
                    run_id: Uuid::now_v7(),
                    text: sql.into(),
                    target: Target::Cursor { cursor: 0 },
                    mode: RunMode::Statement,
                    confirmed: false,
                    keep_results: None,
                    bypass_cache: Some(true),
                },
                |e| {
                    frames
                        .lock()
                        .unwrap()
                        .push(serde_json::to_value(e).unwrap());
                    std::future::ready(true)
                },
            )
            .await
            .unwrap();
            let frames = frames.into_inner().unwrap();
            assert!(!frames.iter().any(|f| f["type"] == "error"), "{frames:?}");
            frames
                .into_iter()
                .find(|f| f["type"] == "resultStart")
                .unwrap()
        }
    };
    let app_pid = |id| async move {
        run(id, "SELECT pg_backend_pid()").await["rows"][0][0]
            .as_i64()
            .unwrap()
    };
    let mut tabs = Vec::new();
    for _ in 0..5 {
        let tab = open(ids[0]).await;
        assert_eq!(app_pid(tab).await, shared_pid);
        tabs.push(tab);
    }
    let page = run(
        tabs[0],
        "SELECT id FROM strata_demo.people ORDER BY id LIMIT 505",
    )
    .await;
    let (one, two) = tokio::join!(
        query("shared"),
        call(
            &second,
            "run_query",
            json!({"connection":"shared","sql":"SELECT count(*) FROM strata_demo.people"})
        )
    );
    assert_eq!(pid(one), shared_pid);
    assert_eq!(two.structured_content.unwrap()["rows"], json!([[1000000]]));
    let more = dispatch(Command::FetchMore {
        session_id: tabs[0],
        cursor_id: serde_json::from_value(page["cursorId"].clone()).unwrap(),
        count: 500,
    })
    .await
    .unwrap();
    assert_eq!(more["rows"].as_array().unwrap().len(), 5);
    let begin = |session_id| {
        dispatch(Command::SetTransactionMode {
            session_id,
            manual: true,
        })
    };
    let finish = |session_id| {
        dispatch(Command::FinishTransaction {
            session_id,
            commit: false,
        })
    };
    begin(tabs[1]).await.unwrap();
    assert_eq!(app_pid(tabs[1]).await, shared_pid);
    {
        let queued = query("shared");
        tokio::pin!(queued);
        assert!(
            tokio::time::timeout(Duration::from_millis(200), &mut queued)
                .await
                .is_err()
        );
        finish(tabs[1]).await.unwrap();
        assert_eq!(pid(queued.await), shared_pid);
    }
    // A queued manual BEGIN must be cancellable while another tab owns the lease.
    assert_eq!(app_pid(tabs[1]).await, shared_pid);
    begin(tabs[2]).await.unwrap();
    let run_id = Uuid::now_v7();
    let cancelled = Mutex::new(false);
    let waiting = app.run(
        RunRequest {
            run_id,
            session_id: tabs[2],
            text: "SELECT 1".into(),
            target: Target::Cursor { cursor: 0 },
            mode: RunMode::Statement,
            confirmed: false,
            keep_results: None,
            bypass_cache: Some(true),
        },
        |event| {
            if let strata_app::RunEvent::Error { error, .. } = event {
                *cancelled.lock().unwrap() = error.kind == "cancelled";
            }
            std::future::ready(true)
        },
    );
    let stop = async {
        tokio::time::sleep(Duration::from_millis(100)).await;
        dispatch(Command::Stop {
            session_id: tabs[2],
            run_id: Some(run_id),
        })
        .await
        .unwrap();
    };
    tokio::time::timeout(Duration::from_secs(3), async {
        let (result, ()) = tokio::join!(waiting, stop);
        result.unwrap();
    })
    .await
    .expect("cancel without waiting for the other tab");
    assert!(cancelled.into_inner().unwrap());
    assert_eq!(app_pid(tabs[1]).await, shared_pid);
    dispatch(Command::FinishTransaction {
        session_id: tabs[1],
        commit: true,
    })
    .await
    .unwrap();

    // A tab's schema is restored after each lease. The next tab sees its own default.
    dispatch(Command::SetSchema {
        session_id: tabs[3],
        schema: "strata_demo".into(),
    })
    .await
    .unwrap();
    assert_eq!(
        run(tabs[3], "SELECT current_schema()").await["rows"][0][0],
        "strata_demo"
    );
    assert_eq!(
        run(tabs[4], "SELECT current_schema()").await["rows"][0][0],
        "public"
    );

    let a = open(ids[1]).await;
    let b = open(ids[1]).await;
    begin(a).await.unwrap();
    begin(b).await.unwrap();
    let first = app_pid(a).await;
    let other = app_pid(b).await;
    assert_ne!(first, other);
    {
        let queued = query("pool");
        tokio::pin!(queued);
        assert!(
            tokio::time::timeout(Duration::from_millis(200), &mut queued)
                .await
                .is_err()
        );
        finish(a).await.unwrap();
        assert_eq!(pid(queued.await), first);
    }
    finish(b).await.unwrap();
    let independent = app_pid(open(ids[2]).await).await;
    let separate = pid(query("independent").await);
    assert_ne!(independent, separate);
    println!("shared {shared_pid}, pool {first}/{other}, independent {independent}/{separate}");
    assert_eq!(pid(query("shared").await), shared_pid);
    let limited = call(&second,"run_query",json!({"connection":"shared","sql":"SELECT id FROM strata_demo.people ORDER BY id","max_rows":2})).await;
    assert_eq!(limited.is_error, Some(false), "{limited:?}");
    let page = limited.structured_content.unwrap();
    assert_eq!(page["truncated"], true);
    assert_eq!(page["row_count"], 2);
    assert!(app_pid(tabs[4]).await > 0);
    second.cancel().await.unwrap();
    agent.cancel().await.unwrap();
}
