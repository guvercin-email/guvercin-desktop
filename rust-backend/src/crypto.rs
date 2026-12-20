use std::path::Path;

use anyhow::{anyhow, bail, Context, Result};
use chacha20poly1305::aead::{Aead, Payload};
use chacha20poly1305::{Key, KeyInit, XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use rand::RngCore;
use sha2::Sha256;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use zeroize::Zeroizing;

const MASTER_KEY_LEN: usize = 32;

const FILE_MAGIC: &[u8; 5] = b"GVCN1";
/// v1 did not authenticate the header or mark the last chunk. Still readable.
const FILE_VERSION_V1: u8 = 1;
const FILE_VERSION: u8 = 2;
const FILE_NONCE_LEN: usize = 16;
const FILE_TAG_LEN: usize = 16;
const DEFAULT_CHUNK_SIZE: usize = 64 * 1024;

#[derive(Clone)]
pub struct CryptoManager {
    master_key: Zeroizing<Vec<u8>>,
}

impl CryptoManager {
    pub fn from_raw(raw: Vec<u8>) -> Result<Self> {
        let raw = Zeroizing::new(raw);
        if raw.is_empty() {
            bail!("master key is empty");
        }
        if raw.len() != MASTER_KEY_LEN {
            bail!("stored master key has invalid length");
        }
        Ok(Self { master_key: raw })
    }

    pub async fn create_and_store() -> std::result::Result<Self, crate::keystore::KeyStoreError> {
        let mut master_key = Zeroizing::new(vec![0u8; MASTER_KEY_LEN]);
        rand::rngs::OsRng
            .try_fill_bytes(&mut master_key)
            .map_err(|e| crate::keystore::KeyStoreError::Other(e.to_string()))?;
        crate::keystore::store_master_key(&master_key).await?;
        Ok(Self { master_key })
    }

    pub fn derive_key(&self, context: &[u8]) -> Result<Zeroizing<[u8; 32]>> {
        let hk = Hkdf::<Sha256>::new(None, &self.master_key);
        let mut out = Zeroizing::new([0u8; 32]);
        hk.expand(context, out.as_mut())
            .map_err(|_| anyhow!("hkdf expand failed"))?;
        Ok(out)
    }

    /// One key for every database, so that moving or renaming it is harmless.
    /// SQLCipher still salts and IVs each file independently.
    pub fn sqlcipher_key_hex(&self) -> Result<String> {
        Ok(hex::encode(*self.derive_key(b"sqlcipher-db:v2")?))
    }

    /// Key of databases created before v2; only used to migrate them.
    pub fn legacy_sqlcipher_key_hex_for_db(&self, path: &Path) -> Result<String> {
        let info = format!("db:{}", path.display());
        let key = self.derive_key(info.as_bytes())?;
        Ok(hex::encode(*key))
    }

    pub fn file_key(&self, purpose: &str) -> Result<Zeroizing<[u8; 32]>> {
        let info = format!("file:{purpose}");
        self.derive_key(info.as_bytes())
    }
}

pub async fn encrypt_bytes_to_file(key: &[u8; 32], data: &[u8], path: &Path) -> Result<()> {
    let mut temp = path.as_os_str().to_owned();
    temp.push(format!(".{:016x}.tmp", rand::random::<u64>()));
    let temp = std::path::PathBuf::from(temp);

    let written = async {
        write_encrypted(key, data, &temp).await?;
        tokio::fs::rename(&temp, path).await?;
        Ok(())
    }
    .await;
    if written.is_err() {
        let _ = tokio::fs::remove_file(&temp).await;
    }
    written
}

async fn write_encrypted(key: &[u8; 32], data: &[u8], path: &Path) -> Result<()> {
    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(path).await?;

    let cipher = XChaCha20Poly1305::new(Key::from_slice(key));
    let base_nonce = random_file_nonce();
    let header = header_bytes(FILE_VERSION, DEFAULT_CHUNK_SIZE, &base_nonce);
    file.write_all(&header).await?;

    // Empty input still gets one (final) chunk.
    let mut chunks: Vec<&[u8]> = data.chunks(DEFAULT_CHUNK_SIZE).collect();
    if chunks.is_empty() {
        chunks.push(&[]);
    }
    for (index, chunk) in chunks.iter().enumerate() {
        let nonce = stream_nonce(&base_nonce, index as u64);
        let aad = chunk_aad(&header, index + 1 == chunks.len());
        let ciphertext = cipher
            .encrypt(
                XNonce::from_slice(&nonce),
                Payload {
                    msg: chunk,
                    aad: &aad,
                },
            )
            .map_err(|e| anyhow!("failed to encrypt file chunk: {:?}", e))?;
        write_frame(&mut file, &ciphertext).await?;
    }

    file.flush().await?;
    file.sync_all().await?;
    Ok(())
}

pub async fn decrypt_file_to_bytes(
    key: &[u8; 32],
    path: &Path,
    max_bytes: usize,
) -> Result<Vec<u8>> {
    let mut file = tokio::fs::File::open(path).await?;
    let (version, chunk_size, base_nonce) = read_encrypted_header(&mut file).await?;
    let header = header_bytes(version, chunk_size, &base_nonce);
    let cipher = XChaCha20Poly1305::new(Key::from_slice(key));

    let mut counter: u64 = 0;
    let mut out = Vec::new();
    let frame_limit = chunk_size.min(max_bytes) + FILE_TAG_LEN;
    let mut next = read_frame(&mut file, frame_limit).await?;
    if next.is_none() {
        bail!("encrypted file is truncated");
    }
    while let Some(ciphertext) = next {
        next = read_frame(&mut file, frame_limit).await?;
        let nonce = stream_nonce(&base_nonce, counter);
        let aad = if version == FILE_VERSION_V1 {
            Vec::new()
        } else {
            chunk_aad(&header, next.is_none())
        };
        let plaintext = cipher
            .decrypt(
                XNonce::from_slice(&nonce),
                Payload {
                    msg: &ciphertext,
                    aad: &aad,
                },
            )
            .map_err(|e| anyhow!("failed to decrypt file chunk: {:?}", e))?;
        if plaintext.len() > max_bytes - out.len() {
            bail!("decrypted file exceeds its size limit");
        }
        out.extend_from_slice(&plaintext);
        counter = counter.saturating_add(1);
    }

    Ok(out)
}

fn header_bytes(version: u8, chunk_size: usize, base_nonce: &[u8; FILE_NONCE_LEN]) -> Vec<u8> {
    let mut header = FILE_MAGIC.to_vec();
    header.push(version);
    header.extend_from_slice(&(chunk_size as u32).to_be_bytes());
    header.extend_from_slice(base_nonce);
    header
}

fn chunk_aad(header: &[u8], is_final: bool) -> Vec<u8> {
    let mut aad = header.to_vec();
    aad.push(u8::from(is_final));
    aad
}

fn random_file_nonce() -> [u8; FILE_NONCE_LEN] {
    let mut out = [0u8; FILE_NONCE_LEN];
    rand::thread_rng().fill_bytes(&mut out);
    out
}

fn stream_nonce(base: &[u8; FILE_NONCE_LEN], counter: u64) -> [u8; 24] {
    let mut nonce = [0u8; 24];
    nonce[..FILE_NONCE_LEN].copy_from_slice(base);
    nonce[FILE_NONCE_LEN..].copy_from_slice(&counter.to_be_bytes());
    nonce
}

async fn read_encrypted_header<R: AsyncRead + Unpin>(
    reader: &mut R,
) -> Result<(u8, usize, [u8; FILE_NONCE_LEN])> {
    let mut magic = [0u8; FILE_MAGIC.len()];
    reader.read_exact(&mut magic).await?;
    if &magic != FILE_MAGIC {
        bail!("invalid encrypted file header");
    }

    let mut version = [0u8; 1];
    reader.read_exact(&mut version).await?;
    if version[0] != FILE_VERSION && version[0] != FILE_VERSION_V1 {
        bail!("unsupported encrypted file version");
    }

    let mut chunk_buf = [0u8; 4];
    reader.read_exact(&mut chunk_buf).await?;
    let chunk_size = u32::from_be_bytes(chunk_buf) as usize;
    if chunk_size == 0 || chunk_size > (1024 * 1024 * 16) {
        bail!("invalid encrypted file chunk size");
    }

    let mut base_nonce = [0u8; FILE_NONCE_LEN];
    reader.read_exact(&mut base_nonce).await?;

    Ok((version[0], chunk_size, base_nonce))
}

async fn write_frame<W: AsyncWrite + Unpin>(writer: &mut W, frame: &[u8]) -> Result<()> {
    let len = u32::try_from(frame.len()).context("frame length overflow")?;
    writer.write_all(&len.to_be_bytes()).await?;
    writer.write_all(frame).await?;
    Ok(())
}

async fn read_frame<R: AsyncRead + Unpin>(reader: &mut R, max: usize) -> Result<Option<Vec<u8>>> {
    let mut len_buf = [0u8; 4];
    if !read_exact_or_eof(reader, &mut len_buf).await? {
        return Ok(None);
    }

    let len = u32::from_be_bytes(len_buf) as usize;
    if len == 0 || len > max {
        bail!("invalid encrypted frame length");
    }

    let mut frame = vec![0u8; len];
    reader.read_exact(&mut frame).await?;
    Ok(Some(frame))
}

async fn read_exact_or_eof<R: AsyncRead + Unpin>(reader: &mut R, buf: &mut [u8]) -> Result<bool> {
    let mut read = 0;
    while read < buf.len() {
        let n = reader.read(&mut buf[read..]).await?;
        if n == 0 {
            if read == 0 {
                return Ok(false);
            }
            bail!("unexpected eof while reading encrypted frame");
        }
        read += n;
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: [u8; 32] = [9; 32];

    fn scratch() -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("guvercin-crypto-{:016x}", rand::random::<u64>()));
        std::fs::create_dir(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn truncation_and_header_tampering_are_detected() {
        let dir = scratch();
        let path = dir.join("file");
        let data = vec![5; DEFAULT_CHUNK_SIZE * 2 + 7];
        encrypt_bytes_to_file(&KEY, &data, &path).await.unwrap();
        assert_eq!(
            decrypt_file_to_bytes(&KEY, &path, usize::MAX)
                .await
                .unwrap(),
            data
        );
        assert_eq!(
            std::fs::read_dir(&dir).unwrap().count(),
            1,
            "no temporary file left"
        );

        let good = std::fs::read(&path).unwrap();
        let header = 26;
        let frame = 4 + DEFAULT_CHUNK_SIZE + FILE_TAG_LEN;
        let mut bad: Vec<Vec<u8>> = [header, header + frame, header + 2 * frame, good.len() - 1]
            .iter()
            .map(|&len| good[..len].to_vec())
            .collect();
        for (offset, value) in [(5, FILE_VERSION_V1), (9, 1), (10, good[10] ^ 1)] {
            let mut copy = good.clone();
            copy[offset] = value;
            bad.push(copy);
        }
        for bytes in bad {
            std::fs::write(&path, &bytes).unwrap();
            assert!(
                decrypt_file_to_bytes(&KEY, &path, usize::MAX)
                    .await
                    .is_err(),
                "{} bytes",
                bytes.len()
            );
        }

        encrypt_bytes_to_file(&KEY, &[], &path).await.unwrap();
        assert!(decrypt_file_to_bytes(&KEY, &path, usize::MAX)
            .await
            .unwrap()
            .is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn version_one_requires_at_least_one_authenticated_frame() {
        let dir = scratch();
        let path = dir.join("avatar");
        let header = header_bytes(FILE_VERSION_V1, DEFAULT_CHUNK_SIZE, &[0; FILE_NONCE_LEN]);
        std::fs::write(&path, header).unwrap();
        assert!(decrypt_file_to_bytes(&KEY, &path, usize::MAX)
            .await
            .is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn version_one_files_stay_readable() {
        let dir = scratch();
        let path = dir.join("file");
        let nonce = [1; FILE_NONCE_LEN];
        let mut bytes = header_bytes(FILE_VERSION_V1, DEFAULT_CHUNK_SIZE, &nonce);
        let ciphertext = XChaCha20Poly1305::new(Key::from_slice(&KEY))
            .encrypt(
                XNonce::from_slice(&stream_nonce(&nonce, 0)),
                &b"old avatar"[..],
            )
            .unwrap();
        write_frame(&mut bytes, &ciphertext).await.unwrap();
        std::fs::write(&path, bytes).unwrap();
        assert_eq!(
            decrypt_file_to_bytes(&KEY, &path, usize::MAX)
                .await
                .unwrap(),
            b"old avatar"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[tokio::test]
    async fn decrypted_size_limit_covers_the_entire_file() {
        let path =
            std::env::temp_dir().join(format!("guv-file-limit-{:016x}", rand::random::<u64>()));
        let data = vec![42; DEFAULT_CHUNK_SIZE + 1];
        encrypt_bytes_to_file(&KEY, &data, &path).await.unwrap();
        assert!(decrypt_file_to_bytes(&KEY, &path, DEFAULT_CHUNK_SIZE)
            .await
            .is_err());
        assert_eq!(
            decrypt_file_to_bytes(&KEY, &path, data.len())
                .await
                .unwrap(),
            data
        );
        tokio::fs::remove_file(path).await.unwrap();
    }
}
