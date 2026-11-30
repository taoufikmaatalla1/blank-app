"""Shared database through the TASOH Seller server on Hostinger.

When PILOT_REMOTE_URL is set (for example in the Streamlit secrets), pilot.db reads and
writes through the server's /api/db instead of a local SQLite file, so the Streamlit app
and the owner's AI agent (MCP) work on the same data. PILOT_REMOTE_TOKEN is the server's
secret token.
"""

from __future__ import annotations

import os

import httpx

_client: httpx.Client | None = None


class RemoteError(RuntimeError):
    pass


def enabled() -> bool:
    return bool(os.environ.get("PILOT_REMOTE_URL"))


def _http() -> httpx.Client:
    global _client
    if _client is None:
        _client = httpx.Client(timeout=30)
    return _client


def call(op: str, **payload):
    base = os.environ["PILOT_REMOTE_URL"].rstrip("/")
    token = os.environ.get("PILOT_REMOTE_TOKEN", "")
    try:
        r = _http().post(f"{base}/api/db", json={"op": op, **payload}, headers={"X-API-Key": token})
    except httpx.HTTPError as e:
        raise RemoteError(f"Cannot reach the TASOH Seller server: {e}") from e
    if r.status_code == 401:
        raise RemoteError("The TASOH Seller server refused the token (check PILOT_REMOTE_TOKEN).")
    try:
        data = r.json()
    except ValueError:
        raise RemoteError(f"The TASOH Seller server answered HTTP {r.status_code}.") from None
    if not data.get("ok"):
        raise RemoteError(data.get("error") or f"Server error {r.status_code}")
    return data.get("result")
