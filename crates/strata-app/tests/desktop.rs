use std::{sync::Mutex, time::Duration};

use serde_json::{Value, json};
use strata_app::{AppService, Command, RunEvent, RunMode, RunRequest, Target, Workspace};
use strata_store::Paths;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

async fn call(app: &AppService, command: Command, lifetime: &CancellationToken) -> Value {
    app.dispatch(command, lifetime.clone())
        .await
        .expect("dispatch")
}

#[tokio::test]
#[ignore = "requires the Compose PostgreSQL fixture"]
async fn desktop_streams_scripts_cancels_and_restores_workspace() {
    assert_eq!(
        std::env::var("STRATA_IT").as_deref(),
        Ok("1"),
        "Use ./x test-int"
    );
    let directory = tempfile::tempdir().expect("isolated Strata home");
    let paths = Paths::under(directory.path().into());
    let app = AppService::at(paths.clone(), false).expect("open desktop service");
    let lifetime = CancellationToken::new();

    let profile = serde_json::from_value(json!({
        "id": null, "name": "Page fixture", "kind": "postgres", "env": "dev", "color": null,
        "folder": null, "host": "postgres", "port": 5432, "database": "pagila", "user": "postgres",
        "secret": "env:POSTGRES_PASSWORD", "readOnly": false, "tls": "prefer",
    }))
    .expect("connection shape");
    let saved = call(
        &app,
        Command::SaveConnection {
            profile,
            password: None,
        },
        &lifetime,
    )
    .await;
    let connection_id = serde_json::from_value(saved["id"].clone()).expect("connection id");
    let session = call(
        &app,
        Command::OpenSession {
            connection_id,
            database: None,
            schema: None,
            password: None,
        },
        &lifetime,
    )
    .await;
    let session_id = serde_json::from_value(session["id"].clone()).expect("session id");
    let tab_id = Uuid::now_v7();
    let sql = "SELECT '🪨' AS marker, 9223372036854775807 AS exact;\nSELECT n FROM generate_series(1, 505) n;";
    let workspace = json!({
        "activeTab": tab_id, "tabs": [{"id": tab_id, "connectionId": connection_id, "text": sql}]
    });
    let snapshot: Workspace = serde_json::from_value(workspace.clone()).expect("workspace shape");
    call(
        &app,
        Command::WorkspaceSave {
            workspace: snapshot,
        },
        &lifetime,
    )
    .await;

    let frames = Mutex::new(Vec::new());
    app.run(
        RunRequest {
            run_id: Uuid::now_v7(),
            session_id,
            text: sql.into(),
            target: Target::Cursor { cursor: 0 },
            mode: RunMode::Script,
            confirmed: false,
            keep_results: None,
            bypass_cache: None,
        },
        |event| {
            frames.lock().unwrap().push(event);
            std::future::ready(true)
        },
    )
    .await
    .expect("stream script");

    let (first, last) = {
        let frames = frames.lock().unwrap();
        let [
            RunEvent::StatementStart { span, .. },
            RunEvent::ResultStart {
                cursor_id: first,
                rows,
                ..
            },
            ..,
        ] = frames.as_slice()
        else {
            panic!("expected the first row with the result header");
        };
        assert_eq!(rows.len(), 1);
        assert_eq!(span[0], 0);
        assert!(
            frames
                .iter()
                .all(|event| !matches!(event, RunEvent::Rows { rows, .. } if rows.len() > 500))
        );
        let [
            ..,
            RunEvent::ResultPaused {
                cursor_id: last,
                fetched: 500,
            },
            RunEvent::Done { statements: 2, .. },
        ] = frames.as_slice()
        else {
            panic!("expected two statements and a paused cursor");
        };
        (*first, *last)
    };

    let exact = call(
        &app,
        Command::GetCell {
            session_id,
            cursor_id: first,
            row: 0,
            column: 1,
        },
        &lifetime,
    )
    .await;
    assert_eq!(exact, json!("9223372036854775807"));
    let page = call(
        &app,
        Command::FetchMore {
            session_id,
            cursor_id: last,
            count: 500,
        },
        &lifetime,
    )
    .await;
    assert_eq!(page["exhausted"], true);
    assert_eq!(page["rows"], json!([[501], [502], [503], [504], [505]]));

    let run_id = Uuid::now_v7();
    // HTTP and WebSocket/Channel delivery can overlap. Stop may arrive before Run.
    call(
        &app,
        Command::Stop {
            session_id,
            run_id: Some(run_id),
        },
        &lifetime,
    )
    .await;
    let stopped = Mutex::new(Vec::new());
    tokio::time::timeout(
        Duration::from_secs(2),
        app.run(
            RunRequest {
                run_id,
                session_id,
                text: "SELECT pg_sleep(30); SELECT 2;".into(),
                target: Target::Cursor { cursor: 0 },
                mode: RunMode::Script,
                confirmed: false,
                keep_results: None,
                bypass_cache: None,
            },
            |event| {
                stopped.lock().unwrap().push(event);
                std::future::ready(true)
            },
        ),
    )
    .await
    .expect("cancel quickly")
    .expect("complete cancelled run");
    assert!(matches!(
        stopped.lock().unwrap().as_slice(),
        [RunEvent::Error { error, .. }, RunEvent::Done { statements: 0, .. }] if error.kind == "cancelled"
    ));

    lifetime.cancel();
    app.close_disconnected_sessions().await;
    let error = app
        .dispatch(
            Command::GetCell {
                session_id,
                cursor_id: first,
                row: 0,
                column: 0,
            },
            CancellationToken::new(),
        )
        .await
        .expect_err("closing the transport closes its sessions");
    assert_eq!(error.kind, "config");
    drop(app);

    let reopened = AppService::at(paths, false).expect("reopen desktop service");
    let bootstrap = call(
        &reopened,
        Command::WorkspaceBootstrap,
        &CancellationToken::new(),
    )
    .await;
    assert_eq!(bootstrap["workspace"], workspace);
    assert_eq!(bootstrap["connections"][0]["id"], json!(connection_id));
    assert_eq!(bootstrap["settings"]["fetch_size"], 500);
    assert_eq!(
        call(&reopened, Command::WorkspaceLoad, &CancellationToken::new()).await,
        workspace
    );

    let schema_lifetime = CancellationToken::new();
    let schema_session = call(
        &reopened,
        Command::OpenSession {
            connection_id,
            database: None,
            schema: Some("strata_demo".into()),
            password: None,
        },
        &schema_lifetime,
    )
    .await;
    assert_eq!(schema_session["schema"], json!("strata_demo"));
    let schema_session_id =
        serde_json::from_value(schema_session["id"].clone()).expect("schema session id");
    let resolved = call(
        &reopened,
        Command::ResolveAt {
            scope: strata_app::CatalogScope {
                connection_id,
                database: None,
                password: None,
            },
            session_id: None,
            schema: Some("strata_demo".into()),
            text: "SELECT * FROM people".into(),
            offset: 15,
        },
        &schema_lifetime,
    )
    .await;
    assert_eq!(resolved["object"]["schema"], json!("strata_demo"));
    assert_eq!(resolved["object"]["name"], json!("people"));
    let switched = call(
        &reopened,
        Command::SetSchema {
            session_id: schema_session_id,
            schema: "public".into(),
        },
        &schema_lifetime,
    )
    .await;
    assert_eq!(switched, json!("public"));
    let sql_switch = Mutex::new(Vec::new());
    reopened
        .run(
            RunRequest {
                run_id: Uuid::now_v7(),
                session_id: schema_session_id,
                text: "SET search_path TO strata_demo;".into(),
                target: Target::Cursor { cursor: 0 },
                mode: RunMode::Statement,
                confirmed: false,
                keep_results: None,
                bypass_cache: None,
            },
            |event| {
                sql_switch.lock().unwrap().push(event);
                std::future::ready(true)
            },
        )
        .await
        .expect("run SET search_path");
    assert!(sql_switch.lock().unwrap().iter().any(|event| matches!(
        event,
        RunEvent::SessionContext { schema: Some(schema), .. } if schema == "strata_demo"
    )));
    schema_lifetime.cancel();
    reopened.close_disconnected_sessions().await;
}

#[tokio::test]
#[ignore = "requires the Compose PostgreSQL fixture"]
async fn table_data_and_details_come_from_the_cache_until_something_changes() {
    assert_eq!(
        std::env::var("STRATA_IT").as_deref(),
        Ok("1"),
        "Use ./x test-int"
    );
    let directory = tempfile::tempdir().expect("isolated Strata home");
    let app = AppService::at(Paths::under(directory.path().into()), false).expect("open service");
    let lifetime = CancellationToken::new();
    let profile = serde_json::from_value(json!({
        "id": null, "name": "Cache fixture", "kind": "postgres", "env": "dev", "color": null,
        "folder": null, "host": "postgres", "port": 5432, "database": "pagila", "user": "postgres",
        "secret": "env:POSTGRES_PASSWORD", "readOnly": false, "tls": "prefer",
    }))
    .expect("connection shape");
    let saved = call(
        &app,
        Command::SaveConnection {
            profile,
            password: None,
        },
        &lifetime,
    )
    .await;
    let connection_id: Uuid = serde_json::from_value(saved["id"].clone()).expect("connection id");
    let scope = || strata_app::CatalogScope {
        connection_id,
        database: None,
        password: None,
    };
    let editor = open(
        &app,
        Command::OpenSession {
            connection_id,
            database: None,
            schema: None,
            password: None,
        },
        &lifetime,
    )
    .await;
    run(
        &app,
        editor,
        "DROP TABLE IF EXISTS public.strata_cache_probe",
    )
    .await;
    run(
        &app,
        editor,
        "CREATE TABLE public.strata_cache_probe AS SELECT payment_id AS id, repeat('x', 3000) AS body FROM payment ORDER BY payment_id LIMIT 700",
    )
    .await;

    // Data: a table with more rows than one page is stored and read back without a session.
    let text = r#"SELECT * FROM "public"."strata_cache_probe""#;
    let peek = || {
        call(
            &app,
            Command::CachedTableData {
                scope: scope(),
                text: text.into(),
            },
            &lifetime,
        )
    };
    assert_eq!(peek().await, Value::Null);
    let table = open(
        &app,
        Command::OpenInspectionSession { scope: scope() },
        &lifetime,
    )
    .await;
    run(&app, table, text).await;
    let cached = peek().await;
    assert_eq!(cached["rows"].as_array().map(Vec::len), Some(500));
    assert_eq!(cached["more"], true);
    let preview = cached["rows"][0][1].as_str().expect("preview");
    assert!(preview.ends_with('…'));
    let cell = |cached_at: i64| Command::CachedTableCell {
        scope: scope(),
        text: text.into(),
        cached_at,
        row: 0,
        column: 1,
    };
    let cached_at = cached["cachedAt"].as_i64().expect("cached at");
    assert_eq!(
        call(&app, cell(cached_at), &lifetime).await,
        json!("x".repeat(3000))
    );
    assert!(
        app.dispatch(cell(cached_at - 1), lifetime.clone())
            .await
            .is_err()
    );
    // The editor runs the same SQL live, because the stored rows are not the whole result.
    let events = run(&app, editor, text).await;
    assert!(events.iter().any(|event| matches!(
        event,
        RunEvent::ResultStart {
            cached_at: None,
            ..
        }
    )));

    // Structure: a change made outside Strata stays unseen until the metadata is refreshed.
    let object = call(
        &app,
        Command::ResolveObject {
            scope: scope(),
            reference: serde_json::from_value(
                json!({"schema": "public", "name": "strata_cache_probe"}),
            )
            .expect("reference"),
        },
        &lifetime,
    )
    .await;
    let inspect = async |refresh: bool| {
        let details = call(
            &app,
            Command::ObjectDetails {
                scope: scope(),
                object: serde_json::from_value(object.clone()).expect("object"),
                refresh,
            },
            &lifetime,
        )
        .await;
        let columns = details["detail"]["columns"].as_array().map(Vec::len);
        (columns.expect("columns"), details["cache"].clone())
    };
    assert_eq!(inspect(false).await, (2, Value::Null));
    let outside = AppService::at(Paths::under(directory.path().into()), false).expect("other app");
    let other = open(
        &outside,
        Command::OpenSession {
            connection_id,
            database: None,
            schema: None,
            password: None,
        },
        &lifetime,
    )
    .await;
    run(
        &outside,
        other,
        "ALTER TABLE public.strata_cache_probe ADD COLUMN outside int",
    )
    .await;
    let (columns, cache) = inspect(false).await;
    assert_eq!(columns, 2);
    assert_eq!(
        cache["expiresAt"].as_i64().expect("expires at"),
        cache["cachedAt"].as_i64().expect("cached at") + 300_000
    );
    assert_eq!(inspect(true).await, (3, Value::Null));
    assert_ne!(inspect(false).await.1, Value::Null);
    call(&app, Command::RefreshMetadata { connection_id }, &lifetime).await;
    assert_eq!(inspect(false).await, (3, Value::Null));

    // A commit exposes a change that the catalog could not see while it was open.
    run(&app, table, text).await;
    call(
        &app,
        Command::SetTransactionMode {
            session_id: editor,
            manual: true,
        },
        &lifetime,
    )
    .await;
    run(
        &app,
        editor,
        "INSERT INTO public.strata_cache_probe (id) VALUES (-1)",
    )
    .await;
    assert_eq!(peek().await, Value::Null);
    run(&app, table, text).await;
    assert_ne!(peek().await, Value::Null);
    call(
        &app,
        Command::FinishTransaction {
            session_id: editor,
            commit: true,
        },
        &lifetime,
    )
    .await;
    assert_eq!(peek().await, Value::Null);

    call(
        &app,
        Command::SetTransactionMode {
            session_id: editor,
            manual: false,
        },
        &lifetime,
    )
    .await;
    // A block can hide DDL that the classifier does not recognize.
    run(
        &app,
        editor,
        "DO $$ BEGIN ALTER TABLE public.strata_cache_probe DROP COLUMN outside; END $$",
    )
    .await;
    assert_eq!(inspect(false).await, (2, Value::Null));

    call(&app, Command::CloseSession { session_id: table }, &lifetime).await;
    run(&app, editor, "DROP TABLE public.strata_cache_probe").await;
    lifetime.cancel();
    app.close_disconnected_sessions().await;
    outside.close_disconnected_sessions().await;
}

async fn open(app: &AppService, command: Command, lifetime: &CancellationToken) -> Uuid {
    serde_json::from_value(call(app, command, lifetime).await["id"].clone()).expect("session id")
}

async fn run(app: &AppService, session_id: Uuid, sql: &str) -> Vec<RunEvent> {
    let events = Mutex::new(Vec::new());
    app.run(
        RunRequest {
            run_id: Uuid::now_v7(),
            session_id,
            text: sql.into(),
            target: Target::Cursor { cursor: 0 },
            mode: RunMode::Statement,
            confirmed: true,
            keep_results: None,
            bypass_cache: None,
        },
        |event| {
            events.lock().unwrap().push(event);
            std::future::ready(true)
        },
    )
    .await
    .expect("run");
    let events = events.into_inner().unwrap();
    assert!(
        !events
            .iter()
            .any(|event| matches!(event, RunEvent::Error { .. })),
        "{sql} failed"
    );
    events
}
