use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use base64::{Engine as _, engine::general_purpose::URL_SAFE as B64URL_PADDED};
use p256::{EncodedPoint, SecretKey};
use rand::rngs::OsRng;
use rusqlite::{Connection, OptionalExtension, params};
use tracing::warn;

const SCHEMA: &str = include_str!("../../migrations/002_push.sql");

const VAPID_PRIVATE_KEY: &str = "vapid_private";

#[derive(Debug, thiserror::Error)]
pub enum PushStoreError {
    #[error("sqlite: {0}")]
    Sql(#[from] rusqlite::Error),
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("vapid key: {0}")]
    Vapid(String),
}

/// A browser push subscription row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushSubscription {
    pub endpoint: String,
    pub peer_id: String,
    pub p256dh: String,
    pub auth: String,
}

/// Persisted VAPID keypair: 32-byte private scalar + 65-byte uncompressed
/// public point (what `applicationServerKey` expects, base64url-encoded).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VapidKeys {
    pub private: [u8; 32],
    pub public: [u8; 65],
}

/// Web-push storage backed by SQLite (same file as the mesh store). Single
/// table UPSERT keyed by `endpoint` + a tiny key/value table for the VAPID
/// private key. Thread-safe via `std::sync::Mutex<Connection>` (same pattern
/// as `MeshStore`).
#[derive(Debug)]
pub struct PushStore {
    conn: Mutex<Connection>,
}

impl PushStore {
    fn connection(&self) -> MutexGuard<'_, Connection> {
        match self.conn.lock() {
            Ok(connection) => connection,
            Err(poisoned) => {
                warn!("push store mutex poisoned; recovering connection");
                let connection = poisoned.into_inner();
                self.conn.clear_poison();
                connection
            }
        }
    }

    /// Opens (or creates) the SQLite database at `path` and applies the
    /// schema migration idempotently. Creates the parent directory if needed
    /// (same semantics as `MeshStore::open`).
    pub fn open(path: impl AsRef<Path>) -> Result<Self, PushStoreError> {
        let path = path.as_ref();
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)?;
        conn.execute_batch(SCHEMA)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    /// Opens an in-memory database (for tests).
    pub fn open_in_memory() -> Result<Self, PushStoreError> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(SCHEMA)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    /// Inserts or updates the subscription keyed by `endpoint`. Returns
    /// `true` when the row was created, `false` when an existing endpoint was
    /// updated (same endpoint + different peer = update).
    pub fn upsert_subscription(
        &self,
        endpoint: &str,
        peer_id: &str,
        p256dh: &str,
        auth: &str,
    ) -> Result<bool, PushStoreError> {
        let conn = self.connection();
        let existing: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM push_subscriptions WHERE endpoint = ?1",
                params![endpoint],
                |row| row.get(0),
            )
            .optional()?;
        let now = i64::try_from(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis(),
        )
        .unwrap_or(i64::MAX);
        conn.execute(
            "INSERT INTO push_subscriptions (endpoint, peer_id, p256dh, auth, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(endpoint) DO UPDATE SET
                 peer_id = excluded.peer_id,
                 p256dh = excluded.p256dh,
                 auth = excluded.auth",
            params![endpoint, peer_id, p256dh, auth, now],
        )?;
        Ok(existing.is_none())
    }

    /// Deletes the subscription with this endpoint. Returns `true` when a row
    /// was removed.
    pub fn remove_subscription(&self, endpoint: &str) -> Result<bool, PushStoreError> {
        let conn = self.connection();
        let changed = conn.execute(
            "DELETE FROM push_subscriptions WHERE endpoint = ?1",
            params![endpoint],
        )?;
        Ok(changed > 0)
    }

    /// All subscriptions stored for `peer_id`, ordered by insertion.
    pub fn list_for_peer(&self, peer_id: &str) -> Result<Vec<PushSubscription>, PushStoreError> {
        let conn = self.connection();
        let mut stmt = conn.prepare(
            "SELECT endpoint, peer_id, p256dh, auth FROM push_subscriptions
             WHERE peer_id = ?1 ORDER BY created_at, endpoint",
        )?;
        let rows = stmt.query_map(params![peer_id], |row| {
            Ok(PushSubscription {
                endpoint: row.get(0)?,
                peer_id: row.get(1)?,
                p256dh: row.get(2)?,
                auth: row.get(3)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// Loads the VAPID private key, generating and persisting one on first
    /// call. The public key is derived from the private scalar.
    pub fn get_or_create_vapid(&self) -> Result<VapidKeys, PushStoreError> {
        let conn = self.connection();
        let stored: Option<String> = conn
            .query_row(
                "SELECT value FROM push_settings WHERE key = ?1",
                params![VAPID_PRIVATE_KEY],
                |row| row.get(0),
            )
            .optional()?;
        let stored_ref = stored.as_ref();
        let private = match stored_ref {
            Some(value) => {
                let bytes = B64URL_PADDED
                    .decode(value)
                    .map_err(|e| PushStoreError::Vapid(e.to_string()))?;
                bytes
                    .try_into()
                    .map_err(|_| PushStoreError::Vapid("private key is not 32 bytes".into()))?
            }
            None => {
                let key = SecretKey::random(&mut OsRng);
                key.to_bytes().into()
            }
        };
        let private_arr: [u8; 32] = private;
        if stored.is_none() {
            conn.execute(
                "INSERT INTO push_settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO NOTHING",
                params![VAPID_PRIVATE_KEY, B64URL_PADDED.encode(private_arr)],
            )?;
        }
        let secret = SecretKey::from_slice(&private_arr)
            .map_err(|e| PushStoreError::Vapid(e.to_string()))?;
        let public = EncodedPoint::from(secret.public_key());
        let public: [u8; 65] = public
            .as_bytes()
            .try_into()
            .map_err(|_| PushStoreError::Vapid("public point is not 65 bytes".into()))?;
        Ok(VapidKeys {
            private: private_arr,
            public,
        })
    }
}
