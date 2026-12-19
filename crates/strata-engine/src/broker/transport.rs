//! One local broker per Strata data directory. A private, atomically published
//! endpoint file holds independent client and server capabilities. Never send
//! credentials to a stale port until the listener has proved its identity.
use super::server::Broker;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::{
    fs::{self, File},
    io::Write,
    net::Ipv4Addr,
    path::Path,
    process::{Command, Stdio},
    time::Duration,
};
use strata_core::{CoreError, Result};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::{sleep, timeout},
};

pub(super) const MAX_FRAME: usize = 64 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
struct Endpoint {
    port: u16,
    client: [u8; 32],
    server: [u8; 32],
}

fn unavailable(_: impl std::fmt::Display) -> CoreError {
    CoreError::Connect {
        message: "Local session broker unavailable or disconnected".into(),
    }
}

pub(super) async fn send<T: Serialize>(io: &mut TcpStream, value: &T) -> Result<()> {
    let bytes = serde_json::to_vec(value).map_err(unavailable)?;
    if bytes.len() > MAX_FRAME {
        return Err(CoreError::config("Broker message exceeds 64 MiB"));
    }
    io.write_u32(bytes.len() as u32)
        .await
        .map_err(unavailable)?;
    io.write_all(&bytes).await.map_err(unavailable)
}
pub(super) async fn receive<T: DeserializeOwned>(io: &mut TcpStream) -> Result<T> {
    let length = io.read_u32().await.map_err(unavailable)? as usize;
    if length > MAX_FRAME {
        return Err(CoreError::config("Broker message exceeds 64 MiB"));
    }
    let mut bytes = vec![0; length];
    io.read_exact(&mut bytes).await.map_err(unavailable)?;
    serde_json::from_slice(&bytes).map_err(unavailable)
}

pub(super) async fn dial(path: &Path) -> Result<TcpStream> {
    let ep: Endpoint =
        serde_json::from_slice(&fs::read(path).map_err(unavailable)?).map_err(unavailable)?;
    let mut io = TcpStream::connect((Ipv4Addr::LOCALHOST, ep.port))
        .await
        .map_err(unavailable)?;
    io.set_nodelay(true).map_err(unavailable)?;
    io.write_all(&ep.client).await.map_err(unavailable)?;
    let mut proof = [0; 32];
    io.read_exact(&mut proof).await.map_err(unavailable)?;
    if proof != ep.server {
        return Err(unavailable("authentication"));
    }
    Ok(io)
}

pub(super) async fn connect(path: &Path) -> Result<TcpStream> {
    if let Ok(Ok(io)) = timeout(Duration::from_secs(1), dial(path)).await {
        return Ok(io);
    }
    let mut cmd = Command::new(std::env::current_exe().map_err(unavailable)?);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd
        .arg("--internal-broker")
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(unavailable)?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    // Concurrent starters race only for the advisory lock, never for a DB login.
    timeout(Duration::from_secs(5), async {
        loop {
            sleep(Duration::from_millis(35)).await;
            if let Ok(io) = dial(path).await {
                return io;
            }
        }
    })
    .await
    .map_err(unavailable)
}

pub async fn broker_main() -> Result<()> {
    let path = std::env::args_os()
        .nth(2)
        .map(std::path::PathBuf::from)
        .ok_or_else(|| CoreError::config("Missing broker endpoint"))?;
    if path.file_name() != Some(std::ffi::OsStr::new("broker-v1.json")) {
        return Err(CoreError::config("Invalid broker endpoint"));
    }
    let lock = File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path.with_extension("lock"))
        .map_err(unavailable)?;
    match lock.try_lock() {
        Ok(()) => (),
        Err(std::fs::TryLockError::WouldBlock) => return Ok(()),
        Err(e) => return Err(unavailable(e)),
    }
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(unavailable)?;
    let mut ep = Endpoint {
        port: listener.local_addr().map_err(unavailable)?.port(),
        client: [0; 32],
        server: [0; 32],
    };
    getrandom::fill(&mut ep.client).map_err(unavailable)?;
    getrandom::fill(&mut ep.server).map_err(unavailable)?;
    let mut tmp = tempfile::NamedTempFile::new_in(path.parent().unwrap_or(Path::new(".")))
        .map_err(unavailable)?;
    serde_json::to_writer(&mut tmp, &ep).map_err(unavailable)?;
    tmp.flush().map_err(unavailable)?;
    tmp.persist(&path).map_err(unavailable)?;
    let broker = std::sync::Arc::new(Broker::default());
    let mut clients = tokio::task::JoinSet::new();
    let mut sweep = tokio::time::interval(Duration::from_secs(2));
    let mut last_active = tokio::time::Instant::now();
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                let (mut io, _) = accepted.map_err(unavailable)?;
                io.set_nodelay(true).map_err(unavailable)?;
                let broker = broker.clone();
                clients.spawn(async move {
                    let mut token = [0; 32];
                    let read = timeout(Duration::from_secs(3), io.read_exact(&mut token)).await;
                    if matches!(read, Ok(Ok(_))) && token == ep.client
                        && io.write_all(&ep.server).await.is_ok()
                    {
                        let _ = broker.handle(io).await;
                    }
                });
            }
            _ = clients.join_next(), if !clients.is_empty() => {
                last_active = tokio::time::Instant::now();
            }
            _ = sweep.tick() => {
                broker.sweep().await;
                if clients.is_empty() && (!path.exists() || last_active.elapsed() >= Duration::from_secs(60)) {
                    break;
                }
            }
        }
    }
    let _ = fs::remove_file(path);
    Ok(())
}
