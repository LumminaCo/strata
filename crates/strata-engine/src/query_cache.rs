use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};

use strata_core::{Cell, ColumnMeta};
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::now_ms;

const MAX_SINGLE_ENTRY_BYTES: usize = 16 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum CacheMode {
    Statement,
    Explain,
    /// The Data section of a table. The only mode that may hold just the first rows.
    Table,
}

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub struct QueryCacheKey {
    pub connection_id: Uuid,
    pub database: String,
    pub resolution_path: Vec<String>,
    pub mode: CacheMode,
    pub row_cap: usize,
    pub sql: String,
}

#[derive(Clone, Debug)]
pub struct CachedQueryResult {
    pub columns: Vec<ColumnMeta>,
    pub rows: Vec<Vec<Cell>>,
    pub capped: bool,
    pub more: bool,
    pub messages: Vec<(String, String)>,
    pub original_elapsed_ms: u32,
    pub cached_at_ms: i64,
}

#[derive(Clone, Debug)]
pub struct CachedQueryHit {
    pub result: Arc<CachedQueryResult>,
    pub cached_at_ms: i64,
    pub expires_at_ms: i64,
}

struct CacheEntry {
    result: Arc<CachedQueryResult>,
    stored_at: Instant,
    bytes: usize,
    last_used: u64,
}

#[derive(Default)]
struct CacheState {
    entries: HashMap<QueryCacheKey, CacheEntry>,
    total_bytes: usize,
    seq: u64,
}

#[derive(Default)]
pub struct QueryCache {
    state: Mutex<CacheState>,
}

impl QueryCache {
    pub async fn get(&self, key: &QueryCacheKey, ttl: Duration) -> Option<CachedQueryHit> {
        if ttl.is_zero() {
            return None;
        }
        let mut state = self.state.lock().await;
        let expired = state
            .entries
            .get(key)
            .is_some_and(|entry| entry.stored_at.elapsed() >= ttl);
        if expired {
            if let Some(removed) = state.entries.remove(key) {
                state.total_bytes = state.total_bytes.saturating_sub(removed.bytes);
            }
            return None;
        }
        state.seq = state.seq.wrapping_add(1);
        let seq = state.seq;
        let entry = state.entries.get_mut(key)?;
        entry.last_used = seq;
        let remaining_ms = ttl
            .saturating_sub(entry.stored_at.elapsed())
            .as_millis()
            .min(i64::MAX as u128) as i64;
        Some(CachedQueryHit {
            cached_at_ms: entry.result.cached_at_ms,
            expires_at_ms: now_ms().saturating_add(remaining_ms),
            result: Arc::clone(&entry.result),
        })
    }

    pub async fn put(
        &self,
        key: QueryCacheKey,
        result: CachedQueryResult,
        ttl: Duration,
        max_bytes: usize,
    ) {
        if ttl.is_zero() || max_bytes == 0 {
            return;
        }
        let bytes = estimate_key_bytes(&key).saturating_add(estimate_result_bytes(&result));
        let single_cap = (max_bytes / 2).clamp(1, MAX_SINGLE_ENTRY_BYTES);
        if bytes > single_cap {
            return;
        }
        let mut state = self.state.lock().await;
        prune_expired(&mut state, ttl);
        if let Some(previous) = state.entries.remove(&key) {
            state.total_bytes = state.total_bytes.saturating_sub(previous.bytes);
        }
        state.seq = state.seq.wrapping_add(1);
        let seq = state.seq;
        state.total_bytes = state.total_bytes.saturating_add(bytes);
        state.entries.insert(
            key.clone(),
            CacheEntry {
                result: Arc::new(result),
                stored_at: Instant::now(),
                bytes,
                last_used: seq,
            },
        );
        while state.total_bytes > max_bytes {
            let victim = state
                .entries
                .iter()
                .filter(|(candidate, _)| *candidate != &key)
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(candidate, _)| candidate.clone());
            let Some(victim) = victim else {
                break;
            };
            if let Some(removed) = state.entries.remove(&victim) {
                state.total_bytes = state.total_bytes.saturating_sub(removed.bytes);
            }
        }
    }

    pub async fn invalidate_database(&self, connection_id: Uuid, database: &str) {
        let mut state = self.state.lock().await;
        let CacheState {
            entries,
            total_bytes,
            ..
        } = &mut *state;
        entries.retain(|key, entry| {
            // Table entries hold the requested database, which a server may report differently.
            let remove = key.connection_id == connection_id
                && (key.database == database || key.mode == CacheMode::Table);
            if remove {
                *total_bytes = total_bytes.saturating_sub(entry.bytes);
            }
            !remove
        });
    }

    pub async fn invalidate_connection(&self, connection_id: Uuid) {
        let mut state = self.state.lock().await;
        let CacheState {
            entries,
            total_bytes,
            ..
        } = &mut *state;
        entries.retain(|key, entry| {
            let remove = key.connection_id == connection_id;
            if remove {
                *total_bytes = total_bytes.saturating_sub(entry.bytes);
            }
            !remove
        });
    }

    pub async fn clear(&self) {
        let mut state = self.state.lock().await;
        state.entries.clear();
        state.total_bytes = 0;
    }
}

fn prune_expired(state: &mut CacheState, ttl: Duration) {
    let CacheState {
        entries,
        total_bytes,
        ..
    } = state;
    entries.retain(|_, entry| {
        let keep = entry.stored_at.elapsed() < ttl;
        if !keep {
            *total_bytes = total_bytes.saturating_sub(entry.bytes);
        }
        keep
    });
}

fn estimate_key_bytes(key: &QueryCacheKey) -> usize {
    64 + key.database.len()
        + key.sql.len()
        + key
            .resolution_path
            .iter()
            .map(|part| part.len() + 24)
            .sum::<usize>()
}

fn estimate_result_bytes(result: &CachedQueryResult) -> usize {
    let columns: usize = result
        .columns
        .iter()
        .map(|col| {
            64 + col.name.len()
                + col.db_type.len()
                + col.foreign_key.as_ref().map_or(0, |fk| {
                    48 + fk.schema.len() + fk.table.len() + fk.column.len()
                })
        })
        .sum();
    let rows: usize = result
        .rows
        .iter()
        .map(|row| {
            24 + row
                .iter()
                .map(|cell| match cell {
                    Cell::Text(text) => 24 + text.len(),
                    Cell::Null | Cell::Bool(_) | Cell::Int(_) | Cell::Float(_) => 24,
                })
                .sum::<usize>()
        })
        .sum();
    let messages: usize = result
        .messages
        .iter()
        .map(|(level, text)| 48 + level.len() + text.len())
        .sum();
    64 + columns + rows + messages
}

#[cfg(test)]
mod tests {
    use strata_core::CellKind;

    use super::*;

    fn sample_key(connection_id: Uuid, database: &str, sql: &str) -> QueryCacheKey {
        QueryCacheKey {
            connection_id,
            database: database.into(),
            resolution_path: vec!["public".into()],
            mode: CacheMode::Statement,
            row_cap: 200_000,
            sql: sql.into(),
        }
    }

    fn sample_result(text: &str) -> CachedQueryResult {
        CachedQueryResult {
            columns: vec![ColumnMeta {
                name: "v".into(),
                db_type: "text".into(),
                kind: CellKind::Text,
                nullable: Some(false),
                table_oid: None,
                column_id: None,
                foreign_key: None,
            }],
            rows: vec![vec![Cell::Text(text.into())]],
            capped: false,
            more: false,
            messages: Vec::new(),
            original_elapsed_ms: 42,
            cached_at_ms: now_ms(),
        }
    }

    #[tokio::test]
    async fn caches_evicts_lru_and_invalidates_by_scope() {
        let cache = QueryCache::default();
        let conn_a = Uuid::now_v7();
        let conn_b = Uuid::now_v7();
        let ttl = Duration::from_secs(60);

        let key1 = sample_key(conn_a, "db1", "SELECT 1");
        let key2 = sample_key(conn_a, "db1", "SELECT 2");
        let key3 = sample_key(conn_a, "db2", "SELECT 3");
        let key4 = sample_key(conn_b, "db1", "SELECT 4");

        // Size budget allows 2 entries (~300 bytes each), evicting least-recently-used on 3rd.
        let r1 = sample_result("alpha");
        let entry_size = estimate_key_bytes(&key1) + estimate_result_bytes(&r1);
        let max_bytes = entry_size * 2 + 128;

        cache.put(key1.clone(), r1, ttl, max_bytes).await;
        cache
            .put(key2.clone(), sample_result("beta"), ttl, max_bytes)
            .await;

        // Touch key1 so key2 becomes the LRU victim.
        let hit1 = cache.get(&key1, ttl).await.expect("key1 hit");
        assert_eq!(hit1.result.original_elapsed_ms, 42);
        assert!(hit1.expires_at_ms >= hit1.cached_at_ms);

        cache
            .put(key3.clone(), sample_result("gamma"), ttl, max_bytes)
            .await;
        assert!(cache.get(&key2, ttl).await.is_none());
        assert!(cache.get(&key1, ttl).await.is_some());
        assert!(cache.get(&key3, ttl).await.is_some());

        // Database invalidation only drops conn_a/db1.
        cache.invalidate_database(conn_a, "db1").await;
        assert!(cache.get(&key1, ttl).await.is_none());
        assert!(cache.get(&key3, ttl).await.is_some());

        // Table entries go too, whatever name their database was requested by.
        let table = QueryCacheKey {
            mode: CacheMode::Table,
            ..sample_key(conn_a, "DB1", "SELECT 1")
        };
        cache
            .put(table.clone(), sample_result("table"), ttl, max_bytes)
            .await;
        assert!(cache.get(&table, ttl).await.is_some());
        cache.invalidate_database(conn_a, "db1").await;
        assert!(cache.get(&table, ttl).await.is_none());

        // Connection invalidation drops remaining conn_a entries, keeps conn_b.
        cache
            .put(key4.clone(), sample_result("delta"), ttl, max_bytes * 4)
            .await;
        cache.invalidate_connection(conn_a).await;
        assert!(cache.get(&key3, ttl).await.is_none());
        assert!(cache.get(&key4, ttl).await.is_some());
    }

    #[tokio::test]
    async fn expires_entries_past_ttl() {
        let cache = QueryCache::default();
        let key = sample_key(Uuid::now_v7(), "db", "SELECT 1");
        let ttl = Duration::from_millis(20);
        cache
            .put(key.clone(), sample_result("short"), ttl, 1024 * 1024)
            .await;
        assert!(cache.get(&key, ttl).await.is_some());
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(cache.get(&key, ttl).await.is_none());
    }
}
