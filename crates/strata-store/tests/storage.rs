use std::fs;

use strata_core::{CoreError, Profile, Secret};
use strata_store::{ConfigStore, Database, HistoryEntry, HistoryStatus, Keychain, Paths, Source};

const PROFILE: &str = r#"
id = "0193a0c2-5555-7000-8000-999999999999"
name = "Pagila"
kind = "postgres"
host = "postgres"
port = 5432
database = "pagila"
user = "postgres"
secret = "prompt"
"#;

fn profile() -> Profile {
    toml::from_str(PROFILE).expect("profile")
}

#[test]
fn profile_and_settings_edits_preserve_comments_and_reject_duplicates() {
    let directory = tempfile::tempdir().expect("tempdir");
    let paths = Paths::under(directory.path().into());
    let store = ConfigStore::new(paths.config.clone());
    assert!(store.load().expect("fresh config").connections.is_empty());
    let mut profile = profile();
    store.save_profile(&profile).expect("save profile");
    let initial = fs::read_to_string(&paths.config).expect("read config");
    let commented = format!(
        "# Profile comments\n{}",
        initial.replace("port = 5432", "port = 5432 # local tunnel")
    );
    fs::write(&paths.config, &commented).expect("commented config");
    profile.port = 15432;
    store.save_profile(&profile).expect("update profile");
    let updated = fs::read_to_string(&paths.config).expect("updated");
    assert!(updated.starts_with("# Profile comments"));
    assert!(updated.contains("port = 15432 # local tunnel"));
    let mut settings = store.load().expect("load").settings;
    settings.fetch_size = 75;
    store.save_settings(&settings).expect("save settings");
    assert_eq!(store.load().expect("round trip").settings.fetch_size, 75);

    let mut duplicate = profile.clone();
    duplicate.id = "0193a0c2-5555-7000-8000-999999999998"
        .parse()
        .expect("second ID");
    assert!(matches!(
        store.save_profile(&duplicate),
        Err(CoreError::Config { .. })
    ));
    assert_eq!(store.load().expect("original remains").connections.len(), 1);
    store
        .delete_profile(&profile.id.to_string())
        .expect("delete");
    assert!(
        store
            .load()
            .expect("empty profile list")
            .connections
            .is_empty()
    );
}

#[test]
fn invalid_secret_values_are_never_persisted_or_displayed() {
    let directory = tempfile::tempdir().expect("tempdir");
    let paths = Paths::under(directory.path().into());
    let store = ConfigStore::new(paths.config.clone());
    let mut profile = profile();
    let sample = "example-password";
    let secret = Secret::new(sample.into());
    assert_eq!(format!("{secret} {secret:?}"), "[redacted] [redacted]");
    assert!(Keychain::resolve(&profile, None).is_err());
    assert_eq!(
        Keychain::resolve(&profile, Some(secret))
            .expect("prompted value")
            .expose(),
        sample
    );
    profile.secret = sample.into();
    assert!(store.save_profile(&profile).is_err());
    assert!(!paths.config.exists());
    fs::write(
        &paths.config,
        format!("version = 1\npassword = \"{sample}\""),
    )
    .expect("invalid external edit");
    assert!(
        !store
            .load()
            .expect_err("invalid config")
            .to_string()
            .contains(sample)
    );
}

#[test]
fn sqlite_migrations_are_repeatable_and_history_prunes_per_connection() {
    let directory = tempfile::tempdir().expect("tempdir");
    let paths = Paths::under(directory.path().into());
    let mut db = Database::open(&paths.database).expect("open");
    let mut entry = HistoryEntry {
        connection_id: "one".into(),
        source: Source::Ui,
        sql: "SELECT 1".into(),
        started_at: 0,
        duration_ms: 2,
        rows: 1,
        status: HistoryStatus::Ok,
        error: None,
    };
    rusqlite::Connection::open(&paths.database).expect("bulk fixture").execute_batch(
         "WITH RECURSIVE n(value) AS (SELECT 0 UNION ALL SELECT value + 1 FROM n WHERE value < 9999)
          INSERT INTO history (conn_id, source, sql, started_at, duration_ms, rows, status)
          SELECT 'one', 'ui', 'SELECT 1', value, 2, 1, 'ok' FROM n;"
    ).expect("seed history");
    for timestamp in 10_000..10_004 {
        entry.started_at = timestamp;
        db.record_history(&entry).expect("record");
    }
    entry.connection_id = "two".into();
    db.record_history(&entry).expect("other connection");
    drop(db);

    let reader = Database::open(&paths.database).expect("open existing");
    let history = reader.history("one", 10_004).expect("history");
    assert_eq!(history.len(), 10_000);
    assert_eq!(history.first().expect("newest").started_at, 10_003);
    assert_eq!(history.last().expect("oldest retained").started_at, 4);
    assert_eq!(reader.history("two", 10).expect("other history"), [entry]);
}

#[test]
fn query_history_paginates_filters_and_orders_across_connections() {
    let directory = tempfile::tempdir().expect("tempdir");
    let paths = Paths::under(directory.path().into());
    let mut db = Database::open(&paths.database).expect("open");
    let entries = [
        (
            "one",
            "SELECT * FROM customers WHERE name LIKE '%ada%'",
            100,
        ),
        ("two", "SELECT count(*) FROM orders", 200),
        ("one", "SELECT * FROM films WHERE title LIKE '%100%'", 300),
        ("two", "SELECT * FROM actors", 400),
    ];
    for (conn, sql, started_at) in entries {
        db.record_history(&HistoryEntry {
            connection_id: conn.into(),
            source: Source::Ui,
            sql: sql.into(),
            started_at,
            duration_ms: 5,
            rows: 10,
            status: HistoryStatus::Ok,
            error: None,
        })
        .expect("record");
    }

    let first_page = db.query_history(None, None, 0, 2).expect("first page");
    assert_eq!(first_page.total, 4);
    assert!(first_page.has_more);
    assert_eq!(
        first_page
            .items
            .iter()
            .map(|r| (r.entry.connection_id.as_str(), r.entry.started_at))
            .collect::<Vec<_>>(),
        [("two", 400), ("one", 300)]
    );

    let second_page = db.query_history(None, None, 2, 2).expect("second page");
    assert_eq!(second_page.total, 4);
    assert!(!second_page.has_more);
    assert_eq!(
        second_page
            .items
            .iter()
            .map(|r| r.entry.started_at)
            .collect::<Vec<_>>(),
        [200, 100]
    );

    let scoped = db
        .query_history(Some("one"), Some("%ada%"), 0, 10)
        .expect("literal percent search");
    assert_eq!(scoped.total, 1);
    assert!(!scoped.has_more);
    assert_eq!(
        scoped.items[0].entry.sql,
        "SELECT * FROM customers WHERE name LIKE '%ada%'"
    );
}

#[test]
fn saved_queries_persist_independently_and_support_crud_and_search() {
    let directory = tempfile::tempdir().expect("tempdir");
    let paths = Paths::under(directory.path().into());
    let db = Database::open(&paths.database).expect("open");

    assert!(
        db.create_saved_query("q0", Some("one"), "   ", "SELECT 1", 10)
            .is_err()
    );
    assert!(
        db.create_saved_query("q0", Some("one"), "Empty SQL", "   ", 10)
            .is_err()
    );

    let first = db
        .create_saved_query(
            "q1",
            Some("one"),
            "  Active users  ",
            "SELECT * FROM users;",
            100,
        )
        .expect("create first");
    assert_eq!(first.title, "Active users");
    assert_eq!(first.created_at, 100);
    assert_eq!(first.updated_at, 100);

    let second = db
        .create_saved_query(
            "q2",
            Some("two"),
            "Order totals",
            "SELECT sum(total) FROM orders;",
            200,
        )
        .expect("create second");
    assert_eq!(second.connection_id.as_deref(), Some("two"));

    let all = db.list_saved_queries(None, None).expect("list all");
    assert_eq!(
        all.iter().map(|q| q.id.as_str()).collect::<Vec<_>>(),
        ["q2", "q1"]
    );

    let updated = db
        .update_saved_query(
            "q1",
            "VIP users",
            "SELECT * FROM users WHERE vip = true;",
            300,
        )
        .expect("update");
    assert_eq!(updated.title, "VIP users");
    assert_eq!(updated.created_at, 100);
    assert_eq!(updated.updated_at, 300);
    assert_eq!(updated.connection_id.as_deref(), Some("one"));

    let reordered = db.list_saved_queries(None, None).expect("list reordered");
    assert_eq!(
        reordered.iter().map(|q| q.id.as_str()).collect::<Vec<_>>(),
        ["q1", "q2"]
    );

    let by_title = db
        .list_saved_queries(None, Some("vip"))
        .expect("search by title");
    assert_eq!(by_title.len(), 1);
    assert_eq!(by_title[0].id, "q1");

    let by_conn = db
        .list_saved_queries(Some("two"), None)
        .expect("filter by connection");
    assert_eq!(by_conn.len(), 1);
    assert_eq!(by_conn[0].id, "q2");

    db.delete_saved_query("q1").expect("delete");
    assert_eq!(
        db.list_saved_queries(None, None).expect("remaining").len(),
        1
    );
    assert!(
        db.update_saved_query("q1", "Missing", "SELECT 1", 400)
            .is_err()
    );
}

#[tokio::test]
async fn watcher_keeps_last_good_config_after_an_invalid_edit() {
    let directory = tempfile::tempdir().expect("tempdir");
    let paths = Paths::under(directory.path().into());
    let store = ConfigStore::new(paths.config.clone());
    store.save_profile(&profile()).expect("initial config");
    let watched = store.watch().expect("watch config");
    let mut updates = watched.updates();
    fs::write(&paths.config, "version = invalid").expect("external edit");
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while updates.borrow().error.is_none() {
            updates.changed().await.expect("watch still active");
        }
    })
    .await
    .expect("invalid edit reported");
    assert_eq!(updates.borrow().config.connections[0].name, "Pagila");
    fs::write(&paths.config, "version = 1\n").expect("repaired config");
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while updates.borrow().error.is_some() {
            updates.changed().await.expect("watch still active");
        }
    })
    .await
    .expect("valid edit reported");
    assert!(updates.borrow().config.connections.is_empty());
}

#[test]
fn session_modes_are_per_profile_and_old_configs_stay_independent() {
    use strata_core::SessionMode;
    let tmp = tempfile::tempdir().unwrap();
    let store = ConfigStore::new(tmp.path().join("config.toml"));
    let mut saved = profile();
    assert_eq!(saved.options.session_mode, SessionMode::Independent);
    saved.options.session_mode = SessionMode::Shared;
    store.save_profile(&saved).unwrap();
    saved.id = "0193a0c2-5555-7000-8000-999999999998".parse().unwrap();
    saved.name = "Warehouse".into();
    saved.options.session_mode = SessionMode::Pool;
    for invalid in [None, Some(0), Some(101)] {
        saved.options.pool_size = invalid;
        assert!(store.save_profile(&saved).is_err());
    }
    saved.options.pool_size = Some(3);
    store.save_profile(&saved).unwrap();
    let profiles = store.load().unwrap().connections;
    assert_eq!(profiles[0].options.session_mode, SessionMode::Shared);
    assert_eq!(profiles[1].options.session_mode, SessionMode::Pool);
    assert_eq!(profiles[1].options.pool_size, Some(3));
}

#[test]
fn notification_toast_duration_defaults_to_3s_and_validates_bounds() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let store = ConfigStore::new(tmp.path().join("config.toml"));
    let mut settings = store.load().expect("default config").settings;
    assert_eq!(settings.notify_toast_duration_s, 3);

    settings.notify_toast_duration_s = 7;
    store.save_settings(&settings).expect("save valid duration");
    assert_eq!(
        store
            .load()
            .expect("reload")
            .settings
            .notify_toast_duration_s,
        7
    );

    for invalid in [0, 61] {
        settings.notify_toast_duration_s = invalid;
        assert!(matches!(
            store.save_settings(&settings),
            Err(CoreError::Config { .. })
        ));
    }
    assert_eq!(
        store
            .load()
            .expect("unchanged after invalid save")
            .settings
            .notify_toast_duration_s,
        7
    );
}
