use super::{Client, Op, Reply, Settings, server::encode};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::{collections::BTreeMap, sync::Arc};
use strata_core::{
    Introspector, Object, ObjectKind, ObjectKindCount, ObjectPage, Result, TableDetail,
    TableForeignKey, async_trait,
};

pub(super) struct Remote(pub Arc<Client>);
impl Remote {
    async fn ask<T: DeserializeOwned>(&self, req: Request) -> Result<T> {
        self.0.call(&Settings::default(), Op::Catalog(req)).await
    }
}
#[derive(Deserialize, Serialize)]
pub(super) enum Request {
    Databases,
    Schemas(bool),
    Objects(String, Vec<ObjectKind>),
    Counts(String),
    Page(String, Vec<ObjectKind>, Option<String>, usize, usize),
    Columns(String),
    ColumnsFor(String, Vec<Object>),
    Detail(Object),
    Keys(Object),
    Ddl(Object),
    Resolve(String),
}
use Request::*;

impl Request {
    pub async fn run(self, c: &dyn Introspector) -> Reply {
        match self {
            Databases => encode(c.databases().await?),
            Schemas(system) => encode(c.schemas(system).await?),
            Objects(s, k) => encode(c.objects(&s, &k).await?),
            Counts(s) => encode(c.object_counts(&s).await?),
            Page(s, k, q, o, n) => encode(c.objects_page(&s, &k, q.as_deref(), o, n).await?),
            Columns(s) => encode(c.column_names(&s).await?),
            ColumnsFor(s, v) => encode(c.columns_for_objects(&s, &v).await?),
            Detail(o) => encode(c.table_detail(&o).await?),
            Keys(o) => encode(c.foreign_keys(&o).await?),
            Ddl(o) => encode(c.ddl(&o).await?),
            Resolve(s) => encode(c.resolve(&s).await?),
        }
    }
}
#[async_trait]
impl Introspector for Remote {
    async fn databases(&self) -> Result<Vec<String>> {
        self.ask(Databases).await
    }
    async fn schemas(&self, system: bool) -> Result<Vec<String>> {
        self.ask(Schemas(system)).await
    }
    async fn objects(&self, s: &str, k: &[ObjectKind]) -> Result<Vec<Object>> {
        self.ask(Objects(s.into(), k.to_vec())).await
    }
    async fn object_counts(&self, s: &str) -> Result<Vec<ObjectKindCount>> {
        self.ask(Counts(s.into())).await
    }
    async fn objects_page(
        &self,
        s: &str,
        k: &[ObjectKind],
        q: Option<&str>,
        o: usize,
        n: usize,
    ) -> Result<ObjectPage> {
        self.ask(Page(s.into(), k.to_vec(), q.map(String::from), o, n))
            .await
    }
    async fn column_names(&self, s: &str) -> Result<BTreeMap<u32, Vec<String>>> {
        self.ask(Columns(s.into())).await
    }
    async fn columns_for_objects(
        &self,
        s: &str,
        objects: &[Object],
    ) -> Result<BTreeMap<u32, Vec<String>>> {
        self.ask(ColumnsFor(s.into(), objects.to_vec())).await
    }
    async fn table_detail(&self, o: &Object) -> Result<TableDetail> {
        self.ask(Detail(o.clone())).await
    }
    async fn foreign_keys(&self, o: &Object) -> Result<Vec<TableForeignKey>> {
        self.ask(Keys(o.clone())).await
    }
    async fn ddl(&self, o: &Object) -> Result<String> {
        self.ask(Ddl(o.clone())).await
    }
    async fn resolve(&self, s: &str) -> Result<Option<Object>> {
        self.ask(Resolve(s.into())).await
    }
}
