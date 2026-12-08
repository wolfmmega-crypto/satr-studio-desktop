"""Checks the license token the server signs (ES256). Only the public key is here: it can verify, never sign,
so an edited server answer, a local proxy or a patched response cannot produce a valid license."""
from __future__ import annotations

import base64
import json
import time

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature

PUBLIC_KEY_PEM = b"""-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEj67MmZKaTCVuk7UosujAwDHg5f7A
iVQGGNhOnQ6A1dJku4jigXX7BMBC0ZxNA2G4f5yUHWbVVP2KoxBmkuNBJA==
-----END PUBLIC KEY-----
"""
ISSUER = "satr-license"
_PUB = serialization.load_pem_public_key(PUBLIC_KEY_PEM)


def _b64u_dec(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def verify(token: str, key: str, hwid: str, public_key=None, now_s: float | None = None) -> dict:
    """The token's claims, or ValueError when it is forged, edited, expired or for another code or device."""
    try:
        h64, p64, s64 = token.split(".")
        header, payload, sig = json.loads(_b64u_dec(h64)), json.loads(_b64u_dec(p64)), _b64u_dec(s64)
    except Exception:
        raise ValueError("malformed") from None
    if header.get("alg") != "ES256" or len(sig) != 64:
        raise ValueError("bad_alg")
    der = encode_dss_signature(int.from_bytes(sig[:32], "big"), int.from_bytes(sig[32:], "big"))
    try:
        (public_key or _PUB).verify(der, f"{h64}.{p64}".encode(), ec.ECDSA(hashes.SHA256()))
    except InvalidSignature:
        raise ValueError("bad_signature") from None
    t = time.time() if now_s is None else now_s
    if payload.get("iss") != ISSUER or not (payload.get("nbf", 0) <= t < payload.get("exp", 0)):
        raise ValueError("expired_token")
    if payload.get("sub") != key or payload.get("hwid") != hwid:
        raise ValueError("wrong_subject")
    return payload
