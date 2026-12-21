use serde::Serialize;
use strata_core::{ColumnMeta, DbKind, Object, Result, preview_rows};
use strata_engine::{CachedQueryHit, wire_rows};
use strata_sql::{Dialect, relation_at};
use ts_rs::TS;
use uuid::Uuid;

use crate::{AppService, CacheMode, CatalogScope, QueryCacheKey, WireCell};

#[derive(Serialize, TS)]
pub struct ResolvedObject {
    pub database: String,
    pub object: Object,
    pub column: Option<String>,
}

#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CachedTableData {
    #[ts(type = "ColumnMeta[]")]
    pub columns: Vec<ColumnMeta>,
    #[ts(type = "Cell[][]")]
    pub rows: Vec<Vec<WireCell>>,
    pub more: bool,
    pub capped: bool,
    #[ts(type = "number")]
    pub cached_at: i64,
    #[ts(type = "number")]
    pub expires_at: i64,
    pub original_elapsed_ms: u32,
}

impl From<CachedQueryHit> for CachedTableData {
    fn from(hit: CachedQueryHit) -> Self {
        let result = &hit.result;
        Self {
            columns: result.columns.clone(),
            rows: wire_rows(preview_rows(&result.columns, &result.rows)),
            more: result.more,
            capped: result.capped,
            cached_at: hit.cached_at_ms,
            expires_at: hit.expires_at_ms,
            original_elapsed_ms: result.original_elapsed_ms,
        }
    }
}

impl AppService {
    pub(crate) async fn resolve_at(
        &self,
        scope: &CatalogScope,
        session_id: Option<Uuid>,
        schema: Option<&str>,
        text: &str,
        offset: u32,
    ) -> Result<Option<ResolvedObject>> {
        let profile = self.engine.profile(scope.connection_id)?;
        let dialect = dialect(profile.kind);
        let Some(reference) = relation_at(text, offset, dialect) else {
            return Ok(None);
        };
        let mut target = scope.clone();
        let mut parts = reference.parts;
        if parts.len() == 3 && dialect == Dialect::SqlServer {
            target.database = Some(parts.remove(0));
        }
        let catalog = self.metadata.catalog(&self.engine, &target).await?;
        let mut object = None;
        if let [name] = parts.as_slice() {
            if let Some(id) = session_id
                && self
                    .session(id)
                    .await
                    .is_ok_and(|session| session.connection_id == target.connection_id)
            {
                for schema in self
                    .engine
                    .core()
                    .resolution_path(id)
                    .await
                    .unwrap_or_default()
                {
                    object = catalog
                        .resolve(&qualified(&[&schema, name], dialect))
                        .await?;
                    if object.is_some() {
                        break;
                    }
                }
            } else if let Some(schema) = schema.map(str::trim).filter(|value| !value.is_empty()) {
                object = catalog
                    .resolve(&qualified(&[schema, name], dialect))
                    .await?;
            }
        }
        if object.is_none() {
            object = catalog.resolve(&qualified(&parts, dialect)).await?;
        }
        if object.is_none()
            && let [schema, name] = parts.as_slice()
        {
            let snapshot = self
                .metadata
                .snapshot(&self.engine, &target, schema.clone())
                .await?;
            object = snapshot
                .objects
                .iter()
                .find(|object| object.name == *name)
                .cloned();
        }
        let database = strata_engine::database(&self.engine, &target)?;
        Ok(object.map(|object| ResolvedObject {
            database,
            object,
            column: reference.column,
        }))
    }

    /// The stored rows of a table, read without connecting to the database.
    pub(crate) async fn cached_table(
        &self,
        scope: &CatalogScope,
        text: &str,
    ) -> Result<Option<CachedQueryHit>> {
        let settings = self.engine.config().settings;
        let kind = self.engine.profile(scope.connection_id)?.kind;
        let Some(sql) = strata_sql::cache_key_sql(text, dialect(kind)) else {
            return Ok(None);
        };
        let key = table_key(
            scope.connection_id,
            strata_engine::database(&self.engine, scope)?,
            settings.row_cap,
            sql,
        );
        Ok(self.query_cache.get(&key, settings.query_cache_ttl()).await)
    }
}

/// Inspection sessions always start on the profile's default schema, so the key needs no session.
pub(crate) fn table_key(
    connection_id: Uuid,
    database: String,
    row_cap: usize,
    sql: String,
) -> QueryCacheKey {
    QueryCacheKey {
        connection_id,
        database,
        resolution_path: Vec::new(),
        mode: CacheMode::Table,
        row_cap,
        sql,
    }
}

pub(crate) fn dialect(kind: DbKind) -> Dialect {
    match kind {
        DbKind::Postgres => Dialect::Postgres,
        DbKind::SqlServer => Dialect::SqlServer,
        DbKind::Oracle => Dialect::Oracle,
    }
}

pub(crate) fn qualified(parts: &[impl AsRef<str>], dialect: Dialect) -> String {
    parts
        .iter()
        .map(|part| {
            let name = part.as_ref();
            if dialect == Dialect::SqlServer {
                format!("[{}]", name.replace(']', "]]"))
            } else {
                format!("\"{}\"", name.replace('"', "\"\""))
            }
        })
        .collect::<Vec<_>>()
        .join(".")
}
