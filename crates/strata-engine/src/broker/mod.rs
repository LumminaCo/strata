//! Driver adapter for shared and pooled profiles. Independent sessions bypass IPC.
mod catalog;
mod server;
mod transport;

use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::{path::PathBuf, sync::Arc};
use strata_core::{
    CancelHandle, CoreError, DbConnection, DbKind, Driver, ExecEvent, ExecStream, Introspector,
    Profile, Result, Secret, ServerInfo, SessionMode, async_trait,
};
use strata_store::Paths;
use tokio::{net::TcpStream, sync::Mutex};
use tokio_util::sync::CancellationToken;
pub use transport::broker_main;
use transport::{receive, send};

pub(crate) fn route(driver: Arc<dyn Driver>, paths: &Paths) -> Arc<dyn Driver> {
    Arc::new(Router {
        driver,
        path: paths.database.with_file_name("broker-v1.json"),
    })
}

// Do not start a broker just to notify it of a profile edit.
pub(crate) async fn release_idle(paths: &Paths, id: uuid::Uuid) {
    let path = paths.database.with_file_name("broker-v1.json");
    let _ = tokio::time::timeout(std::time::Duration::from_secs(1), async {
        let mut io = transport::dial(&path).await?;
        send(&mut io, &id).await?;
        response::<()>(&mut io).await
    })
    .await;
}

struct Router {
    driver: Arc<dyn Driver>,
    path: PathBuf,
}
struct Client {
    path: PathBuf,
    profile: Profile,
    secret: Secret,
}

impl Router {
    fn client(&self, profile: &Profile, secret: &Secret) -> Arc<Client> {
        Arc::new(Client {
            path: self.path.clone(),
            profile: profile.clone(),
            secret: Secret::new(secret.expose().to_owned()),
        })
    }
}
#[async_trait]
impl Driver for Router {
    fn kind(&self) -> DbKind {
        self.driver.kind()
    }
    async fn connect(&self, p: &Profile, s: &Secret) -> Result<Box<dyn DbConnection>> {
        if p.options.session_mode == SessionMode::Independent {
            return self.driver.connect(p, s).await;
        }
        Ok(Box::new(Logical {
            client: self.client(p, s),
            settings: Settings::default(),
            transaction: None,
        }))
    }
    async fn introspector(&self, p: &Profile, s: &Secret) -> Result<Box<dyn Introspector>> {
        if p.options.session_mode == SessionMode::Independent {
            return self.driver.introspector(p, s).await;
        }
        Ok(Box::new(catalog::Remote(self.client(p, s))))
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct Settings {
    timeout: u32,
    schema: Option<String>,
    output: bool,
    explain: bool,
    cap: usize,
}
#[derive(Serialize, Deserialize)]
enum Op {
    Begin,
    Finish(bool),
    Info,
    Path,
    Ping,
    Explain(bool),
    Output(bool),
    Execute(String, usize),
    Catalog(catalog::Request),
}

type Reply = Result<serde_json::Value>;

async fn response<T: DeserializeOwned>(io: &mut TcpStream) -> Result<T> {
    decode(receive(io).await?)
}

fn decode<T: DeserializeOwned>(reply: Reply) -> Result<T> {
    serde_json::from_value(reply?).map_err(|_| CoreError::config("Invalid broker reply"))
}

impl Client {
    async fn start(&self, settings: &Settings, op: Op) -> Result<TcpStream> {
        let mut io = transport::connect(&self.path).await?;
        send(
            &mut io,
            &(&self.profile, self.secret.expose(), settings, op),
        )
        .await?;
        Ok(io)
    }
    async fn call<T: DeserializeOwned>(&self, settings: &Settings, op: Op) -> Result<T> {
        response(&mut self.start(settings, op).await?).await
    }
}

// A transaction owns exactly one socket until finish. Dropping a pending RPC
// closes that socket, so the server cannot run a later request in its place.
type Transaction = Arc<Mutex<Option<TcpStream>>>;
struct Logical {
    client: Arc<Client>,
    settings: Settings,
    transaction: Option<Transaction>,
}
impl Logical {
    async fn call<T: DeserializeOwned>(&self, op: Op) -> Result<T> {
        let Some(tx) = &self.transaction else {
            return self.client.call(&self.settings, op).await;
        };
        let mut guard = tx.lock().await;
        let mut io = guard.take().ok_or_else(|| {
            CoreError::config("Transaction disconnected. Roll back before continuing")
        })?;
        send(&mut io, &op).await?;
        let reply = receive::<Reply>(&mut io).await?;
        *guard = Some(io);
        decode(reply)
    }
}

#[async_trait]
impl DbConnection for Logical {
    fn set_row_cap(&mut self, cap: usize) {
        self.settings.cap = cap;
    }
    async fn execute(&mut self, sql: &str, cancel: CancellationToken) -> Result<ExecStream> {
        let conn = Logical {
            client: self.client.clone(),
            settings: self.settings.clone(),
            transaction: self.transaction.clone(),
        };
        let op = Op::Execute(sql.into(), self.settings.cap);
        Ok(Box::pin(async_stream::try_stream! {
            let events: Vec<ExecEvent> = tokio::select! {
                biased;
                _ = cancel.cancelled() => Err(CoreError::Cancelled),
                result = conn.call(op) => result,
            }?;
            for event in events {
                if cancel.is_cancelled() { break; }
                yield event;
            }
        }))
    }
    fn cancel_handle(&self) -> CancelHandle {
        Arc::new(|| Box::pin(async { Ok(()) }))
    }
    async fn set_read_only(&mut self, on: bool) -> Result<()> {
        if self.client.profile.read_only != on {
            return Err(CoreError::config("Reopen to change read-only mode"));
        }
        Ok(())
    }
    async fn set_statement_timeout(&mut self, ms: u32) -> Result<()> {
        self.settings.timeout = ms;
        Ok(())
    }
    async fn begin(&mut self) -> Result<()> {
        let mut io = self.client.start(&self.settings, Op::Begin).await?;
        response::<()>(&mut io).await?;
        self.transaction = Some(Arc::new(Mutex::new(Some(io))));
        Ok(())
    }
    async fn begin_cancellable(&mut self, cancel: &CancellationToken) -> Result<()> {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(CoreError::Cancelled),
            result = self.begin() => result,
        }
    }
    async fn commit(&mut self) -> Result<()> {
        self.call::<()>(Op::Finish(true)).await?;
        self.transaction = None;
        Ok(())
    }
    async fn rollback(&mut self) -> Result<()> {
        if let Some(tx) = &self.transaction
            && tx.lock().await.is_some()
        {
            self.call::<()>(Op::Finish(false)).await?;
        }
        self.transaction = None;
        Ok(())
    }
    async fn server_info(&mut self) -> Result<ServerInfo> {
        self.call(Op::Info).await
    }
    async fn resolution_path(&mut self) -> Result<Vec<String>> {
        self.call(Op::Path).await
    }
    async fn set_schema(&mut self, schema: &str) -> Result<()> {
        let old = self.settings.schema.replace(schema.into());
        if let Err(e) = self.ping().await {
            self.settings.schema = old;
            return Err(e);
        }
        Ok(())
    }
    async fn set_dbms_output(&mut self, on: bool) -> Result<()> {
        self.call::<()>(Op::Output(on)).await?;
        self.settings.output = on;
        Ok(())
    }
    async fn set_explain(&mut self, on: bool) -> Result<()> {
        self.call::<()>(Op::Explain(on)).await?;
        self.settings.explain = on;
        Ok(())
    }
    async fn ping(&mut self) -> Result<()> {
        self.call(Op::Ping).await
    }
    fn is_closed(&self) -> bool {
        false
    }
}
