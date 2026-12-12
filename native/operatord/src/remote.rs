//! The remote listener: TLS 1.3 on a TCP port, for agents on other machines. Off unless operatord
//! is started with --remote ADDR (or OPERATOR_REMOTE_LISTEN). The certificate is self-signed and
//! created on first use; a device pins its SHA-256 fingerprint, which pairing hands over together
//! with the device's token. Sessions then speak the same protocol as the local socket, with the
//! remote role's narrower reach (store::remote).

use crate::server::{self, State};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::sync::Semaphore;
use tokio::time::{timeout, Duration};
use tokio_rustls::TlsAcceptor;

const MAX_CONNECTIONS: usize = 64;

#[derive(Clone, Debug)]
pub struct RemoteInfo {
    pub fingerprint: String,
    pub port: u16,
}

/// SHA-256 of the DER certificate as colon-separated uppercase hex (Node's fingerprint256 form).
pub fn fingerprint(der: &[u8]) -> String {
    aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, der).as_ref().iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(":")
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let tmp = path.with_extension("tmp");
    let _ = std::fs::remove_file(&tmp);
    let mut f = std::fs::OpenOptions::new().create_new(true).write(true).mode(0o600).open(&tmp).map_err(|e| e.to_string())?;
    f.write_all(bytes).map_err(|e| e.to_string())?;
    f.sync_all().map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

/// The listener's certificate and key, created once and kept in the daemon directory (0600), so
/// paired devices keep trusting the same fingerprint across restarts.
pub fn load_or_create(dir: &Path) -> Result<(Vec<u8>, Vec<u8>), String> {
    let (cert_path, key_path) = (dir.join("remote-cert.der"), dir.join("remote-key.der"));
    if let (Ok(c), Ok(k)) = (std::fs::read(&cert_path), std::fs::read(&key_path)) {
        return Ok((c, k));
    }
    let key = rcgen::KeyPair::generate().map_err(|e| e.to_string())?;
    let params = rcgen::CertificateParams::new(vec!["operatord".to_string()]).map_err(|e| e.to_string())?;
    let cert = params.self_signed(&key).map_err(|e| e.to_string())?;
    let (c, k) = (cert.der().to_vec(), key.serialize_der());
    write_private(&key_path, &k)?;
    write_private(&cert_path, &c)?;
    Ok((c, k))
}

pub async fn listen(addr: &str, dir: &Path, state: Arc<State>) -> Result<RemoteInfo, String> {
    let (cert, key) = load_or_create(dir)?;
    let fp = fingerprint(&cert);
    let config = rustls::ServerConfig::builder_with_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|e| e.to_string())?
        .with_no_client_auth()
        .with_single_cert(vec![CertificateDer::from(cert)], PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key)))
        .map_err(|e| e.to_string())?;
    let acceptor = TlsAcceptor::from(Arc::new(config));
    let listener = TcpListener::bind(addr).await.map_err(|e| format!("bind {addr}: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let info = RemoteInfo { fingerprint: fp, port };
    *state.remote.lock().unwrap() = Some(info.clone());
    tokio::spawn(accept_loop(listener, acceptor, state));
    Ok(info)
}

async fn accept_loop(listener: TcpListener, acceptor: TlsAcceptor, state: Arc<State>) {
    let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    loop {
        match listener.accept().await {
            Ok((tcp, _)) => {
                let Ok(permit) = slots.clone().try_acquire_owned() else {
                    continue; // at capacity: drop the connection
                };
                let (acceptor, state) = (acceptor.clone(), state.clone());
                tokio::spawn(async move {
                    let _permit = permit;
                    let _ = tcp.set_nodelay(true);
                    let Ok(Ok(tls)) = timeout(Duration::from_secs(10), acceptor.accept(tcp)).await else {
                        return;
                    };
                    state.connections.fetch_add(1, Ordering::Relaxed);
                    let _ = server::session(tls, state.clone(), true).await;
                    state.connections.fetch_sub(1, Ordering::Relaxed);
                });
            }
            Err(e) => {
                eprintln!("operatord: remote accept failed: {e}");
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}
