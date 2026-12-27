"""Cryptographic primitives used by the local license server and provisioning."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import (
    Ed25519PrivateKey,
    Ed25519PublicKey,
)
from cryptography.hazmat.primitives.asymmetric.x25519 import (
    X25519PrivateKey,
    X25519PublicKey,
)
from cryptography.hazmat.primitives.ciphers.aead import ChaCha20Poly1305
from cryptography.hazmat.primitives.kdf.hkdf import HKDFExpand

from .constants import INFO_PREFIX


def b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def b64url_decode(text: str) -> bytes:
    padding = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode(text + padding)


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def x25519_gen():
    sk = X25519PrivateKey.generate()
    sk_raw = sk.private_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PrivateFormat.Raw,
        encryption_algorithm=serialization.NoEncryption(),
    )
    pk_raw = sk.public_key().public_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PublicFormat.Raw,
    )
    return sk, sk_raw, pk_raw


def derive_wrapping_key(
    client_pk_raw: bytes, server_pub_raw: bytes, shared_secret: bytes, version: str
) -> bytes:
    salt = client_pk_raw + server_pub_raw
    prk = hmac.new(salt, shared_secret, hashlib.sha256).digest()
    info = INFO_PREFIX + version.encode("utf-8")
    hkdf = HKDFExpand(algorithm=hashes.SHA256(), length=32, info=info)
    return hkdf.derive(prk)


def wrap_table_key(table_key: bytes, client_pk_raw: bytes, version: str):
    """Server side: wrap the 32-byte TableKey for one client ephemeral key."""
    if len(table_key) != 32:
        raise ValueError("TableKey must be 32 bytes")
    sk_srv, _sk_raw, pk_srv_raw = x25519_gen()
    client_pub = X25519PublicKey.from_public_bytes(client_pk_raw)
    shared = sk_srv.exchange(client_pub)
    if shared == b"\x00" * 32:
        raise ValueError("X25519 shared secret is all zero")
    wrapping_key = derive_wrapping_key(client_pk_raw, pk_srv_raw, shared, version)
    nonce = secrets.token_bytes(12)
    ciphertext = ChaCha20Poly1305(wrapping_key).encrypt(nonce, table_key, b"")
    return pk_srv_raw + nonce + ciphertext, pk_srv_raw


def unwrap_table_key(
    k_wrapped: bytes, local_sk_raw: bytes, local_pk_raw: bytes, version: str
) -> bytes:
    """Client side: unwrap K_wrapped (92 bytes) into the 32-byte TableKey."""
    if len(k_wrapped) != 92:
        raise ValueError(f"K_wrapped must be 92 bytes, got {len(k_wrapped)}")
    server_pub_raw = k_wrapped[0:32]
    nonce = k_wrapped[32:44]
    ciphertext = k_wrapped[44:92]
    sk = X25519PrivateKey.from_private_bytes(local_sk_raw)
    server_pub = X25519PublicKey.from_public_bytes(server_pub_raw)
    shared = sk.exchange(server_pub)
    if shared == b"\x00" * 32:
        raise ValueError("X25519 shared secret is all zero")
    wrapping_key = derive_wrapping_key(local_pk_raw, server_pub_raw, shared, version)
    table_key = ChaCha20Poly1305(wrapping_key).decrypt(nonce, ciphertext, b"")
    if len(table_key) != 32:
        raise ValueError(f"TableKey must be 32 bytes, got {len(table_key)}")
    return table_key


def ed25519_gen():
    sk = Ed25519PrivateKey.generate()
    sk_raw = sk.private_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PrivateFormat.Raw,
        encryption_algorithm=serialization.NoEncryption(),
    )
    pk_raw = sk.public_key().public_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PublicFormat.Raw,
    )
    return sk, sk_raw, pk_raw


def ed25519_sign(payload: bytes, sk_raw: bytes) -> bytes:
    return Ed25519PrivateKey.from_private_bytes(sk_raw).sign(payload)


def ed25519_verify(payload: bytes, signature: bytes, pk_raw: bytes) -> bool:
    try:
        Ed25519PublicKey.from_public_bytes(pk_raw).verify(signature, payload)
        return True
    except Exception:
        return False


def build_token(payload: dict, sk_raw: bytes) -> str:
    body = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    signature = ed25519_sign(body, sk_raw)
    return b64url_encode(body) + "." + b64url_encode(signature)


def parse_token(token: str):
    """Return (payload, payload_bytes, signature_bytes, segment_count)."""
    segments = token.split(".")
    if len(segments) != 2:
        raise ValueError(f"token must have 2 segments, got {len(segments)}")
    body = b64url_decode(segments[0])
    signature = b64url_decode(segments[1])
    return json.loads(body.decode("utf-8")), body, signature, len(segments)
