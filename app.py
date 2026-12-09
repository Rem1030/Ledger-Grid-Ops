import base64
import csv
import gzip
import hashlib
import hmac
import html
import io
import ipaddress
import json
import math
import os
import random
import re
import secrets
import shutil
import smtplib
import sqlite3
import tempfile
import textwrap
import threading
import time
import urllib.error
import urllib.request
import zlib
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from email.message import EmailMessage
from itertools import chain, islice
from urllib.parse import unquote, urlparse

import requests
from dotenv import load_dotenv
from flask import Flask, g, jsonify, make_response, redirect, render_template, request, send_file, session, url_for
from werkzeug.middleware.proxy_fix import ProxyFix
from werkzeug.security import check_password_hash, generate_password_hash
from openpyxl import Workbook, load_workbook

try:
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import A4, landscape
    from reportlab.lib.styles import getSampleStyleSheet
    from reportlab.platypus import PageBreak, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

    HAS_REPORTLAB = True
except ImportError:
    HAS_REPORTLAB = False

load_dotenv()

app = Flask(__name__, template_folder="templates", static_folder="static")
app.config["MAX_CONTENT_LENGTH"] = 100 * 1024 * 1024  # 100 MB cap for 13k+ row workbooks

# =====================================================================================
# SECURITY / AUTH (Single-user password-only access)
# =====================================================================================
IS_VERCEL = bool(os.environ.get("VERCEL") or os.environ.get("VERCEL_ENV") or os.environ.get("NOW_REGION"))
VERCEL_ENV = os.environ.get("VERCEL_ENV", "").strip().lower()
IS_PROD = os.environ.get("APP_ENV", "development").strip().lower() == "production" or VERCEL_ENV == "production"
IS_HTTPS = IS_PROD or VERCEL_ENV in ("production", "preview")
_auth_epoch = os.environ.get("AUTH_EPOCH", "1").strip() or "1"

_secret = os.environ.get("FLASK_SECRET_KEY", "")
if len(_secret) < 32:
    raise RuntimeError(
        "FLASK_SECRET_KEY is missing or too short (need 32+ chars). Generate one with: "
        'python -c "import secrets; print(secrets.token_urlsafe(48))" and put it in .env'
    )

# Deterministic boot ID shared by all serverless workers using the same FLASK_SECRET_KEY (+ AUTH_EPOCH)
SERVER_BOOT_ID = hashlib.sha256(f"{_secret}:boot:{_auth_epoch}".encode("utf-8")).hexdigest()[:16]

app.config.update(
    SECRET_KEY=_secret,
    SESSION_COOKIE_NAME="__Host-lg_session" if IS_HTTPS else "lg_session",
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SECURE=IS_HTTPS,  # True in production/preview (HTTPS only)
    SESSION_COOKIE_SAMESITE="Lax",
    PERMANENT_SESSION_LIFETIME=timedelta(hours=8),  # absolute session limit
)
if IS_VERCEL or os.environ.get("TRUSTED_PROXY", "").strip() == "1":
    # Enable behind Vercel edge proxy or ONE reverse proxy you control (nginx, Caddy, Render, etc.)
    app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1)

IDLE_TIMEOUT_SECONDS = 30 * 60
SINGLE_USER_NAME = "Owner"
SINGLE_USER_PASSWORD_HASH = "pbkdf2:sha256:600000$2db57ef09f6c301d$33c26e05f813fd95b3923a7fa838bc4fde1eb002d886f8cb08986ec427a18b2a"
PUBLIC_ENDPOINTS = {
    "login_page",
    "api_auth_login",
    "static",
}


# ---- brute-force protection (in-memory; use Redis if you run several worker processes) ----
_FAILS: dict = {}
_FAILS_LOCK = threading.Lock()
IP_MAX_FAILS, IP_WINDOW = 15, 15 * 60
USER_FREE_FAILS, USER_MAX_LOCK = 5, 15 * 60


def client_ip() -> str:
    return request.remote_addr or "unknown"


def throttle_wait(username: str | None, ip: str) -> int:
    """Seconds the caller must wait before another login attempt (0 = allowed)."""
    now = time.time()
    wait = 0
    with _FAILS_LOCK:
        if len(_FAILS) > 5000:
            for k in [k for k, v in _FAILS.items() if v["locked_until"] < now and now - v["last"] > IP_WINDOW]:
                _FAILS.pop(k, None)
        ip_rec = _FAILS.get(f"ip:{ip}")
        if ip_rec and now - ip_rec["last"] <= IP_WINDOW and ip_rec["count"] >= IP_MAX_FAILS:
            wait = max(wait, int(IP_WINDOW - (now - ip_rec["last"])))
        if username:
            u_rec = _FAILS.get(f"user:{username}")
            if u_rec and u_rec["locked_until"] > now:
                wait = max(wait, int(u_rec["locked_until"] - now) + 1)
    return wait


def record_login_failure(username: str | None, ip: str) -> None:
    now = time.time()
    with _FAILS_LOCK:
        rec = _FAILS.setdefault(f"ip:{ip}", {"count": 0, "last": now, "locked_until": 0})
        if now - rec["last"] > IP_WINDOW:
            rec["count"] = 0
        rec["count"] += 1
        rec["last"] = now
        if username:
            u = _FAILS.setdefault(f"user:{username}", {"count": 0, "last": now, "locked_until": 0})
            if now - u["last"] > IP_WINDOW:
                u["count"] = 0
            u["count"] += 1
            u["last"] = now
            if u["count"] > USER_FREE_FAILS:
                u["locked_until"] = now + min(USER_MAX_LOCK, 30 * (2 ** (u["count"] - USER_FREE_FAILS - 1)))


def clear_login_failures(username: str, ip: str) -> None:
    with _FAILS_LOCK:
        _FAILS.pop(f"user:{username}", None)


TRUSTED_HOST_SUFFIXES = (
    ".run.app",
    ".aistudio.google.com",
    ".googleusercontent.com",
    ".usercontent.goog",
    ".web.app",
    ".firebaseapp.com",
    ".vercel.app",
)
HOST_HEADER_RE = re.compile(r"^(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(?::\d{1,5})?$")


def _extract_hostname(host_value: str) -> str | None:
    raw = (host_value or "").strip()
    if not raw or len(raw) > 255 or any(ch in raw for ch in (" ", "\t", "@", "/", "\\", ";", "?", "#", "\x00")):
        return None
    if not HOST_HEADER_RE.fullmatch(raw):
        return None
    if raw.startswith("["):
        end_idx = raw.find("]")
        if end_idx == -1:
            return None
        return raw[1:end_idx].lower()
    return raw.rsplit(":", 1)[0].lower() if ":" in raw else raw.lower()


def is_trusted_host(host_value: str) -> bool:
    hostname = _extract_hostname(host_value)
    if not hostname:
        return False
    allowed = {"localhost", "127.0.0.1", "::1", "0.0.0.0"}
    app_url = os.environ.get("APP_URL", "").strip()
    if app_url:
        parsed_app = urlparse(app_url)
        if parsed_app.hostname:
            allowed.add(parsed_app.hostname.lower())
    for vercel_env_host in ("VERCEL_URL", "VERCEL_BRANCH_URL", "VERCEL_PROJECT_PRODUCTION_URL"):
        v_raw = os.environ.get(vercel_env_host, "").strip()
        if v_raw:
            v_host = urlparse(v_raw if "://" in v_raw else f"https://{v_raw}").hostname
            if v_host:
                allowed.add(v_host.lower())
    for extra in os.environ.get("ALLOWED_HOSTS", "").split(","):
        cleaned = _extract_hostname(extra)
        if cleaned:
            allowed.add(cleaned)
    if hostname in allowed:
        return True
    for suffix in TRUSTED_HOST_SUFFIXES:
        bare = suffix.lstrip(".")
        if hostname == bare or hostname.endswith(suffix):
            return True
    return False


def assert_safe_outbound_url(raw_url: str, allowed_hosts: set[str]) -> str:
    parsed = urlparse(raw_url)
    if parsed.scheme != "https" or parsed.username or parsed.password:
        raise ValueError("Blocked unsafe outbound URL scheme or credentials.")
    hostname = (parsed.hostname or "").lower()
    if hostname not in allowed_hosts:
        raise ValueError("Blocked outbound host outside allowlist.")
    try:
        ip_obj = ipaddress.ip_address(hostname)
        if ip_obj.is_private or ip_obj.is_loopback or ip_obj.is_link_local or ip_obj.is_reserved:
            raise ValueError("Blocked non-public outbound IP target.")
    except ValueError as exc:
        if "Blocked" in str(exc):
            raise
    return raw_url


def is_same_origin() -> bool:
    """CSRF defence for state-changing requests: Origin/Referer must match this host."""
    site = request.headers.get("Sec-Fetch-Site")
    if site and site not in ("same-origin", "none"):
        return False
    origin = request.headers.get("Origin") or request.headers.get("Referer")
    if not origin:
        return False
    parsed = urlparse(origin)
    xf_proto = request.headers.get("X-Forwarded-Proto", "").split(",")[0].strip().lower()
    req_host = (request.headers.get("X-Forwarded-Host", "").split(",")[0].strip() or request.host).lower()
    if parsed.netloc.lower() != req_host:
        return False
    if xf_proto:
        return parsed.scheme.lower() == xf_proto
    if parsed.scheme.lower() == (request.scheme or "http").lower():
        return True
    return site == "same-origin" and parsed.scheme.lower() in ("https", "http")


def current_user() -> str | None:
    uid, login_at, last_seen, sid, boot = (
        session.get("uid"),
        session.get("login_at"),
        session.get("last_seen"),
        session.get("sid"),
        session.get("boot"),
    )
    if not uid or not login_at or not last_seen or not sid or boot != SERVER_BOOT_ID:
        session.clear()
        return None
    now = time.time()
    if now - login_at > 8 * 3600 or now - last_seen > IDLE_TIMEOUT_SECONDS:
        session.clear()
        return None
    init_db()
    with get_db() as conn:
        rev = conn.execute("SELECT 1 FROM revoked_sessions WHERE sid = ?", (sid,)).fetchone()
        if rev:
            session.clear()
            return None
        if isinstance(uid, str) and uid.startswith("local:"):
            try:
                local_id = int(uid.split(":", 1)[1])
            except ValueError:
                session.clear()
                return None
            u_row = conn.execute("SELECT session_version FROM local_users WHERE id = ?", (local_id,)).fetchone()
            if not u_row or int(u_row["session_version"] or 1) != int(session.get("sv") or 1):
                session.clear()
                return None
    session["last_seen"] = now
    return session.get("username")


@app.before_request
def security_gate():
    g.csp_nonce = secrets.token_urlsafe(16)
    host_header = request.headers.get("Host", "")
    if not is_trusted_host(host_header):
        return jsonify({"error": "Untrusted host header blocked."}), 403
    xf_host = request.headers.get("X-Forwarded-Host", "")
    if xf_host:
        for h_part in xf_host.split(","):
            if not is_trusted_host(h_part):
                return jsonify({"error": "Untrusted forwarded host header blocked."}), 403
    if "\x00" in request.path or b"\x00" in request.query_string:
        return jsonify({"error": "Invalid request parameters."}), 400
    for arg_val in request.args.values():
        if "\x00" in str(arg_val):
            return jsonify({"error": "Invalid query parameter."}), 400
    if request.method not in ("GET", "HEAD", "OPTIONS") and not is_same_origin():
        return jsonify({"error": "Cross-site request blocked."}), 403
    if request.endpoint in PUBLIC_ENDPOINTS:
        return None
    if current_user() is None:
        if request.path.startswith("/api/"):
            return jsonify({"error": "Authentication required."}), 401
        return redirect(url_for("login_page"))
    return None


@app.context_processor
def inject_security_context():
    return {"csp_nonce": getattr(g, "csp_nonce", "")}


@app.after_request
def add_security_headers(resp):
    nonce = getattr(g, "csp_nonce", "")
    resp.headers["Content-Security-Policy"] = (
        "default-src 'self'; "
        f"script-src 'self' 'nonce-{nonce}' https://cdn.jsdelivr.net https://www.youtube.com https://s.ytimg.com; "
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
        "font-src https://fonts.gstatic.com; "
        "img-src 'self' data: blob: https://i.ytimg.com https://*.ytimg.com; "
        "frame-src 'self' blob: https://www.youtube.com https://www.youtube-nocookie.com; "
        "connect-src 'self'; object-src 'self' blob:; "
        "base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
    )
    resp.headers["X-Content-Type-Options"] = "nosniff"
    resp.headers["X-Frame-Options"] = "DENY"
    resp.headers["X-DNS-Prefetch-Control"] = "off"
    resp.headers["X-Permitted-Cross-Domain-Policies"] = "none"
    resp.headers["Referrer-Policy"] = "same-origin"
    resp.headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()"
    resp.headers["Cross-Origin-Opener-Policy"] = "same-origin"
    if IS_HTTPS:
        resp.headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"
    if request.endpoint != "static":
        resp.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0, private"
        resp.headers["Pragma"] = "no-cache"
        resp.headers["Expires"] = "0"
    return resp


_BUNDLED_DB_PATH = os.path.join(os.path.dirname(__file__), "reports.db")
_DEFAULT_DB_PATH = "/tmp/reports.db" if IS_VERCEL else _BUNDLED_DB_PATH
DB_PATH = os.environ.get("SQLITE_DB_PATH", "").strip() or _DEFAULT_DB_PATH
_DB_INIT_LOCK = threading.Lock()
_DB_INITIALIZED_PATH: str | None = None

PREFERRED_SHEET_NAMES = {"raw data", "raw_data", "data", "notifications"}

CATEGORY_DEFINITIONS = {
    "step1_sla_timing": "1. Area, Status & SLA Timing (Col A–I)",
    "step2_work_priority": "2. Work Center, Coding & Priority (Col J–O)",
    "step3_notif_details": "3. Notification Dates & Details (Col P–S)",
    "step4_equip_personnel": "4. System, Equipment & Personnel (Col T–AA)",
    "step5_ageing_summary": "5. Procurement, Ageing & Year (Col AB–AN)",
}


def _ensure_writable_db_ready() -> None:
    db_dir = os.path.dirname(os.path.abspath(DB_PATH))
    if db_dir:
        os.makedirs(db_dir, exist_ok=True)
    if (
        IS_VERCEL
        and DB_PATH.startswith("/tmp/")
        and not os.path.exists(DB_PATH)
        and os.path.exists(_BUNDLED_DB_PATH)
    ):
        try:
            shutil.copyfile(_BUNDLED_DB_PATH, DB_PATH)
            os.chmod(DB_PATH, 0o600)
        except OSError:
            pass


def get_db():
    _ensure_writable_db_ready()
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 5000")
    try:
        conn.execute("PRAGMA journal_mode = WAL")
    except sqlite3.OperationalError:
        pass
    return conn


def init_db():
    global _DB_INITIALIZED_PATH
    if _DB_INITIALIZED_PATH == DB_PATH and os.path.exists(DB_PATH):
        return
    with _DB_INIT_LOCK:
        if _DB_INITIALIZED_PATH == DB_PATH and os.path.exists(DB_PATH):
            return
        _do_init_db()
        _DB_INITIALIZED_PATH = DB_PATH


def _do_init_db():
    with get_db() as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS local_users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL UNIQUE,
                email TEXT NOT NULL DEFAULT '',
                password_hash TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'admin',
                failed_attempts INTEGER NOT NULL DEFAULT 0,
                locked_until REAL NOT NULL DEFAULT 0,
                session_version INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL
            )
            """
        )
        lu_cols = {row["name"] for row in conn.execute("PRAGMA table_info(local_users)").fetchall()}
        if "email" not in lu_cols:
            conn.execute("ALTER TABLE local_users ADD COLUMN email TEXT NOT NULL DEFAULT ''")
        if "failed_attempts" not in lu_cols:
            conn.execute("ALTER TABLE local_users ADD COLUMN failed_attempts INTEGER NOT NULL DEFAULT 0")
        if "locked_until" not in lu_cols:
            conn.execute("ALTER TABLE local_users ADD COLUMN locked_until REAL NOT NULL DEFAULT 0")
        if "session_version" not in lu_cols:
            conn.execute("ALTER TABLE local_users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 1")
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS password_resets (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL,
                email TEXT NOT NULL,
                code_hash TEXT NOT NULL,
                expires_at REAL NOT NULL,
                used INTEGER NOT NULL DEFAULT 0,
                attempts INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS security_alerts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL,
                email TEXT NOT NULL,
                ip_address TEXT NOT NULL DEFAULT '',
                attempt_count INTEGER NOT NULL DEFAULT 3,
                message TEXT NOT NULL,
                delivery_status TEXT NOT NULL DEFAULT 'recorded',
                acknowledged INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS revoked_sessions (
                sid TEXT PRIMARY KEY,
                revoked_at REAL NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS report_batches (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                file_name TEXT NOT NULL,
                sheet_name TEXT NOT NULL,
                uploaded_at TEXT NOT NULL,
                row_count INTEGER NOT NULL,
                column_count INTEGER NOT NULL,
                columns_json TEXT NOT NULL,
                rows_json TEXT NOT NULL,
                rows_blob BLOB,
                is_confirmed INTEGER NOT NULL DEFAULT 1
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS user_profile (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                full_name TEXT NOT NULL DEFAULT '',
                role TEXT NOT NULL DEFAULT '',
                department TEXT NOT NULL DEFAULT '',
                employee_id TEXT NOT NULL DEFAULT '',
                email TEXT NOT NULL DEFAULT '',
                phone TEXT NOT NULL DEFAULT '',
                notes TEXT NOT NULL DEFAULT '',
                photo_data_url TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL DEFAULT ''
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS personal_files (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                mime_type TEXT NOT NULL,
                size INTEGER NOT NULL,
                data_url TEXT NOT NULL,
                uploaded_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS music_tracks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                video_id TEXT NOT NULL UNIQUE,
                title TEXT NOT NULL,
                channel TEXT NOT NULL DEFAULT '',
                duration TEXT NOT NULL DEFAULT '',
                thumbnail_url TEXT NOT NULL DEFAULT '',
                added_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS graph_preferences (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                config_json TEXT NOT NULL DEFAULT '{}'
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS company_colors (
                id TEXT PRIMARY KEY,
                company TEXT NOT NULL,
                color TEXT NOT NULL,
                note TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS saved_graph_reports (
                id TEXT PRIMARY KEY,
                batch_id INTEGER NOT NULL DEFAULT 0,
                batch_name TEXT NOT NULL,
                title TEXT NOT NULL,
                notes TEXT NOT NULL DEFAULT '',
                config_json TEXT NOT NULL,
                summary_json TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS custom_charts (
                id TEXT PRIMARY KEY,
                chart_type TEXT NOT NULL DEFAULT 'bar',
                report_name TEXT NOT NULL,
                notes TEXT NOT NULL DEFAULT '',
                variables_json TEXT NOT NULL DEFAULT '[]',
                entries_json TEXT NOT NULL DEFAULT '[]',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS batch_filter_states (
                batch_id INTEGER PRIMARY KEY,
                state_json TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS saved_filter_presets (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                batch_id INTEGER NOT NULL DEFAULT 0,
                state_json TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
            """
        )
        cols = {row["name"] for row in conn.execute("PRAGMA table_info(report_batches)").fetchall()}
        if "rows_blob" not in cols:
            conn.execute("ALTER TABLE report_batches ADD COLUMN rows_blob BLOB")
        if "is_confirmed" not in cols:
            conn.execute("ALTER TABLE report_batches ADD COLUMN is_confirmed INTEGER NOT NULL DEFAULT 1")
        cc_cols = {row["name"] for row in conn.execute("PRAGMA table_info(company_colors)").fetchall()}
        if "icon" not in cc_cols:
            conn.execute("ALTER TABLE company_colors ADD COLUMN icon TEXT NOT NULL DEFAULT 'building'")
        if "icon_data_url" not in cc_cols:
            conn.execute("ALTER TABLE company_colors ADD COLUMN icon_data_url TEXT NOT NULL DEFAULT ''")


DEFAULT_GRAPH_CONFIG = {
    "fontFamily": "Roboto",
    "fontSize": 13,
    "fontWeight": "500",
    "textColor": "auto",
    "lineWidth": 3,
    "showDataLabels": False,
    "showGrid": True,
    "legendPosition": "top",
    "chartColors": {
        "intake": "#4f46e5",
        "closed": "#06b6d4",
        "onTime": "#059669",
        "overdue": "#dc2626",
        "open": "#d97706",
        "compliance": "#7c3aed",
    },
    "customTitles": {
        "monthlyLine": "Intake & Closure Trend",
        "workCtrBar": "Work Center SLA Split",
        "weeklyVolume": "Weekly & Daily Operations Volume",
        "slaCompliance": "SLA Compliance Rate %",
        "companyBreakdown": "Company / Work Center Brand Breakdown",
    },
    "chartTypes": {
        "monthlyLine": "line",
        "weeklyVolume": "bar",
        "companyBreakdown": "bar",
    },
    "customCharts": [],
}


def load_graph_config() -> dict:
    init_db()
    cfg = json.loads(json.dumps(DEFAULT_GRAPH_CONFIG))
    with get_db() as conn:
        row = conn.execute("SELECT config_json FROM graph_preferences WHERE id = 1").fetchone()
        if row and row["config_json"]:
            try:
                saved = json.loads(row["config_json"])
                for k in ("fontFamily", "fontSize", "fontWeight", "textColor", "lineWidth", "showDataLabels", "showGrid", "legendPosition", "updatedAt"):
                    if k in saved:
                        cfg[k] = saved[k]
                if isinstance(saved.get("chartColors"), dict):
                    cfg["chartColors"].update(saved["chartColors"])
                    if str(cfg["chartColors"].get("intake", "")).lower() == "#0f172a":
                        cfg["chartColors"]["intake"] = DEFAULT_GRAPH_CONFIG["chartColors"]["intake"]
                    if str(cfg["chartColors"].get("closed", "")).lower() == "#0284c7":
                        cfg["chartColors"]["closed"] = DEFAULT_GRAPH_CONFIG["chartColors"]["closed"]
                if isinstance(saved.get("customTitles"), dict):
                    cfg["customTitles"].update(saved["customTitles"])
                if isinstance(saved.get("chartTypes"), dict):
                    cfg["chartTypes"].update(saved["chartTypes"])
                if isinstance(saved.get("customCharts"), list):
                    cfg["customCharts"] = saved["customCharts"]
            except ValueError:
                pass
        cc_rows = conn.execute("SELECT id, company, color, note, icon, icon_data_url, updated_at FROM company_colors ORDER BY updated_at DESC").fetchall()
        cfg["companyColors"] = [
            {
                "id": r["id"],
                "company": r["company"],
                "color": r["color"],
                "icon": r["icon"] or "building",
                "iconDataUrl": r["icon_data_url"] or "",
                "note": r["note"],
                "updatedAt": r["updated_at"],
            }
            for r in cc_rows
        ]
    return cfg


def persist_graph_config(patch: dict) -> dict:
    current = load_graph_config()
    for k in ("fontFamily", "fontSize", "fontWeight", "textColor", "lineWidth", "showDataLabels", "showGrid", "legendPosition"):
        if k in patch:
            current[k] = patch[k]
    if isinstance(patch.get("chartColors"), dict):
        current["chartColors"].update(patch["chartColors"])
    if isinstance(patch.get("customTitles"), dict):
        current["customTitles"].update(patch["customTitles"])
    if isinstance(patch.get("chartTypes"), dict):
        current["chartTypes"].update(patch["chartTypes"])
    if isinstance(patch.get("customCharts"), list):
        current["customCharts"] = patch["customCharts"][:20]
    current["updatedAt"] = datetime.now(timezone.utc).isoformat()
    to_save = {k: v for k, v in current.items() if k != "companyColors"}
    with get_db() as conn:
        conn.execute(
            "INSERT INTO graph_preferences (id, config_json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET config_json=excluded.config_json",
            (json.dumps(to_save),),
        )
    return load_graph_config()


def upsert_company_color_rules(rules: list) -> dict:
    init_db()
    now_iso = datetime.now(timezone.utc).isoformat()
    with get_db() as conn:
        for rule in rules:
            company = str(rule.get("company") or "").strip()
            color = str(rule.get("color") or "").strip()
            if not company or not color:
                continue
            rule_id = re.sub(r"[^a-z0-9]+", "_", company.lower()).strip("_") or f"co_{int(datetime.now().timestamp())}"
            note = str(rule.get("note") or "").strip()
            icon = str(rule.get("icon") or "building").strip()
            icon_data_url = str(rule.get("iconDataUrl") or "").strip()
            conn.execute(
                """
                INSERT INTO company_colors (id, company, color, note, icon, icon_data_url, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    company=excluded.company,
                    color=excluded.color,
                    note=excluded.note,
                    icon=excluded.icon,
                    icon_data_url=excluded.icon_data_url,
                    updated_at=excluded.updated_at
                """,
                (rule_id, company, color, note, icon, icon_data_url, now_iso),
            )
    return load_graph_config()


def serialize_rows(rows: list) -> tuple[str, bytes]:
    raw_bytes = json.dumps(rows, separators=(",", ":"), allow_nan=False).encode("utf-8")
    return "[]", zlib.compress(raw_bytes, level=6)


_ROWS_CACHE = {"key": None, "rows": None}
_ROWS_CACHE_LOCK = threading.Lock()


def deserialize_rows(record) -> list:
    """Decodes a batch's rows. The most recently used batch stays in memory so every button
    click in the Workspace doesn't have to decompress 100k+ rows again. Rows are read-only."""
    keys = record.keys()
    cache_key = (record["id"], record["uploaded_at"], record["row_count"]) if {"id", "uploaded_at", "row_count"} <= set(keys) else None
    if cache_key:
        with _ROWS_CACHE_LOCK:
            if _ROWS_CACHE["key"] == cache_key:
                return _ROWS_CACHE["rows"]
    blob = record["rows_blob"] if "rows_blob" in keys else None
    if blob:
        rows = json.loads(zlib.decompress(blob).decode("utf-8"))
    else:
        rows = json.loads(record["rows_json"] or "[]")
    if cache_key:
        with _ROWS_CACHE_LOCK:
            _ROWS_CACHE["key"], _ROWS_CACHE["rows"] = cache_key, rows
    return rows


def classify_column(header: str, values: list) -> dict:
    h = header.strip().lower()
    category = "step5_ageing_summary"
    is_date = False
    is_numeric = False

    if re.search(r"^(area|status\s*2|request\s*age|elapsed\s*to\s*closure|date\s*today|priorit\s*based\s*sla|required\s*end\s*sla|sla\s*adherence|due\s*date)$", h):
        category = "step1_sla_timing"
        if re.search(r"^(request\s*age|elapsed\s*to\s*closure|priorit\s*based\s*sla|required\s*end\s*sla)$", h):
            is_numeric = True
        if re.search(r"^(date\s*today|due\s*date)$", h):
            is_date = True
    elif re.search(r"^(sort\s*field|main\s*workctr|planner\s*group|notifictn\s*type|coding\s*code\s*txt|priority)$|(sort\s*field|work\s*ctr|workcenter|planner\s*group|notifictn|coding\s*code|^priority$)", h):
        category = "step2_work_priority"
    elif re.search(r"^(notif\.?\s*date|completn\s*date|completion\s*date|notification|description)$", h):
        category = "step3_notif_details"
        if "date" in h:
            is_date = True
    elif re.search(r"^(system\s*status|user\s*status|equipment|description2|created\s*by|reported\s*by|partner\s*resp\.?|descempl\.?\s*resp\.?)$|(system\s*status|user\s*status|equipment|description\s*2|created\s*by|reported\s*by|partner\s*resp|descempl)", h):
        category = "step4_equip_personnel"
    elif re.search(r"(lead\s*time|sla\s*due\s*date|procurement|incomplete|sla\s*status|prf\s*age|prf\s*description|age\s*difference|ageing|aging|column1|^year2?$|^month$)", h):
        category = "step5_ageing_summary"
        if re.search(r"(lead\s*time|sla\s*due\s*date|prf\s*age|age\s*difference|^year2?$|^month$)", h):
            is_numeric = True
    elif re.search(r"(area|elapsed|request\s*age|adherence|due\s*date)", h):
        category = "step1_sla_timing"
    elif re.search(r"(dept|department|team|category|group|type|priority)", h):
        category = "step2_work_priority"
    elif re.search(r"(date|time|notif|desc)", h):
        category = "step3_notif_details"
        if re.search(r"(date|time)", h):
            is_date = True
    elif re.search(r"(user|staff|employee|owner|system|equip|name)", h):
        category = "step4_equip_personnel"

    non_null = [v for v in values if v is not None and str(v).strip() != ""][:200]
    if not is_numeric and not is_date and non_null:
        num_count = sum(1 for v in non_null if isinstance(v, (int, float)) or re.match(r"^-?\d+(\.\d+)?$", str(v).strip()))
        if num_count / len(non_null) >= 0.75 and not re.search(r"(notification|equipment|sort\s*field|due\s*date)", h):
            is_numeric = True

    return {
        "category": category,
        "categoryLabel": CATEGORY_DEFINITIONS[category],
        "isNumeric": is_numeric,
        "isDate": is_date,
    }


def clean_cell_value(val, header_lower: str):
    if val is None:
        return None
    if isinstance(val, bool):
        return str(val)
    if re.search(r"^due\s*date$", header_lower):
        if isinstance(val, float):
            if math.isnan(val) or math.isinf(val):
                return None
            if val.is_integer():
                val = int(val)
        s = str(val).strip()
        if s == "0":
            return "00000000"
        return s or None
    if hasattr(val, "year") and hasattr(val, "month") and hasattr(val, "day"):
        return f"{val.month}/{val.day}/{val.year}"
    if hasattr(val, "hour") and hasattr(val, "minute") and not hasattr(val, "year"):
        return val.strftime("%H:%M:%S")
    if isinstance(val, (int, float)):
        if isinstance(val, float):
            if math.isnan(val) or math.isinf(val):
                return None
            val = int(val) if val.is_integer() else round(val, 2)
        if re.search(r"(notif\.?\s*date|completn\s*date|completion\s*date|date\s*today)", header_lower) and 20000 < val < 80000:
            dt = datetime(1899, 12, 30) + timedelta(days=int(val))
            return f"{dt.month}/{dt.day}/{dt.year}"
        return val
    text = str(val).strip()
    return text if text != "" else None


def _extract_header_and_stream(row_iter):
    head_rows = list(islice(row_iter, 15))
    if not head_rows:
        raise ValueError("Uploaded sheet must include a header row and at least one data row.")

    header_idx = None
    first_non_empty_idx = None
    for idx, r in enumerate(head_rows):
        if not r:
            continue
        non_empty = sum(1 for cell in r if cell is not None and str(cell).strip() != "")
        if non_empty >= 1 and first_non_empty_idx is None:
            first_non_empty_idx = idx
        if non_empty >= 2:
            header_idx = idx
            break

    if header_idx is None:
        header_idx = first_non_empty_idx
    if header_idx is None:
        raise ValueError("Uploaded sheet must include a header row and at least one data row.")

    header_list = list(head_rows[header_idx])
    while len(header_list) > 1 and (header_list[-1] is None or str(header_list[-1]).strip() == ""):
        header_list.pop()

    raw_headers = [
        str(h).strip() if h is not None and str(h).strip() != "" else f"Column {i + 1}"
        for i, h in enumerate(header_list)
    ]
    data_stream = chain(head_rows[header_idx + 1 :], row_iter)
    return raw_headers, data_stream


def _gunzip_bounded(raw_bytes: bytes, max_bytes: int = 100 * 1024 * 1024) -> bytes:
    with gzip.GzipFile(fileobj=io.BytesIO(raw_bytes)) as gz:
        out = bytearray()
        while True:
            chunk = gz.read(256 * 1024)
            if not chunk:
                break
            out.extend(chunk)
            if len(out) > max_bytes:
                raise ValueError("Decompressed workbook exceeds 100 MB limit.")
        return bytes(out)


def parse_uploaded_file(file_storage, filename_override=None, file_path=None, is_gzip=False):
    filename = os.path.basename(filename_override or (file_storage.filename if file_storage else "") or "upload.xlsx")
    lower = filename.lower()
    wb = None
    csv_fh = None

    try:
        if lower.endswith(".csv"):
            if file_path is not None:
                try:
                    csv_fh = open(file_path, "r", encoding="utf-8-sig", newline="")
                    csv_fh.read(4096)
                    csv_fh.seek(0)
                except UnicodeDecodeError:
                    if csv_fh is not None:
                        csv_fh.close()
                    csv_fh = open(file_path, "r", encoding="cp1252", errors="replace", newline="")
                reader = csv.reader(csv_fh)
                raw_headers, raw_rows = _extract_header_and_stream(reader)
            else:
                raw_bytes = file_storage.read()
                if is_gzip:
                    raw_bytes = _gunzip_bounded(raw_bytes)
                try:
                    text = raw_bytes.decode("utf-8-sig")
                except UnicodeDecodeError:
                    text = raw_bytes.decode("cp1252", errors="replace")
                reader = csv.reader(io.StringIO(text))
                raw_headers, raw_rows = _extract_header_and_stream(reader)
            sheet_name = "Sheet1"
        elif lower.endswith(".xlsx") or lower.endswith(".xlsm"):
            if file_path is not None:
                wb = load_workbook(filename=file_path, read_only=True, data_only=True)
            else:
                file_bytes = file_storage.read()
                if is_gzip:
                    file_bytes = _gunzip_bounded(file_bytes)
                wb = load_workbook(filename=io.BytesIO(file_bytes), read_only=True, data_only=True)
            if not wb.sheetnames:
                wb.close()
                raise ValueError("The uploaded workbook contains no sheets.")

            ws = None
            for name in wb.sheetnames:
                candidate = wb[name]
                if not hasattr(candidate, "iter_rows"):
                    continue
                if name.strip().lower() in PREFERRED_SHEET_NAMES:
                    ws = candidate
                    break
            if ws is None:
                best_ws = None
                best_rows = -1
                for name in wb.sheetnames:
                    candidate = wb[name]
                    if not hasattr(candidate, "iter_rows"):
                        continue
                    if hasattr(candidate, "reset_dimensions"):
                        candidate.reset_dimensions()
                    max_r = getattr(candidate, "max_row", None) or 0
                    if max_r == 0:
                        preview = list(islice(candidate.iter_rows(values_only=True), 5))
                        max_r = len(preview)
                    if max_r > best_rows:
                        best_rows = max_r
                        best_ws = candidate
                ws = best_ws or (wb.active if wb.active and hasattr(wb.active, "iter_rows") else None)
            if ws is None:
                wb.close()
                raise ValueError("No readable data worksheet was found in this Excel file.")

            if hasattr(ws, "reset_dimensions"):
                ws.reset_dimensions()
            sheet_name = ws.title
            row_iter = ws.iter_rows(values_only=True)
            raw_headers, raw_rows = _extract_header_and_stream(row_iter)
        elif lower.endswith(".xls"):
            raise ValueError("Legacy .xls binary format is not supported directly. Please save the workbook as .xlsx or .csv and upload again.")
        else:
            raise ValueError("Unsupported format. Please upload .xlsx, .xlsm, or .csv.")

        col_count = len(raw_headers)
        used_keys = set()
        keys = []
        for i, h in enumerate(raw_headers):
            base_key = re.sub(r"[^a-z0-9]+", "_", h.lower()).strip("_") or f"col_{i + 1}"
            key = base_key
            suffix = 2
            while key in used_keys:
                key = f"{base_key}_{suffix}"
                suffix += 1
            used_keys.add(key)
            keys.append(key)

        header_lowers = [h.lower() for h in raw_headers]
        rows = []
        for row_vals in raw_rows:
            if not row_vals:
                continue
            cells = {}
            has_val = False
            for c in range(col_count):
                val = row_vals[c] if c < len(row_vals) else None
                cleaned = clean_cell_value(val, header_lowers[c])
                cells[keys[c]] = cleaned
                if cleaned is not None:
                    has_val = True
            if has_val:
                rows.append({"rowIndex": len(rows) + 1, "cells": cells})
    finally:
        if wb is not None:
            wb.close()
        if csv_fh is not None:
            csv_fh.close()

    if not rows:
        raise ValueError("No populated data rows were found in the uploaded sheet.")

    columns = []
    for k, label in zip(keys, raw_headers):
        col_vals = [r["cells"].get(k) for r in rows]
        non_empty = [v for v in col_vals if v is not None]
        meta = classify_column(label, non_empty[:200])
        columns.append(
            {
                "key": k,
                "label": label,
                "category": meta["category"],
                "categoryLabel": meta["categoryLabel"],
                "isNumeric": meta["isNumeric"],
                "isDate": meta["isDate"],
                "nonEmptyCount": len(non_empty),
                "uniqueCount": len({str(v) for v in non_empty[:5000]}),
            }
        )

    return {
        "fileName": filename,
        "sheetName": sheet_name,
        "rowCount": len(rows),
        "columnCount": len(columns),
        "columns": columns,
        "rows": rows,
    }


def parse_flexible_date(val):
    if val is None or val == "":
        return None
    if isinstance(val, datetime):
        d = val.date()
        return d if 1990 <= d.year <= 2100 else None
    if isinstance(val, (int, float)) and not isinstance(val, bool) and 20000 < val < 80000:
        dt = (datetime(1899, 12, 30) + timedelta(days=int(val))).date()
        return dt if 1990 <= dt.year <= 2100 else None
    s = str(val).strip()
    if not s or s == "00000000":
        return None
    if re.fullmatch(r"\d{5}(?:\.\d+)?", s):
        serial = float(s)
        if 20000 < serial < 80000:
            dt = (datetime(1899, 12, 30) + timedelta(days=int(serial))).date()
            return dt if 1990 <= dt.year <= 2100 else None
    if re.match(r"^\d{8}$", s):
        try:
            dt = datetime.strptime(s, "%Y%m%d").date()
            return dt if 1990 <= dt.year <= 2100 else None
        except ValueError:
            return None
    m_iso = re.match(r"^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})", s)
    if m_iso:
        try:
            yr, mo, dy = int(m_iso.group(1)), int(m_iso.group(2)), int(m_iso.group(3))
            if 1990 <= yr <= 2100:
                return datetime(yr, mo, dy).date()
        except ValueError:
            return None
    m_dot = re.match(r"^(\d{1,2})\.(\d{1,2})\.(\d{2,4})", s)
    if m_dot:
        p1, p2 = int(m_dot.group(1)), int(m_dot.group(2))
        yr = int(m_dot.group(3)) + (2000 if len(m_dot.group(3)) == 2 else 0)
        try:
            if 1990 <= yr <= 2100:
                return datetime(yr, p1, p2).date() if (p2 > 12 and p1 <= 12) else datetime(yr, p2, p1).date()
        except ValueError:
            return None
    m_slash = re.match(r"^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})", s)
    if m_slash:
        p1, p2 = int(m_slash.group(1)), int(m_slash.group(2))
        yr = int(m_slash.group(3)) + (2000 if len(m_slash.group(3)) == 2 else 0)
        try:
            if 1990 <= yr <= 2100:
                return datetime(yr, p2, p1).date() if (p1 > 12 and p2 <= 12) else datetime(yr, p1, p2).date()
        except ValueError:
            return None
    s_date_only = re.sub(r"([Tt ]\d{1,2}:\d{2}.*)$", "", s).strip()
    for fmt in ("%d-%b-%Y", "%d %b %Y", "%d-%b-%y", "%d %b %y", "%d-%B-%Y", "%d %B %Y", "%b %d, %Y", "%B %d, %Y", "%b %d %Y", "%B %d %Y"):
        try:
            dt = datetime.strptime(s_date_only, fmt).date()
            return dt if 1990 <= dt.year <= 2100 else None
        except ValueError:
            continue
    return None


def to_num(val):
    if val is None or val == "" or isinstance(val, bool):
        return None
    if isinstance(val, (int, float)):
        if isinstance(val, float) and (math.isnan(val) or math.isinf(val)):
            return None
        return float(val)
    try:
        num = float(str(val).replace(",", "").strip())
        if math.isnan(num) or math.isinf(num):
            return None
        return num
    except ValueError:
        return None


def find_col_key(columns: list, patterns: list[str]):
    for pat in patterns:
        for col in columns:
            if re.search(pat, col["label"].strip().lower()):
                return col["key"]
    return None


def resolve_keys(columns: list) -> dict:
    return {
        "location": find_col_key(columns, [
            r"^location$",
            r"^loc\.?$",
            r"functional\s*loc|func\.?\s*loc|maint\.?\s*loc|location",
            r"^plant$",
            r"\b(plant|site|branch|building|facility|station|campus|warehouse|depot|city|address)\b",
        ]),
        "workcenter": find_col_key(columns, [r"^main\s*workctr$", r"^main\s*work\s*center$", r"work\s*ctr|work\s*center", r"dept|department|category|group"]),
        "priority": find_col_key(columns, [r"^priority$", r"priorit"]),
        "sla_status": find_col_key(columns, [r"^sla\s*status$", r"sla\s*adherence", r"^sla$"]),
        "status2": find_col_key(columns, [r"^status\s*2$", r"^status$", r"^user\s*status$", r"^system\s*status$", r"status"]),
        "ageing": find_col_key(columns, [r"^ageing$", r"^aging$"]),
        "planner": find_col_key(columns, [r"^planner\s*group$", r"planner"]),
        "coding": find_col_key(columns, [r"^coding\s*code\s*txt$", r"coding", r"^notifictn\s*type$"]),
        "area": find_col_key(columns, [r"^area$", r"\barea\b|region|zone|sector|territory"]),
        "elapsed": find_col_key(columns, [r"^elapsed\s*to\s*closure$", r"elapsed", r"lead\s*time"]),
        "request_age": find_col_key(columns, [r"^request\s*age$", r"^prf\s*age$"]),
        "notif_date": find_col_key(columns, [r"^notif\.?\s*date$", r"^notification\s*date$", r"created\s*(on|date|at)|date\s*created", r"^(report|order|posting|request|start|trans(action)?|entry|log|opened)\s*date$", r"^created$", r"^date$"]),
        "completn_date": find_col_key(columns, [r"^completn\.?\s*date$", r"completion\s*date|closed\s*date|finish.*date|end\s*date"]),
        "year": find_col_key(columns, [r"^year$", r"^year2$", r"^fiscal\s*year$"]),
        "month": find_col_key(columns, [r"^month$"]),
        "notification": find_col_key(columns, [r"^notification$", r"^id$"]),
        "description": find_col_key(columns, [r"^description$", r"^description2$"]),
        "created_by": find_col_key(columns, [r"^created\s*by$"]),
        "company": find_col_key(columns, [r"(company|client|vendor|contractor|supplier|customer|entity|org)", r"^area$", r"^main\s*workctr$"]),
    }


NON_DATE_TOKENS = {"", "0", "00000000", "-", "—", "--", "na", "n/a", "null", "none"}

_MONTH_NUM_MAP = {
    "jan": 1, "january": 1, "feb": 2, "february": 2, "mar": 3, "march": 3,
    "apr": 4, "april": 4, "may": 5, "jun": 6, "june": 6, "jul": 7, "july": 7,
    "aug": 8, "august": 8, "sep": 9, "sept": 9, "september": 9,
    "oct": 10, "october": 10, "nov": 11, "november": 11, "dec": 12, "december": 12,
}
_MONTH_ABBR_ARR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]


def parse_month_num(val):
    if val is None or val == "" or isinstance(val, bool):
        return None
    n = to_num(val)
    if n is not None and n == int(n) and 1 <= int(n) <= 12:
        return int(n)
    s = str(val).strip().lower()
    if not s:
        return None
    if s in _MONTH_NUM_MAP:
        return _MONTH_NUM_MAP[s]
    m = re.match(r"^([a-z]{3,9})", s)
    if m and m.group(1) in _MONTH_NUM_MAP:
        return _MONTH_NUM_MAP[m.group(1)]
    return None


def classify_outcome(row_cells: dict, keys: dict) -> tuple[bool, bool, bool]:
    st = str(row_cells.get(keys["status2"]) or "").strip().lower() if keys["status2"] else ""
    sla = str(row_cells.get(keys["sla_status"]) or "").strip().lower() if keys["sla_status"] else ""
    raw_comp = str(row_cells.get(keys["completn_date"]) or "").strip().lower() if keys["completn_date"] else ""
    has_comp = bool(keys["completn_date"] and raw_comp not in NON_DATE_TOKENS)
    is_closed = ("closed" in st or "comp" in st or "done" in st or "clsd" in st or "teco" in st) or has_comp
    is_zero_pct = bool(re.match(r"^0(\.0+)?%$", sla))
    is_overdue = (
        is_zero_pct
        or "overdue" in sla
        or "breach" in sla
        or "late" in sla
        or "beyond" in sla
        or "miss" in sla
        or "delay" in sla
        or "exceed" in sla
        or "fail" in sla
    )
    is_on_time = (
        (not is_overdue)
        and sla not in ("", "n/a", "na", "none", "null", "-", "open", "pending")
        and (
            "on time" in sla
            or "on-time" in sla
            or "ontime" in sla
            or "met" in sla
            or "adher" in sla
            or "within" in sla
            or "pass" in sla
            or "ok" in sla
            or "complian" in sla
            or "%" in sla
            or bool(re.match(r"^\d+\s*-\s*\d+", sla))
        )
    )
    return is_closed, is_overdue, is_on_time


def build_pivot(
    rows: list,
    row_key: str,
    col_key: str,
    keys: dict,
    row_label: str,
    col_label: str,
    metric_mode: str = "count",
) -> dict:
    is_avg = metric_mode != "count"
    metric_label = "Count" if metric_mode == "count" else ("Avg Elapsed (d)" if metric_mode == "avgElapsed" else "Avg Request Age (d)")
    if not row_key or not rows:
        return {
            "rowLabel": row_label,
            "colLabel": col_label,
            "metricLabel": metric_label,
            "isAverageMetric": is_avg,
            "colValues": ["Total"] if is_avg else [],
            "rows": [],
            "colTotals": {},
            "grandTotal": 0,
        }

    col_freq = defaultdict(int)
    col_metric_sum = defaultdict(float)
    col_metric_cnt = defaultdict(int)
    grouped = {}
    grand_m_sum = 0.0
    grand_m_cnt = 0

    for r in rows:
        cells = r["cells"]
        rv = str(cells.get(row_key) or "(Blank)").strip() or "(Blank)"
        cv = str(cells.get(col_key) or "Total").strip() if col_key else "Total"
        if not cv:
            cv = "(Blank)"
        col_freq[cv] += 1
        if rv not in grouped:
            grouped[rv] = {
                "counts": defaultdict(int),
                "m_sum": defaultdict(float),
                "m_cnt": defaultdict(int),
                "row_m_sum": 0.0,
                "row_m_cnt": 0,
                "total": 0,
                "overdue": 0,
                "el_sum": 0.0,
                "el_cnt": 0,
            }
        g = grouped[rv]
        g["counts"][cv] += 1
        g["total"] += 1
        _, is_ov, _ = classify_outcome(cells, keys)
        if is_ov:
            g["overdue"] += 1

        el = to_num(cells.get(keys["elapsed"])) if keys["elapsed"] else None
        if el is not None:
            g["el_sum"] += el
            g["el_cnt"] += 1

        age_val = to_num(cells.get(keys["request_age"])) if keys["request_age"] else None
        m_val = el if metric_mode == "avgElapsed" else (age_val if metric_mode == "avgAge" else 1.0)
        if m_val is not None:
            g["m_sum"][cv] += m_val
            g["m_cnt"][cv] += 1
            g["row_m_sum"] += m_val
            g["row_m_cnt"] += 1
            col_metric_sum[cv] += m_val
            col_metric_cnt[cv] += 1
            grand_m_sum += m_val
            grand_m_cnt += 1

    sorted_cols = [
        k
        for k, _ in sorted(
            col_freq.items(),
            key=lambda x: (1 if x[0] == "(Blank)" else 0, -x[1], x[0]),
        )
    ]
    top_cols = sorted_cols[:7] if len(sorted_cols) > 8 else sorted_cols
    has_other_cols = len(sorted_cols) > 8
    col_values = [*top_cols, "Other Columns"] if has_other_cols else top_cols
    overflow_cols = set(sorted_cols[7:]) if has_other_cols else set()

    sorted_groups = sorted(grouped.items(), key=lambda x: (-x[1]["total"], x[0]))
    if len(sorted_groups) <= 40:
        top_groups = sorted_groups
    else:
        top_groups = sorted_groups[:39]
        other_g = {
            "counts": defaultdict(int),
            "m_sum": defaultdict(float),
            "m_cnt": defaultdict(int),
            "row_m_sum": 0.0,
            "row_m_cnt": 0,
            "total": 0,
            "overdue": 0,
            "el_sum": 0.0,
            "el_cnt": 0,
        }
        for _, g in sorted_groups[39:]:
            other_g["total"] += g["total"]
            other_g["overdue"] += g["overdue"]
            other_g["el_sum"] += g["el_sum"]
            other_g["el_cnt"] += g["el_cnt"]
            other_g["row_m_sum"] += g["row_m_sum"]
            other_g["row_m_cnt"] += g["row_m_cnt"]
            for ck, cnt in g["counts"].items():
                other_g["counts"][ck] += cnt
            for ck, ms in g["m_sum"].items():
                other_g["m_sum"][ck] += ms
            for ck, mc in g["m_cnt"].items():
                other_g["m_cnt"][ck] += mc
        top_groups.append((f"Other ({len(sorted_groups) - 39} groups)", other_g))

    grand_total = round(grand_m_sum / grand_m_cnt, 1) if (is_avg and grand_m_cnt) else (0 if is_avg else len(rows))
    col_totals = {cv: 0 for cv in col_values}
    pivot_rows = []

    for rv, g in top_groups:
        row_cells = {}
        for cv in col_values:
            if cv == "Other Columns":
                if is_avg:
                    ms = sum(g["m_sum"][oc] for oc in overflow_cols)
                    mc = sum(g["m_cnt"][oc] for oc in overflow_cols)
                    row_cells[cv] = round(ms / mc, 1) if mc else 0.0
                else:
                    row_cells[cv] = sum(g["counts"][oc] for oc in overflow_cols)
            elif is_avg:
                mc = g["m_cnt"][cv]
                row_cells[cv] = round(g["m_sum"][cv] / mc, 1) if mc else 0.0
            else:
                row_cells[cv] = g["counts"][cv]
                col_totals[cv] += row_cells[cv]

        row_total_val = round(g["row_m_sum"] / g["row_m_cnt"], 1) if (is_avg and g["row_m_cnt"]) else (0.0 if is_avg else g["total"])
        pivot_rows.append(
            {
                "rowValue": rv,
                "cells": row_cells,
                "total": row_total_val,
                "sharePct": round((g["total"] / len(rows)) * 100, 1) if rows else 0.0,
                "overdueCount": g["overdue"],
                "overdueRate": round((g["overdue"] / g["total"]) * 100, 1) if g["total"] else 0.0,
                "avgElapsed": round(g["el_sum"] / g["el_cnt"], 1) if g["el_cnt"] else 0.0,
            }
        )

    if is_avg:
        for cv in col_values:
            if cv == "Other Columns":
                ms = sum(col_metric_sum[oc] for oc in overflow_cols)
                mc = sum(col_metric_cnt[oc] for oc in overflow_cols)
                col_totals[cv] = round(ms / mc, 1) if mc else 0.0
            else:
                mc = col_metric_cnt[cv]
                col_totals[cv] = round(col_metric_sum[cv] / mc, 1) if mc else 0.0

    return {
        "rowLabel": row_label,
        "colLabel": col_label,
        "metricLabel": metric_label,
        "isAverageMetric": is_avg,
        "colValues": col_values,
        "rows": pivot_rows,
        "colTotals": col_totals,
        "grandTotal": grand_total,
    }


NON_RECORD_DATE_COL_RE = re.compile(r"\b(date\s*today|today|due\s*date|sla\s*due|required\s*end|run\s*date|print\s*date)\b", re.I)


def extract_row_date(cells: dict, keys: dict, columns: list | None = None):
    dt = parse_flexible_date(cells.get(keys["notif_date"])) if keys.get("notif_date") else None
    if not dt and keys.get("completn_date"):
        dt = parse_flexible_date(cells.get(keys["completn_date"]))
    if not dt and keys.get("year") and keys.get("month"):
        yv = to_num(cells.get(keys["year"]))
        mv = parse_month_num(cells.get(keys["month"]))
        if yv and mv and 1990 <= int(yv) <= 2100:
            try:
                dt = datetime(int(yv), mv, 1).date()
            except ValueError:
                dt = None
    if not dt and columns:
        for col in columns:
            if col.get("isDate") and not NON_RECORD_DATE_COL_RE.search(col.get("label") or ""):
                dt = parse_flexible_date(cells.get(col["key"]))
                if dt:
                    break
    return dt


def extract_row_year(cells: dict, keys: dict, columns: list | None = None):
    if keys.get("notif_date"):
        dt = parse_flexible_date(cells.get(keys["notif_date"]))
        if dt:
            return str(dt.year)
    if keys.get("completn_date"):
        dt = parse_flexible_date(cells.get(keys["completn_date"]))
        if dt:
            return str(dt.year)
    if keys.get("year") and cells.get(keys["year"]) is not None:
        raw_y = str(cells.get(keys["year"])).strip()
        if re.match(r"^(19|20)\d{2}(\.0+)?$", raw_y):
            return raw_y[:4]
    if columns:
        for col in columns:
            if col.get("isDate") and not NON_RECORD_DATE_COL_RE.search(col.get("label") or ""):
                dt = parse_flexible_date(cells.get(col["key"]))
                if dt:
                    return str(dt.year)
    return None


def _parse_valid_iso_ymd(raw: str) -> str:
    s = (raw or "").strip()
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
        return ""
    try:
        datetime.strptime(s, "%Y-%m-%d")
        return s
    except ValueError:
        return ""


def resolve_chart_date_filter(args) -> dict:
    preset_raw = (args.get("chartPreset") or "all").strip()
    preset = preset_raw if preset_raw in ("all", "yesterday", "lastWeek", "lastMonth", "lastYear", "custom") else "all"
    ref_raw = (args.get("refDate") or "").strip()
    base_date = datetime.now(timezone.utc).date()
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", ref_raw):
        try:
            base_date = datetime.strptime(ref_raw, "%Y-%m-%d").date()
        except ValueError:
            pass

    exact_iso = ""
    date_from = ""
    date_to = ""
    month_num = None
    year_str = ""
    summary_label = ""

    date_from_raw = _parse_valid_iso_ymd(args.get("dateFrom") or "")
    date_to_raw = _parse_valid_iso_ymd(args.get("dateTo") or "")
    custom_date_raw = _parse_valid_iso_ymd(args.get("customDate") or "")
    custom_month_raw = (args.get("customMonth") or "").strip()
    custom_year_raw = (args.get("customYear") or "").strip()

    if preset == "yesterday":
        yest = base_date - timedelta(days=1)
        exact_iso = yest.strftime("%Y-%m-%d")
        date_from = exact_iso
        date_to = exact_iso
        summary_label = f"Date=Yesterday ({exact_iso})"
    elif preset == "lastWeek":
        wk_start = base_date - timedelta(days=7)
        wk_end = base_date - timedelta(days=1)
        date_from = wk_start.strftime("%Y-%m-%d")
        date_to = wk_end.strftime("%Y-%m-%d")
        summary_label = f"Date=Last Week ({date_from} to {date_to})"
    elif preset == "lastMonth":
        if base_date.month == 1:
            lm_year, lm_mo = base_date.year - 1, 12
        else:
            lm_year, lm_mo = base_date.year, base_date.month - 1
        month_num = lm_mo
        year_str = str(lm_year)
        summary_label = f"Date=Last Month ({_MONTH_ABBR_ARR[month_num - 1]} {year_str})"
    elif preset == "lastYear":
        year_str = str(base_date.year - 1)
        summary_label = f"Date=Last Year ({year_str})"
    else:
        date_from = date_from_raw or custom_date_raw or ""
        date_to = date_to_raw or ("" if date_from_raw else custom_date_raw) or ""
        if date_from and date_to and date_from > date_to:
            date_from, date_to = date_to, date_from
        if date_from and date_to:
            if date_from == date_to:
                exact_iso = date_from
                summary_label = f"Date={date_from}"
            else:
                summary_label = f"Date={date_from} to {date_to}"
        elif date_from:
            summary_label = f"Date>={date_from}"
        elif date_to:
            summary_label = f"Date<={date_to}"
        else:
            parsed_mo = parse_month_num(custom_month_raw)
            if parsed_mo:
                month_num = parsed_mo
            if re.fullmatch(r"(19|20)\d{2}", custom_year_raw):
                year_str = custom_year_raw
            if month_num and year_str:
                summary_label = f"Date={_MONTH_ABBR_ARR[month_num - 1]} {year_str}"
            elif month_num:
                summary_label = f"Month={_MONTH_ABBR_ARR[month_num - 1]}"
            elif year_str:
                summary_label = f"Year={year_str}"

    return {
        "active": bool(exact_iso or date_from or date_to or month_num or year_str),
        "exact_iso": exact_iso,
        "date_from": date_from,
        "date_to": date_to,
        "month_num": month_num,
        "year_str": year_str,
        "summary_label": summary_label,
    }


def row_matches_chart_date(cells: dict, keys: dict, columns: list, date_spec: dict) -> bool:
    if not date_spec or not date_spec.get("active"):
        return True
    dt = extract_row_date(cells, keys, columns)
    if date_spec.get("date_from") or date_spec.get("date_to"):
        if not dt:
            return False
        iso = dt.strftime("%Y-%m-%d")
        if date_spec.get("date_from") and iso < date_spec["date_from"]:
            return False
        if date_spec.get("date_to") and iso > date_spec["date_to"]:
            return False
        return True
    if date_spec["exact_iso"]:
        return bool(dt and dt.strftime("%Y-%m-%d") == date_spec["exact_iso"])
    if date_spec["year_str"]:
        ry = str(dt.year) if dt else extract_row_year(cells, keys, columns)
        if ry != date_spec["year_str"]:
            return False
    if date_spec["month_num"]:
        rm = dt.month if dt else (parse_month_num(cells.get(keys["month"])) if keys.get("month") else None)
        if rm != date_spec["month_num"]:
            return False
    return True


def _aggregate_bar_entries(bar_map: dict, max_bars: int = 15) -> list:
    ordered = sorted(bar_map.items(), key=lambda x: (-x[1]["total"], x[0]))
    keep = ordered[: max_bars - 1] if len(ordered) > max_bars else ordered
    out = []
    for k, v in keep:
        denom = v["onTime"] + v["overdue"]
        out.append({"name": k, **v, "compliancePct": round((v["onTime"] / denom) * 100, 1) if denom else 0.0})
    if len(ordered) > max_bars:
        rest = ordered[max_bars - 1 :]
        agg = {"total": 0, "onTime": 0, "overdue": 0, "other": 0}
        for _, v in rest:
            agg["total"] += v["total"]
            agg["onTime"] += v["onTime"]
            agg["overdue"] += v["overdue"]
            agg["other"] += v["other"]
        denom = agg["onTime"] + agg["overdue"]
        out.append({
            "name": f"Other ({len(rest)})",
            **agg,
            "compliancePct": round((agg["onTime"] / denom) * 100, 1) if denom else 0.0,
        })
    return out


def _summarize_dimension_stat(rows: list, col_key: str | None, fallback_label: str, columns: list) -> dict:
    col_meta = next((c for c in columns if c["key"] == col_key), None) if col_key else None
    label = col_meta["label"] if col_meta else fallback_label
    if not col_key:
        return {
            "found": False,
            "columnLabel": label,
            "totalRows": len(rows),
            "populatedCount": 0,
            "blankCount": len(rows),
            "distinctCount": 0,
            "breakdown": [],
        }
    counts: dict = defaultdict(int)
    populated = 0
    blank = 0
    for r in rows:
        txt = cell_text(r["cells"].get(col_key))
        if not txt:
            blank += 1
        else:
            populated += 1
            counts[txt] += 1
    breakdown = [
        {"name": name, "count": cnt, "pct": round((cnt / len(rows)) * 100, 1) if rows else 0.0}
        for name, cnt in sorted(counts.items(), key=lambda x: (-x[1], x[0]))[:8]
    ]
    return {
        "found": True,
        "columnLabel": label,
        "totalRows": len(rows),
        "populatedCount": populated,
        "blankCount": blank,
        "distinctCount": len(counts),
        "breakdown": breakdown,
    }


def compute_analytics_from_data(
    columns: list,
    all_rows: list,
    year_filter: str = "ALL",
    total_workbook_rows: int | None = None,
    all_rows_for_years: list | None = None,
) -> dict:
    keys = resolve_keys(columns)
    yf = str(year_filter or "ALL").strip()
    is_all_years = not yf or yf.upper() == "ALL"

    years = set()
    year_source = all_rows_for_years if all_rows_for_years is not None else all_rows
    for r in year_source:
        yr = extract_row_year(r["cells"], keys, columns)
        if yr:
            years.add(yr)
    available_years = sorted(years, reverse=True)

    if is_all_years:
        rows = all_rows
    else:
        rows = [r for r in all_rows if extract_row_year(r["cells"], keys, columns) == yf]

    closed_cnt = 0
    overdue_cnt = 0
    on_time_cnt = 0
    el_sum, el_cnt = 0.0, 0
    open_age_sum, open_age_cnt = 0.0, 0
    all_valid_age_sum, all_valid_age_cnt = 0.0, 0
    rows_without_date = 0

    daily = {}
    monthly = {}
    weekly = {}
    wc_bars = {}
    company_bars = {}
    comp_key = keys.get("company") or keys["workcenter"] or keys["area"]

    for r in rows:
        cells = r["cells"]
        is_closed, is_ov, is_on = classify_outcome(cells, keys)
        if is_closed:
            closed_cnt += 1
        if is_ov:
            overdue_cnt += 1
        elif is_on:
            on_time_cnt += 1

        el = to_num(cells.get(keys["elapsed"])) if keys["elapsed"] else None
        if el is not None and (el < 0 or el > 3650):
            el = None
        if el is None and is_closed and keys["notif_date"] and keys["completn_date"]:
            nd = parse_flexible_date(cells.get(keys["notif_date"]))
            cd = parse_flexible_date(cells.get(keys["completn_date"]))
            if nd and cd:
                diff = (cd - nd).days
                if 0 <= diff <= 3650:
                    el = float(diff)
        if el is not None:
            el_sum += el
            el_cnt += 1

        age = to_num(cells.get(keys["request_age"])) if keys["request_age"] else None
        if age is not None and (age < 0 or age > 3650):
            age = None
        if not is_closed:
            if age is None and keys["notif_date"]:
                nd = parse_flexible_date(cells.get(keys["notif_date"]))
                if nd:
                    diff = (datetime.now(timezone.utc).date() - nd).days
                    if 0 <= diff <= 3650:
                        age = float(diff)
            if age is not None:
                open_age_sum += age
                open_age_cnt += 1
        elif age is not None and age <= 1500:
            all_valid_age_sum += age
            all_valid_age_cnt += 1

        if keys["workcenter"]:
            wc_name = str(cells.get(keys["workcenter"]) or "(Blank)").strip() or "(Blank)"
            if wc_name not in wc_bars:
                wc_bars[wc_name] = {"total": 0, "onTime": 0, "overdue": 0, "other": 0}
            wc_bars[wc_name]["total"] += 1
            if is_ov:
                wc_bars[wc_name]["overdue"] += 1
            elif is_on:
                wc_bars[wc_name]["onTime"] += 1
            else:
                wc_bars[wc_name]["other"] += 1

        if comp_key:
            comp_name = str(cells.get(comp_key) or "(Blank)").strip() or "(Blank)"
            if comp_name not in company_bars:
                company_bars[comp_name] = {"total": 0, "onTime": 0, "overdue": 0, "other": 0}
            company_bars[comp_name]["total"] += 1
            if is_ov:
                company_bars[comp_name]["overdue"] += 1
            elif is_on:
                company_bars[comp_name]["onTime"] += 1
            else:
                company_bars[comp_name]["other"] += 1

        dt = extract_row_date(cells, keys, columns)
        if not dt:
            rows_without_date += 1
        else:
            multi_yr = len(available_years) > 1 and is_all_years
            d_key = dt.strftime("%Y-%m-%d")
            d_label = dt.strftime("%b %d, '%y") if multi_yr else dt.strftime("%b %d")
            if d_key not in daily:
                daily[d_key] = {"label": d_label, "total": 0, "closed": 0, "overdue": 0, "onTime": 0, "el_sum": 0.0, "el_cnt": 0}
            de = daily[d_key]
            de["total"] += 1
            if is_closed:
                de["closed"] += 1
            if is_ov:
                de["overdue"] += 1
            elif is_on:
                de["onTime"] += 1
            if el is not None:
                de["el_sum"] += el
                de["el_cnt"] += 1

            m_key = f"{dt.year}-{dt.month:02d}"
            m_label = dt.strftime("%b %Y")
            if m_key not in monthly:
                monthly[m_key] = {"label": m_label, "total": 0, "closed": 0, "overdue": 0, "onTime": 0, "el_sum": 0.0, "el_cnt": 0}
            me = monthly[m_key]
            me["total"] += 1
            if is_closed:
                me["closed"] += 1
            if is_ov:
                me["overdue"] += 1
            elif is_on:
                me["onTime"] += 1
            if el is not None:
                me["el_sum"] += el
                me["el_cnt"] += 1

            iso_yr, iso_wk, _ = dt.isocalendar()
            w_key = f"{iso_yr}-W{iso_wk:02d}"
            monday = dt - timedelta(days=dt.weekday())
            w_label = f"W{iso_wk:02d} '{str(iso_yr)[-2:]} ({monday.strftime('%b %d')})" if multi_yr else f"W{iso_wk:02d} ({monday.strftime('%b %d')})"
            if w_key not in weekly:
                weekly[w_key] = {"label": w_label, "total": 0, "closed": 0, "overdue": 0, "onTime": 0, "el_sum": 0.0, "el_cnt": 0}
            we = weekly[w_key]
            we["total"] += 1
            if is_closed:
                we["closed"] += 1
            if is_ov:
                we["overdue"] += 1
            elif is_on:
                we["onTime"] += 1
            if el is not None:
                we["el_sum"] += el
                we["el_cnt"] += 1

    def finalize_series(bucket: dict) -> list:
        out = []
        for k in sorted(bucket.keys()):
            v = bucket[k]
            denom = v["onTime"] + v["overdue"]
            out.append(
                {
                    "key": k,
                    "label": v["label"],
                    "total": v["total"],
                    "closed": v["closed"],
                    "overdue": v["overdue"],
                    "onTime": v["onTime"],
                    "slaCompliancePct": round((v["onTime"] / denom) * 100, 1) if denom else 0.0,
                    "avgElapsed": round(v["el_sum"] / v["el_cnt"], 1) if v["el_cnt"] else 0.0,
                }
            )
        return out

    sla_denom = on_time_cnt + overdue_cnt
    wc_bars_list = _aggregate_bar_entries(wc_bars, 15)
    company_bars_list = _aggregate_bar_entries(company_bars, 15)
    comp_col_label = next((c["label"] for c in columns if c["key"] == comp_key), "Company / Entity")

    open_cnt = len(rows) - closed_cnt
    computed_avg_age = (
        round(open_age_sum / open_age_cnt, 1)
        if open_age_cnt > 0
        else (
            (round(all_valid_age_sum / all_valid_age_cnt, 1) if all_valid_age_cnt > 0 else (round(el_sum / el_cnt, 1) if el_cnt > 0 else 0.0))
            if open_cnt == 0
            else 0.0
        )
    )

    header_stats = {
        "location": _summarize_dimension_stat(rows, keys.get("location"), "Location", columns),
        "area": _summarize_dimension_stat(rows, keys.get("area"), "Area", columns),
        "status": _summarize_dimension_stat(rows, keys.get("status2"), "Status", columns),
        "mainWorkCenter": _summarize_dimension_stat(rows, keys.get("workcenter"), "Main Work Center", columns),
    }

    return {
        "totalRows": total_workbook_rows if total_workbook_rows is not None else len(all_rows),
        "filteredRows": len(rows),
        "rowsWithoutDateCount": rows_without_date,
        "closedCount": closed_cnt,
        "openCount": open_cnt,
        "overdueCount": overdue_cnt,
        "onTimeCount": on_time_cnt,
        "slaCompliancePct": round((on_time_cnt / sla_denom) * 100, 1) if sla_denom else 0.0,
        "avgElapsedDays": round(el_sum / el_cnt, 1) if el_cnt else 0.0,
        "avgRequestAge": computed_avg_age,
        "availableYears": available_years,
        "headerStats": header_stats,
        "dailySeries": finalize_series(daily),
        "monthlySeries": finalize_series(monthly),
        "weeklySeries": finalize_series(weekly),
        "workCenterBars": wc_bars_list,
        "companyBreakdown": company_bars_list,
        "companyColumnLabel": comp_col_label,
        "workCenterPivot": build_pivot(rows, keys["workcenter"], keys["sla_status"], keys, "Main WorkCtr", "SLA Status"),
        "prioritySlaPivot": build_pivot(rows, keys["priority"], keys["sla_status"], keys, "Priority", "SLA Status"),
        "priorityAgeingPivot": build_pivot(rows, keys["priority"], keys["ageing"], keys, "Priority", "Ageing"),
        "plannerCodingPivot": build_pivot(rows, keys["planner"], keys["coding"], keys, "Planner group", "Coding code txt"),
    }


def compute_analytics(batch_record, year_filter: str = "ALL") -> dict:
    columns = json.loads(batch_record["columns_json"])
    all_rows = deserialize_rows(batch_record)
    return compute_analytics_from_data(columns, all_rows, year_filter=year_filter)


def extract_filter_options(columns: list, rows: list) -> dict:
    keys = resolve_keys(columns)
    areas, wcs, prios, slas, statuses, creators = set(), set(), set(), set(), set(), set()
    for r in rows:
        cells = r["cells"]
        if keys["area"] and cells.get(keys["area"]):
            areas.add(str(cells[keys["area"]]))
        if keys["workcenter"] and cells.get(keys["workcenter"]):
            wcs.add(str(cells[keys["workcenter"]]))
        if keys["priority"] and cells.get(keys["priority"]):
            prios.add(str(cells[keys["priority"]]))
        if keys["sla_status"] and cells.get(keys["sla_status"]):
            slas.add(str(cells[keys["sla_status"]]))
        if keys["status2"] and cells.get(keys["status2"]):
            statuses.add(str(cells[keys["status2"]]))
        if keys["created_by"] and cells.get(keys["created_by"]):
            creators.add(str(cells[keys["created_by"]]))
    return {
        "areas": sorted(areas),
        "workCenters": sorted(wcs),
        "priorities": sorted(prios),
        "slaStatuses": sorted(slas),
        "statuses": sorted(statuses),
        "createdByList": sorted(creators)[:150],
    }


BLANK_TOKEN = "__BLANK__"
MAX_FILTER_COLS = 12
MAX_FILTER_VALUES = 500


def parse_col_filters(raw, columns: list) -> dict:
    """filters={"colKey":["v1","v2"]} -> {colKey: {v1, v2}}. Unknown columns are ignored."""
    if not raw or len(raw) > 200_000:
        return {}
    try:
        data = json.loads(raw)
    except (ValueError, TypeError):
        return {}
    if not isinstance(data, dict):
        return {}
    valid = {c["key"] for c in columns}
    out = {}
    for key, vals in list(data.items())[:MAX_FILTER_COLS]:
        if key in valid and isinstance(vals, list) and vals:
            out[key] = {str(v) for v in vals[:MAX_FILTER_VALUES]}
    return out


def cell_text(v) -> str:
    return "" if v is None else str(v).strip()


def row_matches_col_filters(cells: dict, col_filters: dict) -> bool:
    for key, allowed in col_filters.items():
        txt = cell_text(cells.get(key))
        if (BLANK_TOKEN if txt == "" else txt) not in allowed:
            return False
    return True


def row_matches_search(cells: dict, terms: list, phrase: str, qcol: str, qmode: str) -> bool:
    """Excel-Find style. contains: every typed word must appear (any order). exact: whole cell equals phrase."""
    if qcol != "ALL":
        txt = cell_text(cells.get(qcol)).lower()
        return txt == phrase if qmode == "exact" else all(t in txt for t in terms)
    if qmode == "exact":
        return any(cell_text(v).lower() == phrase for v in cells.values())
    blob = " ".join(cell_text(v) for v in cells.values()).lower()
    return all(t in blob for t in terms)


def apply_filters_and_sort(columns: list, rows: list, args) -> tuple[list, str]:
    keys = resolve_keys(columns)
    q = (args.get("q") or "").strip().lower()[:200]
    q_terms = q.split()
    qcol = (args.get("qcol") or "ALL").strip()
    qmode = (args.get("qmode") or "contains").strip().lower()
    if qmode not in ("contains", "exact"):
        qmode = "contains"
    if qcol != "ALL" and qcol not in {c["key"] for c in columns}:
        qcol = "ALL"
    col_filters = parse_col_filters(args.get("filters"), columns)
    col_labels_map = {c["key"]: c["label"] for c in columns}
    area = (args.get("area") or "ALL").strip()
    workctr = (args.get("workctr") or "ALL").strip()
    priority = (args.get("priority") or "ALL").strip()
    status2 = (args.get("status2") or "ALL").strip()
    sla = (args.get("sla") or "ALL").strip()
    created_by = (args.get("created_by") or "ALL").strip()
    year_val = (args.get("year") or "ALL").strip()
    chart_date_spec = resolve_chart_date_filter(args)

    parts = []
    if area != "ALL":
        parts.append(f"Area={area}")
    if workctr != "ALL":
        parts.append(f"WorkCtr={workctr}")
    if priority != "ALL":
        parts.append(f"Priority={priority}")
    if status2 != "ALL":
        parts.append(f"Status={status2}")
    if sla != "ALL":
        parts.append(f"SLA={sla}")
    if created_by != "ALL":
        parts.append(f"CreatedBy={created_by}")
    if year_val and year_val.upper() != "ALL":
        parts.append(f"Year={year_val}")
    if chart_date_spec["active"] and chart_date_spec["summary_label"]:
        parts.append(chart_date_spec["summary_label"])
    for fkey, fvals in col_filters.items():
        shown = ", ".join(sorted(("(Blanks)" if v == BLANK_TOKEN else v) for v in fvals)[:4])
        more = f" +{len(fvals) - 4}" if len(fvals) > 4 else ""
        parts.append(f"{col_labels_map.get(fkey, fkey)}=[{shown}{more}]")
    if q:
        scope = "" if qcol == "ALL" else f" in {col_labels_map.get(qcol, qcol)}"
        parts.append(f'Search{"(exact)" if qmode == "exact" else ""}="{q}"{scope}')

    has_filter = bool(parts)
    if not has_filter:
        matched = rows
    else:
        matched = []
        for r in rows:
            cells = r["cells"]
            if area != "ALL" and keys["area"] and str(cells.get(keys["area"]) or "") != area:
                continue
            if workctr != "ALL" and keys["workcenter"] and str(cells.get(keys["workcenter"]) or "") != workctr:
                continue
            if priority != "ALL" and keys["priority"] and str(cells.get(keys["priority"]) or "") != priority:
                continue
            if created_by != "ALL" and keys["created_by"] and str(cells.get(keys["created_by"]) or "") != created_by:
                continue
            if sla != "ALL":
                if sla == "__ON_TIME__":
                    if not classify_outcome(cells, keys)[2]:
                        continue
                elif sla == "__OVERDUE__":
                    if not classify_outcome(cells, keys)[1]:
                        continue
                elif keys["sla_status"] and str(cells.get(keys["sla_status"]) or "").upper() != sla.upper():
                    continue
            if status2 != "ALL":
                if status2 == "__OPEN__":
                    if classify_outcome(cells, keys)[0]:
                        continue
                elif status2 == "__CLOSED__":
                    if not classify_outcome(cells, keys)[0]:
                        continue
                elif keys["status2"] and str(cells.get(keys["status2"]) or "").lower() != status2.lower():
                    continue
            if year_val and year_val.upper() != "ALL" and extract_row_year(cells, keys, columns) != year_val:
                continue
            if chart_date_spec["active"] and not row_matches_chart_date(cells, keys, columns, chart_date_spec):
                continue
            if col_filters and not row_matches_col_filters(cells, col_filters):
                continue
            if q and not row_matches_search(cells, q_terms, q, qcol, qmode):
                continue
            matched.append(r)

    sort1 = (args.get("sort1") or "ROW_INDEX").strip()
    dir1 = (args.get("dir1") or "asc").strip().lower()
    sort2 = (args.get("sort2") or "NONE").strip()
    dir2 = (args.get("dir2") or "asc").strip().lower()

    if sort1 == "ROW_INDEX" and dir1 == "asc" and sort2 == "NONE":
        return matched, ", ".join(parts)

    col_map = {c["key"]: c for c in columns}

    def sort_tuple(row, key, col_meta, descending):
        if key == "ROW_INDEX":
            val = row["rowIndex"]
            return (0, -val if descending else val)
        raw = row["cells"].get(key)
        is_empty = raw is None or str(raw).strip() == ""
        if is_empty:
            return (1, 0)
        if col_meta and col_meta.get("isDate"):
            dt = parse_flexible_date(raw)
            if dt:
                ord_val = dt.toordinal()
                return (0, -ord_val if descending else ord_val)
        if (col_meta and col_meta.get("isNumeric")) or isinstance(raw, (int, float)):
            num = to_num(raw)
            if num is not None:
                return (0, -num if descending else num)
        s = str(raw).lower()
        return (0, tuple(-ord(ch) for ch in s[:24]) if descending else s)

    def make_comparator(s_key, s_dir):
        meta = col_map.get(s_key)
        desc = s_dir == "desc"
        return lambda r: sort_tuple(r, s_key, meta, desc)

    sorted_rows = list(matched)
    sorted_rows.sort(key=lambda r: r["rowIndex"])
    if sort2 != "NONE":
        sorted_rows.sort(key=make_comparator(sort2, dir2))
    sorted_rows.sort(key=make_comparator(sort1, dir1))

    summary_parts = list(parts)
    if sort1 != "ROW_INDEX" or dir1 != "asc":
        label1 = col_map.get(sort1, {}).get("label", sort1)
        summary_parts.append(f"Sort: {label1} ({dir1.upper()})")

    return sorted_rows, " · ".join(summary_parts)


@app.route("/login")
def login_page():
    if current_user():
        return redirect("/")
    return render_template("login.html")


@app.route("/api/auth/login", methods=["POST"])
def api_auth_login():
    data = request.get_json(silent=True) or {}
    password = data.get("password")
    ip = client_ip()

    if not isinstance(password, str) or not (1 <= len(password) <= 128):
        return jsonify({
            "error": "Enter your password.",
            "fields": ["password"],
            "fieldErrors": {"password": "Password is required."},
        }), 400

    wait = throttle_wait("owner", ip)
    if wait:
        resp = jsonify({
            "error": f"Too many attempts. Try again in {wait} seconds.",
            "fields": ["password"],
            "fieldErrors": {"password": f"Locked for {wait} seconds."},
        })
        resp.status_code = 429
        resp.headers["Retry-After"] = str(wait)
        return resp

    if check_password_hash(SINGLE_USER_PASSWORD_HASH, password):
        clear_login_failures("owner", ip)
        sid = secrets.token_urlsafe(32)
        session.clear()
        now = time.time()
        session.update({
            "sid": sid,
            "boot": SERVER_BOOT_ID,
            "uid": "single:1",
            "username": SINGLE_USER_NAME,
            "email": "",
            "sv": 1,
            "login_at": now,
            "last_seen": now,
        })
        session.permanent = False
        return jsonify({"ok": True, "username": SINGLE_USER_NAME})

    record_login_failure("owner", ip)
    time.sleep(0.25 + random.random() * 0.25)
    return jsonify({
        "error": "Incorrect password.",
        "fields": ["password"],
        "fieldErrors": {"password": "Incorrect password."},
    }), 401


@app.route("/api/auth/change-password", methods=["POST"])
def api_auth_change_password():
    uname = current_user()
    if not uname:
        return jsonify({"error": "Authentication required."}), 401
    return jsonify({"error": "Single-user fixed password mode is active."}), 403


@app.route("/api/auth/security-alerts", methods=["GET"])
def api_auth_security_alerts():
    uname = current_user()
    if not uname:
        return jsonify({"error": "Authentication required."}), 401
    return jsonify([])


@app.route("/api/auth/security-alerts/clear", methods=["POST"])
def api_auth_security_alerts_clear():
    uname = current_user()
    if not uname:
        return jsonify({"error": "Authentication required."}), 401
    return jsonify({"ok": True})


@app.route("/api/auth/logout", methods=["POST"])
def api_auth_logout():
    sid = session.get("sid")
    if sid:
        init_db()
        with get_db() as conn:
            conn.execute("INSERT OR IGNORE INTO revoked_sessions (sid, revoked_at) VALUES (?, ?)", (sid, time.time()))
    session.clear()
    resp = make_response(jsonify({"ok": True}))
    resp.delete_cookie(app.config["SESSION_COOKIE_NAME"], path="/", httponly=True, samesite="Lax", secure=IS_HTTPS)
    resp.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0, private"
    return resp


@app.route("/api/auth/me", methods=["GET"])
def api_auth_me():
    uname = current_user()
    if not uname:
        return jsonify({"error": "Authentication required."}), 401
    return jsonify({"username": uname, "email": session.get("email", "")})


@app.route("/")
def dashboard_page():
    return render_template("index.html")


@app.route("/reports")
def reports_page():
    return render_template("reports.html")


@app.route("/custom-charts")
def custom_charts_page():
    return render_template("custom_charts.html")


@app.route("/manual")
def manual_page():
    return render_template("manual.html")


@app.route("/profile")
def profile_page():
    return render_template("profile.html")


@app.route("/api/profile", methods=["GET", "POST"])
def api_profile():
    init_db()
    if request.method == "GET":
        with get_db() as conn:
            row = conn.execute("SELECT * FROM user_profile WHERE id = 1").fetchone()
        if not row:
            return jsonify({
                "fullName": "",
                "role": "",
                "department": "",
                "employeeId": "",
                "email": "",
                "phone": "",
                "notes": "",
                "photoDataUrl": "",
                "updatedAt": "",
            })
        return jsonify({
            "fullName": row["full_name"],
            "role": row["role"],
            "department": row["department"],
            "employeeId": row["employee_id"],
            "email": row["email"],
            "phone": row["phone"],
            "notes": row["notes"],
            "photoDataUrl": row["photo_data_url"],
            "updatedAt": row["updated_at"],
        })

    data = request.get_json(silent=True) or {}
    updated_at = datetime.now(timezone.utc).isoformat()
    with get_db() as conn:
        conn.execute(
            """
            INSERT INTO user_profile (id, full_name, role, department, employee_id, email, phone, notes, photo_data_url, updated_at)
            VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                full_name=excluded.full_name,
                role=excluded.role,
                department=excluded.department,
                employee_id=excluded.employee_id,
                email=excluded.email,
                phone=excluded.phone,
                notes=excluded.notes,
                photo_data_url=excluded.photo_data_url,
                updated_at=excluded.updated_at
            """,
            (
                str(data.get("fullName") or ""),
                str(data.get("role") or ""),
                str(data.get("department") or ""),
                str(data.get("employeeId") or ""),
                str(data.get("email") or ""),
                str(data.get("phone") or ""),
                str(data.get("notes") or ""),
                str(data.get("photoDataUrl") or ""),
                updated_at,
            ),
        )
    return jsonify({**data, "updatedAt": updated_at})


@app.route("/api/personal-files", methods=["GET", "POST"])
def api_personal_files():
    init_db()
    if request.method == "GET":
        with get_db() as conn:
            rows = conn.execute("SELECT id, name, mime_type, size, data_url, uploaded_at FROM personal_files ORDER BY id DESC").fetchall()
        return jsonify([
            {
                "id": str(r["id"]),
                "name": r["name"],
                "mimeType": r["mime_type"],
                "size": r["size"],
                "dataUrl": r["data_url"],
                "uploadedAt": r["uploaded_at"],
            }
            for r in rows
        ])

    files = request.files.getlist("files")
    if not files:
        return jsonify({"error": "No files uploaded"}), 400
    ext_mime_map = {
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".webp": "image/webp",
        ".gif": "image/gif",
        ".pdf": "application/pdf",
        ".doc": "application/msword",
        ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ".xls": "application/vnd.ms-excel",
        ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        ".csv": "text/csv",
        ".txt": "text/plain",
    }
    saved = []
    uploaded_at = datetime.now(timezone.utc).isoformat()
    with get_db() as conn:
        for f in files:
            raw = f.read()
            if len(raw) > 20 * 1024 * 1024:
                return jsonify({"error": f"File '{f.filename}' exceeds 20 MB vault limit."}), 400
            fname = os.path.basename(f.filename or "file")
            ext = os.path.splitext(fname)[1].lower()
            mime = f.mimetype or ""
            if not mime or mime == "application/octet-stream":
                mime = ext_mime_map.get(ext, "application/octet-stream")
            b64 = base64.b64encode(raw).decode("ascii")
            data_url = f"data:{mime};base64,{b64}"
            cur = conn.execute(
                "INSERT INTO personal_files (name, mime_type, size, data_url, uploaded_at) VALUES (?, ?, ?, ?, ?)",
                (fname, mime, len(raw), data_url, uploaded_at),
            )
            saved.append({
                "id": str(cur.lastrowid),
                "name": fname,
                "mimeType": mime,
                "size": len(raw),
                "dataUrl": data_url,
                "uploadedAt": uploaded_at,
            })
    return jsonify(saved), 201


@app.route("/api/personal-files/<int:file_id>", methods=["DELETE"])
def api_delete_personal_file(file_id: int):
    init_db()
    with get_db() as conn:
        conn.execute("DELETE FROM personal_files WHERE id = ?", (file_id,))
    return jsonify({"deleted": file_id})


YOUTUBE_ID_RE = re.compile(
    r"(?:youtube\.com/(?:watch\?(?:.*&)?v=|embed/|shorts/)|youtu\.be/)([A-Za-z0-9_-]{11})"
)


def _extract_yt_videos_from_node(node, out: list, seen: set):
    if isinstance(node, dict):
        vr = node.get("videoRenderer")
        if isinstance(vr, dict):
            vid = vr.get("videoId")
            if isinstance(vid, str) and len(vid) == 11 and vid not in seen:
                seen.add(vid)
                title_runs = (vr.get("title") or {}).get("runs") or []
                title = "".join(r.get("text", "") for r in title_runs).strip() or (vr.get("title") or {}).get("simpleText", "YouTube Track")
                ch_runs = ((vr.get("ownerText") or vr.get("longBylineText") or {}).get("runs")) or []
                channel = "".join(r.get("text", "") for r in ch_runs).strip() or "YouTube"
                duration = (vr.get("lengthText") or {}).get("simpleText", "") or ""
                thumbs = (vr.get("thumbnail") or {}).get("thumbnails") or []
                thumb_url = thumbs[-1].get("url", "") if thumbs else f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
                if thumb_url.startswith("//"):
                    thumb_url = "https:" + thumb_url
                out.append({
                    "videoId": vid,
                    "title": title,
                    "channel": channel,
                    "duration": duration,
                    "thumbnailUrl": thumb_url,
                })
        for v in node.values():
            if len(out) >= 12:
                break
            _extract_yt_videos_from_node(v, out, seen)
    elif isinstance(node, list):
        for item in node:
            if len(out) >= 12:
                break
            _extract_yt_videos_from_node(item, out, seen)


@app.route("/api/music/youtube-search", methods=["GET"])
def api_music_youtube_search():
    q = (request.args.get("q") or "").strip()
    if not q:
        return jsonify({"results": []})

    m = YOUTUBE_ID_RE.search(q)
    direct_id = m.group(1) if m else (q if re.fullmatch(r"[A-Za-z0-9_-]{11}", q) else None)
    if direct_id:
        title = f"YouTube Track ({direct_id})"
        channel = "YouTube"
        thumb = f"https://i.ytimg.com/vi/{direct_id}/hqdefault.jpg"
        try:
            safe_oembed = assert_safe_outbound_url("https://www.youtube.com/oembed", {"www.youtube.com"})
            oe = requests.get(
                safe_oembed,
                params={"url": f"https://www.youtube.com/watch?v={direct_id}", "format": "json"},
                timeout=6,
                allow_redirects=False,
            )
            if oe.ok:
                meta = oe.json()
                title = meta.get("title") or title
                channel = meta.get("author_name") or channel
                thumb = meta.get("thumbnail_url") or thumb
        except (requests.RequestException, ValueError):
            pass
        return jsonify({
            "results": [{
                "videoId": direct_id,
                "title": title,
                "channel": channel,
                "duration": "",
                "thumbnailUrl": thumb,
            }]
        })

    try:
        safe_search = assert_safe_outbound_url("https://www.youtube.com/results", {"www.youtube.com"})
        resp = requests.get(
            safe_search,
            params={"search_query": q},
            headers={
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
                "Accept-Language": "en-US,en;q=0.9",
            },
            timeout=10,
            allow_redirects=False,
        )
        if not resp.ok:
            return jsonify({"error": f"YouTube search returned HTTP {resp.status_code}. Try pasting a YouTube URL."}), 502
        match = re.search(r"var\s+ytInitialData\s*=\s*(\{.*?\});</script>", resp.text, re.DOTALL)
        if not match:
            match = re.search(r"ytInitialData\s*=\s*(\{.*?\});", resp.text, re.DOTALL)
        if not match:
            return jsonify({"error": "Could not parse YouTube results right now. Paste a direct YouTube URL instead."}), 502
        data = json.loads(match.group(1))
        results = []
        _extract_yt_videos_from_node(data, results, set())
        return jsonify({"results": results})
    except requests.RequestException:
        return jsonify({"error": "Unable to reach YouTube search right now. Paste a direct YouTube URL or play saved tracks."}), 503
    except Exception as exc:
        return jsonify({"error": f"YouTube search error: {exc}"}), 500


@app.route("/api/music/tracks", methods=["GET", "POST"])
def api_music_tracks():
    init_db()
    if request.method == "GET":
        with get_db() as conn:
            rows = conn.execute(
                "SELECT id, video_id, title, channel, duration, thumbnail_url, added_at FROM music_tracks ORDER BY id DESC"
            ).fetchall()
        return jsonify([
            {
                "id": r["id"],
                "videoId": r["video_id"],
                "title": r["title"],
                "channel": r["channel"],
                "duration": r["duration"],
                "thumbnailUrl": r["thumbnail_url"],
                "addedAt": r["added_at"],
            }
            for r in rows
        ])

    data = request.get_json(silent=True) or {}
    vid = str(data.get("videoId") or "").strip()
    if not re.fullmatch(r"[A-Za-z0-9_-]{11}", vid):
        return jsonify({"error": "Valid 11-character YouTube video ID required."}), 400
    title = str(data.get("title") or f"YouTube Track ({vid})").strip()[:200]
    channel = str(data.get("channel") or "YouTube").strip()[:120]
    duration = str(data.get("duration") or "").strip()[:30]
    raw_thumb = str(data.get("thumbnailUrl") or "").strip()[:300]
    thumb = raw_thumb if re.match(r"^https://[A-Za-z0-9._-]+/", raw_thumb) else f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
    added_at = datetime.now(timezone.utc).isoformat()
    with get_db() as conn:
        conn.execute(
            """
            INSERT INTO music_tracks (video_id, title, channel, duration, thumbnail_url, added_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(video_id) DO UPDATE SET
                title=excluded.title,
                channel=excluded.channel,
                duration=excluded.duration,
                thumbnail_url=excluded.thumbnail_url,
                added_at=excluded.added_at
            """,
            (vid, title, channel, duration, thumb, added_at),
        )
        row = conn.execute(
            "SELECT id, video_id, title, channel, duration, thumbnail_url, added_at FROM music_tracks WHERE video_id = ?",
            (vid,),
        ).fetchone()
    return jsonify({
        "id": row["id"],
        "videoId": row["video_id"],
        "title": row["title"],
        "channel": row["channel"],
        "duration": row["duration"],
        "thumbnailUrl": row["thumbnail_url"],
        "addedAt": row["added_at"],
    }), 201


@app.route("/api/music/tracks/<int:track_id>", methods=["DELETE"])
def api_delete_music_track(track_id: int):
    init_db()
    with get_db() as conn:
        conn.execute("DELETE FROM music_tracks WHERE id = ?", (track_id,))
    return jsonify({"deleted": track_id})


@app.route("/api/graph-config", methods=["GET", "POST"])
def api_graph_config():
    if request.method == "GET":
        return jsonify(load_graph_config())
    patch = request.get_json(silent=True) or {}
    return jsonify(persist_graph_config(patch))


@app.route("/api/company-colors", methods=["POST"])
def api_company_colors():
    body = request.get_json(silent=True) or {}
    rules = body.get("rules")
    if not isinstance(rules, list):
        if body.get("company") and body.get("color"):
            rules = [
                {
                    "company": body["company"],
                    "color": body["color"],
                    "icon": body.get("icon", "building"),
                    "iconDataUrl": body.get("iconDataUrl", ""),
                    "note": body.get("note", ""),
                }
            ]
        else:
            rules = []
    return jsonify(upsert_company_color_rules(rules))


@app.route("/api/company-colors/<rule_id>", methods=["DELETE"])
def api_delete_company_color(rule_id: str):
    init_db()
    with get_db() as conn:
        conn.execute("DELETE FROM company_colors WHERE id = ?", (rule_id,))
    return jsonify(load_graph_config())


@app.route("/api/graph-reports", methods=["GET", "POST"])
def api_graph_reports():
    init_db()
    if request.method == "GET":
        with get_db() as conn:
            rows = conn.execute(
                "SELECT id, batch_id, batch_name, title, notes, config_json, summary_json, created_at FROM saved_graph_reports ORDER BY created_at DESC"
            ).fetchall()
        return jsonify([
            {
                "id": r["id"],
                "batchId": r["batch_id"],
                "batchName": r["batch_name"],
                "title": r["title"],
                "notes": r["notes"],
                "config": json.loads(r["config_json"]),
                "summarySnapshot": json.loads(r["summary_json"]),
                "createdAt": r["created_at"],
            }
            for r in rows
        ])

    body = request.get_json(silent=True) or {}
    now_iso = datetime.now(timezone.utc).isoformat()
    rep_id = f"gr_{int(datetime.now().timestamp() * 1000)}"
    cfg = body.get("config") or load_graph_config()
    summary = body.get("summarySnapshot") or {}
    with get_db() as conn:
        conn.execute(
            """
            INSERT INTO saved_graph_reports (id, batch_id, batch_name, title, notes, config_json, summary_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                rep_id,
                int(body.get("batchId") or 0),
                str(body.get("batchName") or "Workbook Report"),
                str(body.get("title") or "Customized Graph Report"),
                str(body.get("notes") or ""),
                json.dumps(cfg),
                json.dumps(summary),
                now_iso,
            ),
        )
    return jsonify({
        "id": rep_id,
        "batchId": int(body.get("batchId") or 0),
        "batchName": str(body.get("batchName") or "Workbook Report"),
        "title": str(body.get("title") or "Customized Graph Report"),
        "notes": str(body.get("notes") or ""),
        "config": cfg,
        "summarySnapshot": summary,
        "createdAt": now_iso,
    }), 201


@app.route("/api/graph-reports/<report_id>", methods=["DELETE"])
def api_delete_graph_report(report_id: str):
    init_db()
    with get_db() as conn:
        conn.execute("DELETE FROM saved_graph_reports WHERE id = ?", (report_id,))
    return jsonify({"deleted": report_id})


def serialize_custom_chart_row(r) -> dict:
    return {
        "id": r["id"],
        "chartType": r["chart_type"],
        "reportName": r["report_name"],
        "notes": r["notes"],
        "variables": json.loads(r["variables_json"] or "[]"),
        "entries": json.loads(r["entries_json"] or "[]"),
        "createdAt": r["created_at"],
        "updatedAt": r["updated_at"],
    }


@app.route("/api/custom-charts", methods=["GET", "POST"])
def api_custom_charts():
    init_db()
    if request.method == "GET":
        with get_db() as conn:
            rows = conn.execute(
                "SELECT id, chart_type, report_name, notes, variables_json, entries_json, created_at, updated_at FROM custom_charts ORDER BY updated_at DESC"
            ).fetchall()
        return jsonify([serialize_custom_chart_row(r) for r in rows])

    body = request.get_json(silent=True) or {}
    report_name = str(body.get("reportName") or "").strip()
    if not report_name:
        return jsonify({"error": "Report name is required."}), 400
    raw_type = str(body.get("chartType") or "bar")
    chart_type = raw_type if raw_type in ("line", "bar", "horizontalBar", "pie", "doughnut") else "bar"
    variables = body.get("variables") if isinstance(body.get("variables"), list) else []
    entries = body.get("entries") if isinstance(body.get("entries"), list) else []
    now_iso = datetime.now(timezone.utc).isoformat()
    chart_id = str(body.get("id") or "").strip() or f"cmc_{int(datetime.now().timestamp() * 1000)}"

    with get_db() as conn:
        existing = conn.execute("SELECT created_at FROM custom_charts WHERE id = ?", (chart_id,)).fetchone()
        created_at = existing["created_at"] if existing else now_iso
        conn.execute(
            """
            INSERT INTO custom_charts (id, chart_type, report_name, notes, variables_json, entries_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                chart_type=excluded.chart_type,
                report_name=excluded.report_name,
                notes=excluded.notes,
                variables_json=excluded.variables_json,
                entries_json=excluded.entries_json,
                updated_at=excluded.updated_at
            """,
            (
                chart_id,
                chart_type,
                report_name,
                str(body.get("notes") or ""),
                json.dumps(variables),
                json.dumps(entries),
                created_at,
                now_iso,
            ),
        )
        saved = conn.execute(
            "SELECT id, chart_type, report_name, notes, variables_json, entries_json, created_at, updated_at FROM custom_charts WHERE id = ?",
            (chart_id,),
        ).fetchone()
    return jsonify(serialize_custom_chart_row(saved)), 201


@app.route("/api/custom-charts/<chart_id>", methods=["PUT", "DELETE"])
def api_custom_chart_item(chart_id: str):
    init_db()
    if request.method == "DELETE":
        with get_db() as conn:
            conn.execute("DELETE FROM custom_charts WHERE id = ?", (chart_id,))
        return jsonify({"deleted": chart_id})

    body = request.get_json(silent=True) or {}
    report_name = str(body.get("reportName") or "").strip()
    if not report_name:
        return jsonify({"error": "Report name is required."}), 400
    raw_type = str(body.get("chartType") or "bar")
    chart_type = raw_type if raw_type in ("line", "bar", "horizontalBar", "pie", "doughnut") else "bar"
    variables = body.get("variables") if isinstance(body.get("variables"), list) else []
    entries = body.get("entries") if isinstance(body.get("entries"), list) else []
    now_iso = datetime.now(timezone.utc).isoformat()

    with get_db() as conn:
        existing = conn.execute("SELECT created_at FROM custom_charts WHERE id = ?", (chart_id,)).fetchone()
        created_at = existing["created_at"] if existing else now_iso
        conn.execute(
            """
            INSERT INTO custom_charts (id, chart_type, report_name, notes, variables_json, entries_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                chart_type=excluded.chart_type,
                report_name=excluded.report_name,
                notes=excluded.notes,
                variables_json=excluded.variables_json,
                entries_json=excluded.entries_json,
                updated_at=excluded.updated_at
            """,
            (
                chart_id,
                chart_type,
                report_name,
                str(body.get("notes") or ""),
                json.dumps(variables),
                json.dumps(entries),
                created_at,
                now_iso,
            ),
        )
        saved = conn.execute(
            "SELECT id, chart_type, report_name, notes, variables_json, entries_json, created_at, updated_at FROM custom_charts WHERE id = ?",
            (chart_id,),
        ).fetchone()
    return jsonify(serialize_custom_chart_row(saved))


_NAMED_COLORS_MAP = {
    "red": "#dc2626", "crimson": "#be123c", "blue": "#2563eb", "sky": "#0284c7",
    "green": "#059669", "emerald": "#10b981", "amber": "#d97706", "orange": "#ea580c",
    "yellow": "#ca8a04", "purple": "#7c3aed", "violet": "#6d28d9", "indigo": "#4f46e5",
    "pink": "#db2777", "rose": "#e11d48", "teal": "#0d9488", "black": "#18181b", "slate": "#475569",
}

_BUILTIN_GUIDE_KNOWLEDGE = [
    ("upload", "Workspace opens clean with zero rows until you upload an .xlsx, .xlsm, or .csv workbook so artificial data never mixes with operational work orders."),
    ("13,000", "Upload .xlsx, .xlsm, or .csv files up to 100 MB (13,000–126,000+ rows). Multi-tab workbooks automatically select Raw Data, data, or the largest tab."),
    ("sheet", "Multi-sheet workbooks automatically pick Raw Data, data, or notifications, and show a live progress bar while converting."),
    ("conversion review lock", "After upload, History/Manual navigation is locked until you inspect the grid, pivots, and charts and click 'Satisfied — Save to History' or discard to re-upload."),
    ("satisfied", "Click 'Satisfied — Save to History' inside Workspace to confirm the batch, unlock navigation, and archive it into History & Exports."),
    ("data type dropdown", "Use the Data Type / Columns dropdown in Workspace Explorer to switch cleanly between All Excel Columns (A–AN) and Categories 1–5 without breaking lines."),
    ("category column", "Pick any field in 'Filter by Category Column' and click 'Filter Values ▾' to search, sort, and multi-select values or (Blanks)."),
    ("multi-sort", "Use Primary and Secondary Multi-Sort rules above the grid; blank values automatically sort cleanly after populated values."),
    ("40", "Click any row in the 500-row paginated table to open the 40-column Row Inspector modal, or use 'Go to result #' to jump directly to a row."),
    ("pivot", "LedgerGrid computes 5 reconciled pivot summaries (WorkCtr × SLA, Priority × SLA, Priority × Ageing, Planner × Coding, plus Custom Pivot) where Row Totals, Column Totals, and Grand Total always reconcile 100%."),
    ("custom pivot", "Click the Custom Pivot tab above the Pivot Summary table to pick any Row column, Column header, and Metric (Count, Avg Elapsed Days, or Avg Request Age)."),
    ("font", "Roboto is enabled by default with spacious chart margins and top legend spacing. Click 'Customize Fonts & Colors' in Graph Style Studio to change fonts, weights, or colors."),
    ("custom chart", "Open Custom Charts from the sidebar to pick Chart Type, Name, Variables/Companies with hex colors or icons/logos, and add entries repeatedly."),
    ("batch", "In History & Exports, click Today, Past 7 Days, or Past 30 Days KPI cards to filter saved workbooks, or run Batch-to-Batch Diff Comparison to inspect SLA shifts."),
    ("export", "Use Filtered PDF, Export Filtered Excel, or Export Graphs PDF in Workspace to export multi-sheet reports or chart snapshots."),
    ("vault", "Open Personal Information to update your operator photo, rotate your password via Change Password, preview/store Pictures, PDFs, or Word docs, and stream calm Undertale/Deltarune/Minecraft playlists or YouTube tracks."),
    ("login", "Every session starts at Login with 3 inputs (letters-only Username, @gmail.com, Password). 3 failed sign-ins send a Gmail security alert, Forgot Password issues a 6-digit recovery code, and Sign Out blocks browser Back navigation."),
]


def _dispatch_ai_ready_event(prompt_id: str, message: str, ctx: str, current_cfg: dict) -> dict | None:
    init_db()
    with get_db() as conn:
        batches = conn.execute(
            "SELECT id, file_name, sheet_name, row_count, column_count, uploaded_at, columns_json, rows_json, rows_blob "
            "FROM report_batches WHERE is_confirmed = 1 ORDER BY id DESC"
        ).fetchall()
        custom_cnt = conn.execute("SELECT COUNT(*) AS cnt FROM custom_charts").fetchone()["cnt"]
        gr_cnt = conn.execute("SELECT COUNT(*) AS cnt FROM saved_graph_reports").fetchone()["cnt"]

    pid = (prompt_id or "").strip().lower()
    if pid == "live_summary":
        if not batches:
            return {
                "reply": (
                    f"No confirmed workbooks saved yet ({custom_cnt} custom chart(s), {gr_cnt} saved graph report(s)). "
                    "Upload a CSV or Excel workbook in Workspace & Pivots to compute live SLA metrics and pivots."
                ),
                "actionsExecuted": ["Inspected live database"],
                "graphConfig": current_cfg,
                "suggestedActions": [
                    {"label": "Open Workspace", "type": "navigate", "href": "/reports"},
                    {"label": "Open Custom Charts", "type": "navigate", "href": "/custom-charts"},
                ],
                "source": "event_handler",
            }
        latest = batches[0]
        cols = json.loads(latest["columns_json"])
        rows = deserialize_rows(latest)
        an = compute_analytics_from_data(cols, rows, year_filter="ALL")
        total_all_rows = sum(int(b["row_count"] or 0) for b in batches)
        return {
            "reply": (
                f"Workspace Summary ({len(batches)} confirmed batch(es), {total_all_rows:,} combined rows):\n"
                f"• Latest: {latest['file_name']} ({latest['sheet_name']}) — {an['totalRows']:,} rows × {len(cols)} columns\n"
                f"• Closed: {an['closedCount']:,} · Open Backlog: {an['openCount']:,}\n"
                f"• SLA Compliance: {an['slaCompliancePct']}% (On Time: {an['onTimeCount']:,} · Overdue: {an['overdueCount']:,})\n"
                f"• Saved Studio Assets: {custom_cnt} Custom Chart(s), {gr_cnt} Graph Report(s)"
            ),
            "actionsExecuted": ["Computed live SLA summary from database"],
            "graphConfig": current_cfg,
            "suggestedActions": [
                {"label": "Print History PDF", "type": "print_history_pdf"},
                {"label": "Open Workspace", "type": "navigate", "href": "/reports"},
            ],
            "source": "event_handler",
        }

    if pid == "brand_rules_list":
        rules = current_cfg.get("companyColors") or []
        if not rules:
            return {
                "reply": (
                    "No company brand rules are saved yet. Save one in Custom Charts (or run the Company ABC prompt) "
                    "and it will apply automatically whenever that company is used."
                ),
                "actionsExecuted": ["Checked Saved Brand Rules (0 found)"],
                "graphConfig": current_cfg,
                "suggestedActions": [
                    {"label": "Save Company ABC (red + gear)", "type": "run_prompt", "promptId": "auto_brand_abc"},
                    {"label": "Open Custom Charts", "type": "navigate", "href": "/custom-charts"},
                ],
                "source": "event_handler",
            }
        lines = [
            f"• {r['company']}: {r['color']} · icon '{r.get('icon') or 'building'}'{' · PNG logo' if r.get('iconDataUrl') else ''}"
            for r in rules
        ]
        return {
            "reply": f"Saved Company Brand Rules ({len(rules)}):\n" + "\n".join(lines),
            "actionsExecuted": [f"Loaded {len(rules)} saved company rule(s)"],
            "graphConfig": current_cfg,
            "suggestedActions": [
                {"label": "Open Custom Charts", "type": "navigate", "href": "/custom-charts"},
            ],
            "source": "event_handler",
        }

    if pid == "auto_brand_abc":
        updated_cfg = upsert_company_color_rules(
            [{"company": "Company ABC", "color": "#dc2626", "icon": "settings", "note": "Saved via AI Ready Prompt"}]
        )
        return {
            "reply": (
                "Saved brand rule: Company ABC → Red (#dc2626) + Settings Gear icon.\n"
                "Any chart using 'Company ABC' in Custom Charts or Workspace will now apply this color and icon automatically."
            ),
            "actionsExecuted": ["Saved Company ABC (#dc2626, settings icon)"],
            "graphConfig": updated_cfg,
            "suggestedActions": [
                {"label": "Open Custom Charts", "type": "navigate", "href": "/custom-charts"},
                {"label": "Show Saved Rules", "type": "run_prompt", "promptId": "brand_rules_list"},
            ],
            "source": "event_handler",
        }

    guide_map = {
        "custom_charts_guide": (
            "Saved Company Icons & Colors:\n"
            "1. Open Custom Charts and add a rule under Saved Company Brand Rules (pick color, icon like Settings Gear, or upload a PNG logo).\n"
            "2. Typing a matching company name in Step 3 auto-fills its color and icon, and keeping Auto-Save checked remembers new ones.\n"
            "3. Click '+ Use' on any saved company rule to insert it into your active chart immediately.",
            [{"label": "Open Custom Charts", "type": "navigate", "href": "/custom-charts"}],
        ),
        "pdf_export_guide": (
            "Complete Zero-Truncation PDF Printing:\n"
            "• History & Exports -> 'Print Report to PDF' exports summary KPIs, all confirmed batches, Batch Diff, charts, all 4 operational pivots, and every row across every column.\n"
            "• Each batch row's 'Print PDF' button and Workspace 'Export PDF' export all columns (in 8-column bands) and all rows with repeating headers.",
            [
                {"label": "Print History PDF", "type": "print_history_pdf"},
                {"label": "Open History & Exports", "type": "navigate", "href": "/"},
            ],
        ),
        "batch_diff_guide": (
            "Batch-to-Batch Diff Comparison:\n"
            "1. Open History & Exports and select Baseline vs Target batches under Batch-to-Batch Diff.\n"
            "2. Inspect added, removed, newly closed, and newly overdue notification counts plus Work Center deltas.\n"
            "3. Click 'Print Diff PDF' to download the comparison report.",
            [{"label": "Open History & Diff", "type": "navigate", "href": "/"}],
        ),
        "upload_guide": (
            "Upload & Confirmation Workflow:\n"
            "1. Go to Workspace & Pivots and upload an .xlsx or .csv workbook (handles 13k–126k+ rows).\n"
            "2. Review the grid, filters, and pivots while the Conversion Review Lock protects History.\n"
            "3. Click 'Confirm & Save to History' to commit the batch permanently.",
            [{"label": "Open Workspace", "type": "navigate", "href": "/reports"}],
        ),
        "pivots_guide": (
            "5 Reconciled Operational Pivot Tables:\n"
            "• Main WorkCtr × SLA Status\n• Priority × SLA Status\n• Priority × Ageing\n• Planner Group × Coding\n• Custom Pivot (any row/col/metric)\n"
            "Every Row Total, Column Total, and Grand Total reconciles 100% with the active filter scope.",
            [{"label": "Open Workspace", "type": "navigate", "href": "/reports"}],
        ),
    }
    if pid in guide_map:
        text, actions = guide_map[pid]
        return {
            "reply": text,
            "actionsExecuted": [f"Executed prompt handler: {pid}"],
            "graphConfig": current_cfg,
            "suggestedActions": actions,
            "source": "event_handler",
        }
    return None


def _local_ai_helper_fallback(message: str, ctx: str, current_cfg: dict) -> dict:
    low = message.lower()
    actions = []
    updated_cfg = current_cfg

    color_matches = re.findall(
        r"([A-Za-z0-9 &_-]{2,30})\s+(?:is|=|:)\s+(#[0-9a-fA-F]{6}|red|crimson|blue|sky|green|emerald|amber|orange|yellow|purple|violet|indigo|pink|rose|teal|black|slate)",
        message,
        re.IGNORECASE,
    )
    if color_matches:
        icon_match = re.search(r"\b(settings|gear|building|factory|wrench|shield|star|zap|truck|layers)\b", low)
        chosen_icon = "settings" if icon_match and icon_match.group(1) == "gear" else (icon_match.group(1) if icon_match else "building")
        rules = []
        for comp, raw_col in color_matches:
            col_key = raw_col.lower()
            hex_col = raw_col if raw_col.startswith("#") else _NAMED_COLORS_MAP.get(col_key, "#0284c7")
            rules.append({"company": comp.strip(), "color": hex_col, "icon": chosen_icon, "note": "Saved via AI Helper"})
        updated_cfg = upsert_company_color_rules(rules)
        actions.append(f"Saved {len(rules)} company brand color rule(s).")
        summary = ", ".join(f"{r['company']} ({r['color']}, {r['icon']})" for r in rules)
        return {
            "reply": f"Saved company brand rule(s): {summary}. Workspace and Custom Charts will apply them automatically.",
            "actionsExecuted": actions,
            "graphConfig": updated_cfg,
            "suggestedActions": [{"label": "Open Custom Charts", "type": "navigate", "href": "/custom-charts"}],
            "source": "system_guide",
        }

    style_patch = {}
    for fam in ("Roboto", "DM Sans", "Plus Jakarta Sans", "JetBrains Mono"):
        if fam.lower() in low:
            style_patch["fontFamily"] = fam
    if "show data label" in low or "enable data label" in low:
        style_patch["showDataLabels"] = True
    elif "hide data label" in low:
        style_patch["showDataLabels"] = False
    if style_patch:
        updated_cfg = persist_graph_config(style_patch)
        actions.append("Updated workspace graph style.")
        return {
            "reply": f"Updated graph style preferences ({', '.join(f'{k}={v}' for k, v in style_patch.items())}).",
            "actionsExecuted": actions,
            "graphConfig": updated_cfg,
            "source": "system_guide",
        }

    for kw, ans in _BUILTIN_GUIDE_KNOWLEDGE:
        if kw in low:
            extra = f" Active context: {ctx}." if ctx else ""
            return {"reply": f"{ans}{extra}", "actionsExecuted": actions, "graphConfig": updated_cfg, "source": "system_guide"}

    init_db()
    with get_db() as conn:
        batch_cnt = conn.execute("SELECT COUNT(*) AS cnt FROM report_batches WHERE is_confirmed = 1").fetchone()["cnt"]
        latest = conn.execute("SELECT file_name, row_count, sheet_name FROM report_batches ORDER BY id DESC LIMIT 1").fetchone()
    latest_info = f"Latest workbook: {latest['file_name']} ({latest['row_count']:,} rows on sheet '{latest['sheet_name']}')." if latest else "No workbook uploaded yet — upload an .xlsx/.csv file in Workspace to start."
    return {
        "reply": f"LedgerGrid Ops Assistant ({batch_cnt} saved workbook(s)). {latest_info} Click any Ready Prompt above or type a brand rule like 'Company ABC is red'.",
        "actionsExecuted": actions,
        "graphConfig": updated_cfg,
        "source": "system_guide",
    }


@app.route("/api/ai-helper", methods=["POST"])
def api_ai_helper():
    data = request.get_json(silent=True) or {}
    message = str(data.get("message") or "").strip()
    prompt_id = str(data.get("promptId") or "").strip()
    ctx = str(data.get("appContext") or "").strip()
    history = data.get("history") if isinstance(data.get("history"), list) else []
    if not message:
        return jsonify({"error": "Please type a message or click a ready prompt."}), 400

    current_cfg = load_graph_config()
    if prompt_id:
        event_res = _dispatch_ai_ready_event(prompt_id, message, ctx, current_cfg)
        if event_res is not None:
            return jsonify(event_res)

    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key or api_key == "MY_GEMINI_API_KEY":
        return jsonify(_local_ai_helper_fallback(message, ctx, current_cfg))

    sys_prompt = (
        "You are LedgerGrid AI, a helpful conversational AI assistant inside LedgerGrid Operations. "
        "Chat naturally about analytics, executive report summaries, or system usage. "
        "Whenever the user asks to remember company brand colors (e.g. 'ABC is red, XYZ is black') or customize graph fonts/colors, "
        "call rememberCompanyColors or updateGraphStyle with exact hex codes.\n"
        f"Workspace context: {ctx}\n"
        f"Remembered company colors: {json.dumps(current_cfg.get('companyColors', []))}\n"
        f"Graph font: {current_cfg.get('fontFamily')} ({current_cfg.get('fontSize')}px)"
    )

    tools = [{
        "functionDeclarations": [
            {
                "name": "rememberCompanyColors",
                "description": "Save persistent brand hex colors for companies, clients, or work centers.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "rules": {
                            "type": "ARRAY",
                            "items": {
                                "type": "OBJECT",
                                "properties": {
                                    "company": {"type": "STRING"},
                                    "color": {"type": "STRING"},
                                    "note": {"type": "STRING"},
                                },
                                "required": ["company", "color"],
                            },
                        }
                    },
                    "required": ["rules"],
                },
            },
            {
                "name": "updateGraphStyle",
                "description": "Update graph font family, size, data labels, or series colors.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "fontFamily": {"type": "STRING"},
                        "fontSize": {"type": "NUMBER"},
                        "showDataLabels": {"type": "BOOLEAN"},
                        "intakeColor": {"type": "STRING"},
                        "closedColor": {"type": "STRING"},
                        "onTimeColor": {"type": "STRING"},
                        "overdueColor": {"type": "STRING"},
                    },
                },
            },
        ]
    }]

    contents = []
    for turn in history[-12:]:
        if isinstance(turn, dict) and turn.get("role") in ("user", "model") and turn.get("text"):
            contents.append({"role": turn["role"], "parts": [{"text": str(turn["text"])}]})
    contents.append({"role": "user", "parts": [{"text": message}]})

    def call_gemini(req_contents, model_name="gemini-4-hydrogen"):
        payload = json.dumps({
            "system_instruction": {"parts": [{"text": sys_prompt}]},
            "contents": req_contents,
            "tools": tools,
        }).encode("utf-8")
        safe_gemini_url = assert_safe_outbound_url(
            f"https://generativelanguage.googleapis.com/v1beta/models/{model_name}:generateContent?key={api_key}",
            {"generativelanguage.googleapis.com"},
        )
        req = urllib.request.Request(
            safe_gemini_url,
            data=payload,
            headers={"Content-Type": "application/json", "User-Agent": "aistudio-build"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=25) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def call_with_model_fallback(req_contents):
        try:
            return call_gemini(req_contents, "gemini-4-hydrogen"), "gemini-4-hydrogen"
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                return call_gemini(req_contents, "gemini-2.5-flash"), "gemini-2.5-flash"
            raise

    try:
        res1, active_model = call_with_model_fallback(contents)
        cand = (res1.get("candidates") or [{}])[0]
        parts = (cand.get("content") or {}).get("parts") or []
        fn_calls = [p["functionCall"] for p in parts if isinstance(p, dict) and "functionCall" in p]
        actions_executed = []
        updated_cfg = current_cfg

        if fn_calls:
            fn_resp_parts = []
            for fc in fn_calls:
                fname = fc.get("name")
                args = fc.get("args") or {}
                if fname == "rememberCompanyColors":
                    rules = args.get("rules") or []
                    updated_cfg = upsert_company_color_rules(rules)
                    actions_executed.append(f"Saved {len(rules)} company color rule(s).")
                    fn_resp_parts.append({"functionResponse": {"name": fname, "response": {"saved": rules}}})
                elif fname == "updateGraphStyle":
                    patch = {}
                    if "fontFamily" in args:
                        patch["fontFamily"] = args["fontFamily"]
                    if "fontSize" in args:
                        patch["fontSize"] = args["fontSize"]
                    if "showDataLabels" in args:
                        patch["showDataLabels"] = args["showDataLabels"]
                    colors_patch = {}
                    for k, target in (("intakeColor", "intake"), ("closedColor", "closed"), ("onTimeColor", "onTime"), ("overdueColor", "overdue")):
                        if k in args:
                            colors_patch[target] = args[k]
                    if colors_patch:
                        patch["chartColors"] = colors_patch
                    updated_cfg = persist_graph_config(patch)
                    actions_executed.append("Updated graph typography & colors.")
                    fn_resp_parts.append({"functionResponse": {"name": fname, "response": {"updated": True}}})

            res2 = call_gemini([*contents, cand["content"], {"role": "user", "parts": fn_resp_parts}], active_model)
            parts2 = ((res2.get("candidates") or [{}])[0].get("content") or {}).get("parts") or []
            reply_text = "".join(p.get("text", "") for p in parts2 if isinstance(p, dict))
            return jsonify({"reply": reply_text or "Updated!", "actionsExecuted": actions_executed, "graphConfig": updated_cfg})

        reply_text = "".join(p.get("text", "") for p in parts if isinstance(p, dict))
        return jsonify({"reply": reply_text or "How can I assist you?", "actionsExecuted": actions_executed, "graphConfig": updated_cfg})
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="ignore")
        return jsonify({"error": f"Gemini API error ({exc.code}): {err_body[:300]}"}), 502
    except Exception:
        return jsonify(_local_ai_helper_fallback(message, ctx, current_cfg))


@app.route("/api/dashboard", methods=["GET"])
def api_dashboard():
    init_db()
    with get_db() as conn:
        records = conn.execute("SELECT * FROM report_batches WHERE is_confirmed = 1 ORDER BY id DESC").fetchall()

    seen_sigs = set()
    unique_records = []
    for r in records:
        sig = (r["file_name"].strip().lower(), r["sheet_name"].strip().lower(), r["row_count"])
        if sig in seen_sigs:
            continue
        seen_sigs.add(sig)
        unique_records.append(r)

    now = datetime.now(timezone.utc).date()
    today_str = now.isoformat()
    week_dates = {(now - timedelta(days=i)).isoformat() for i in range(7)}
    month_dates = {(now - timedelta(days=i)).isoformat() for i in range(30)}

    today_batches = [r for r in unique_records if r["uploaded_at"][:10] == today_str]
    week_batches = [r for r in unique_records if r["uploaded_at"][:10] in week_dates]
    month_batches = [r for r in unique_records if r["uploaded_at"][:10] in month_dates]

    batch_comparisons = []
    all_totals = {"total": 0, "closed": 0, "open": 0, "onTime": 0, "overdue": 0}
    for idx, r in enumerate(unique_records):
        cols = json.loads(r["columns_json"])
        keys = resolve_keys(cols)
        rows = deserialize_rows(r)
        ov_cnt = 0
        on_cnt = 0
        cl_cnt = 0
        for row_item in rows:
            is_c, is_ov, is_on = classify_outcome(row_item["cells"], keys)
            if is_c:
                cl_cnt += 1
            if is_ov:
                ov_cnt += 1
            elif is_on:
                on_cnt += 1
        op_cnt = max(0, r["row_count"] - cl_cnt)
        all_totals["total"] += r["row_count"]
        all_totals["closed"] += cl_cnt
        all_totals["open"] += op_cnt
        all_totals["onTime"] += on_cnt
        all_totals["overdue"] += ov_cnt
        if idx < 10:
            batch_comparisons.append(
                {
                    "id": r["id"],
                    "name": os.path.splitext(r["file_name"])[0],
                    "total": r["row_count"],
                    "closed": cl_cnt,
                    "open": op_cnt,
                    "onTime": on_cnt,
                    "overdue": ov_cnt,
                }
            )

    return jsonify(
        {
            "todayCount": len(today_batches),
            "todayRows": sum(r["row_count"] for r in today_batches),
            "weekCount": len(week_batches),
            "weekRows": sum(r["row_count"] for r in week_batches),
            "monthCount": len(month_batches),
            "monthRows": sum(r["row_count"] for r in month_batches),
            "allSummary": all_totals,
            "batchComparisons": batch_comparisons,
            "recentBatches": [
                {
                    "id": r["id"],
                    "fileName": r["file_name"],
                    "sheetName": r["sheet_name"],
                    "uploadedAt": r["uploaded_at"],
                    "rowCount": r["row_count"],
                    "columnCount": r["column_count"],
                }
                for r in unique_records[:50]
            ],
        }
    )


@app.route("/api/batches/diff", methods=["GET"])
def api_batches_diff():
    init_db()
    base_id = request.args.get("base", type=int)
    target_id = request.args.get("target", type=int)
    if not base_id or not target_id:
        return jsonify({"error": "Both base and target batch IDs are required."}), 400

    with get_db() as conn:
        base_rec = conn.execute("SELECT * FROM report_batches WHERE id = ?", (base_id,)).fetchone()
        targ_rec = conn.execute("SELECT * FROM report_batches WHERE id = ?", (target_id,)).fetchone()
    if not base_rec or not targ_rec:
        return jsonify({"error": "Selected batch not found."}), 404

    base_cols = json.loads(base_rec["columns_json"])
    targ_cols = json.loads(targ_rec["columns_json"])
    base_rows = deserialize_rows(base_rec)
    targ_rows = deserialize_rows(targ_rec)

    base_an = compute_analytics_from_data(base_cols, base_rows, "ALL")
    targ_an = compute_analytics_from_data(targ_cols, targ_rows, "ALL")

    base_keys = resolve_keys(base_cols)
    targ_keys = resolve_keys(targ_cols)

    has_notif = bool(base_keys["notification"] and targ_keys["notification"])
    added = removed = newly_closed = newly_overdue = unchanged = 0
    if has_notif:
        base_map = {}
        for r in base_rows:
            nid = str(r["cells"].get(base_keys["notification"]) or "").strip()
            if not nid:
                continue
            is_c, is_ov, _ = classify_outcome(r["cells"], base_keys)
            base_map[nid] = (is_c, is_ov)
        seen = set()
        for r in targ_rows:
            nid = str(r["cells"].get(targ_keys["notification"]) or "").strip()
            if not nid:
                continue
            seen.add(nid)
            is_c, is_ov, _ = classify_outcome(r["cells"], targ_keys)
            prev = base_map.get(nid)
            if prev is None:
                added += 1
            else:
                if not prev[0] and is_c:
                    newly_closed += 1
                if not prev[1] and is_ov:
                    newly_overdue += 1
                if prev[0] == is_c and prev[1] == is_ov:
                    unchanged += 1
        removed = sum(1 for nid in base_map if nid not in seen)

    base_wc = {w["name"]: w for w in base_an["workCenterBars"]}
    targ_wc = {w["name"]: w for w in targ_an["workCenterBars"]}
    wc_names = sorted(set(base_wc.keys()) | set(targ_wc.keys()), key=lambda n: max((targ_wc.get(n) or {}).get("total", 0), (base_wc.get(n) or {}).get("total", 0)), reverse=True)[:12]

    wc_diffs = []
    for name in wc_names:
        b = base_wc.get(name, {})
        t = targ_wc.get(name, {})
        bt, tt = b.get("total", 0), t.get("total", 0)
        bo, to = b.get("overdue", 0), t.get("overdue", 0)
        bc, tc = b.get("compliancePct", 0.0), t.get("compliancePct", 0.0)
        wc_diffs.append({
            "name": name,
            "baselineTotal": bt,
            "targetTotal": tt,
            "deltaTotal": tt - bt,
            "baselineOverdue": bo,
            "targetOverdue": to,
            "deltaOverdue": to - bo,
            "baselineCompliancePct": bc,
            "targetCompliancePct": tc,
            "deltaCompliancePct": round(tc - bc, 1),
        })

    return jsonify({
        "baselineFileName": base_rec["file_name"],
        "targetFileName": targ_rec["file_name"],
        "baselineTotal": base_an["totalRows"],
        "targetTotal": targ_an["totalRows"],
        "deltaTotal": targ_an["totalRows"] - base_an["totalRows"],
        "baselineClosed": base_an["closedCount"],
        "targetClosed": targ_an["closedCount"],
        "deltaClosed": targ_an["closedCount"] - base_an["closedCount"],
        "baselineOpen": base_an["openCount"],
        "targetOpen": targ_an["openCount"],
        "deltaOpen": targ_an["openCount"] - base_an["openCount"],
        "baselineOverdue": base_an["overdueCount"],
        "targetOverdue": targ_an["overdueCount"],
        "deltaOverdue": targ_an["overdueCount"] - base_an["overdueCount"],
        "baselineCompliancePct": base_an["slaCompliancePct"],
        "targetCompliancePct": targ_an["slaCompliancePct"],
        "deltaCompliancePct": round(targ_an["slaCompliancePct"] - base_an["slaCompliancePct"], 1),
        "hasNotificationIds": has_notif,
        "addedNotifications": added,
        "removedNotifications": removed,
        "newlyClosedCount": newly_closed,
        "newlyOverdueCount": newly_overdue,
        "unchangedCount": unchanged,
        "workCenterDiffs": wc_diffs,
    })


@app.route("/api/batches", methods=["GET"])
def api_batches():
    init_db()
    include_pending_id = request.args.get("include_id", type=int)
    with get_db() as conn:
        if include_pending_id:
            records = conn.execute(
                "SELECT id, file_name, sheet_name, uploaded_at, row_count, column_count, columns_json, is_confirmed FROM report_batches WHERE is_confirmed = 1 OR id = ? ORDER BY id DESC",
                (include_pending_id,),
            ).fetchall()
        else:
            records = conn.execute(
                "SELECT id, file_name, sheet_name, uploaded_at, row_count, column_count, columns_json, is_confirmed FROM report_batches WHERE is_confirmed = 1 ORDER BY id DESC"
            ).fetchall()

    seen_sigs = set()
    out = []
    for r in records:
        sig = (r["file_name"].strip().lower(), r["sheet_name"].strip().lower(), r["row_count"], r["is_confirmed"])
        if sig in seen_sigs:
            continue
        seen_sigs.add(sig)
        out.append(
            {
                "id": r["id"],
                "fileName": r["file_name"],
                "sheetName": r["sheet_name"],
                "uploadedAt": r["uploaded_at"],
                "rowCount": r["row_count"],
                "columnCount": r["column_count"],
                "isConfirmed": bool(r["is_confirmed"]),
                "columns": json.loads(r["columns_json"]),
            }
        )
    return jsonify(out)


@app.route("/api/batches/<int:batch_id>/confirm", methods=["POST"])
def api_confirm_batch(batch_id: int):
    init_db()
    with get_db() as conn:
        rec = conn.execute("SELECT file_name, sheet_name, row_count FROM report_batches WHERE id = ?", (batch_id,)).fetchone()
        if not rec:
            return jsonify({"error": "Batch not found"}), 404
        conn.execute(
            """
            DELETE FROM report_batches
            WHERE id != ?
              AND is_confirmed = 1
              AND LOWER(TRIM(file_name)) = LOWER(TRIM(?))
              AND LOWER(TRIM(sheet_name)) = LOWER(TRIM(?))
              AND row_count = ?
            """,
            (batch_id, rec["file_name"], rec["sheet_name"], rec["row_count"]),
        )
        conn.execute("UPDATE report_batches SET is_confirmed = 1 WHERE id = ?", (batch_id,))
    return jsonify({"id": batch_id, "isConfirmed": True})


@app.route("/api/batches/<int:batch_id>", methods=["DELETE"])
def api_delete_batch(batch_id: int):
    init_db()
    with get_db() as conn:
        conn.execute("DELETE FROM report_batches WHERE id = ?", (batch_id,))
        conn.execute("DELETE FROM batch_filter_states WHERE batch_id = ?", (batch_id,))
    return jsonify({"deleted": batch_id})


@app.route("/api/batches/<int:batch_id>/rows", methods=["GET"])
def api_batch_rows(batch_id: int):
    init_db()
    with get_db() as conn:
        rec = conn.execute("SELECT * FROM report_batches WHERE id = ?", (batch_id,)).fetchone()
    if not rec:
        return jsonify({"error": "Batch not found"}), 404

    all_rows = deserialize_rows(rec)
    columns = json.loads(rec["columns_json"])

    category = (request.args.get("category") or "all").strip().lower()
    page = max(1, int(request.args.get("page") or 1))
    page_size = min(2000, max(50, int(request.args.get("page_size") or 500)))

    filtered, filter_summary = apply_filters_and_sort(columns, all_rows, request.args)
    filter_options = extract_filter_options(columns, all_rows)

    total_filtered = len(filtered)
    start = (page - 1) * page_size
    end = start + page_size
    page_rows = filtered[start:end]

    visible_cols = columns if category == "all" else [c for c in columns if c["category"] == category]

    return jsonify(
        {
            "batchId": batch_id,
            "totalRows": len(all_rows),
            "filteredRows": total_filtered,
            "filterSummary": filter_summary,
            "filterOptions": filter_options,
            "page": page,
            "pageSize": page_size,
            "totalPages": max(1, (total_filtered + page_size - 1) // page_size),
            "columns": visible_cols,
            "allColumns": columns,
            "rows": page_rows,
        }
    )


@app.route("/api/batches/<int:batch_id>/category-values", methods=["GET"])
def api_category_values(batch_id: int):
    """Distinct values + counts for ONE column, honouring every other active filter
    (like an Excel slicer / filter dropdown)."""
    init_db()
    with get_db() as conn:
        rec = conn.execute("SELECT * FROM report_batches WHERE id = ?", (batch_id,)).fetchone()
    if not rec:
        return jsonify({"error": "Batch not found"}), 404
    columns = json.loads(rec["columns_json"])
    key = (request.args.get("key") or "").strip()
    if key not in {c["key"] for c in columns}:
        return jsonify({"error": "Unknown column"}), 400

    args = request.args.to_dict()
    other = parse_col_filters(args.get("filters"), columns)
    other.pop(key, None)
    args["filters"] = json.dumps({k: sorted(v) for k, v in other.items()}) if other else ""
    args.update({"sort1": "ROW_INDEX", "dir1": "asc", "sort2": "NONE"})
    rows, _ = apply_filters_and_sort(columns, deserialize_rows(rec), args)

    counts: dict = defaultdict(int)
    for r in rows:
        txt = cell_text(r["cells"].get(key))
        counts[BLANK_TOKEN if txt == "" else txt] += 1
    ordered = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0].lower()))[:300]
    return jsonify(
        {
            "key": key,
            "label": next(c["label"] for c in columns if c["key"] == key),
            "totalRowsInScope": len(rows),
            "distinct": len(counts),
            "truncated": len(counts) > 300,
            "values": [{"value": v, "label": "(Blanks)" if v == BLANK_TOKEN else v, "count": c} for v, c in ordered],
        }
    )


@app.route("/api/batches/<int:batch_id>/analytics", methods=["GET"])
def api_batch_analytics(batch_id: int):
    init_db()
    with get_db() as conn:
        rec = conn.execute("SELECT * FROM report_batches WHERE id = ?", (batch_id,)).fetchone()
    if not rec:
        return jsonify({"error": "Batch not found"}), 404

    year_filter = (request.args.get("year") or "ALL").strip() or "ALL"
    columns = json.loads(rec["columns_json"])
    all_rows = deserialize_rows(rec)
    non_year_args = request.args.to_dict()
    non_year_args["year"] = "ALL"
    filtered_rows, _ = apply_filters_and_sort(columns, all_rows, non_year_args)
    return jsonify(
        compute_analytics_from_data(
            columns,
            filtered_rows,
            year_filter=year_filter,
            total_workbook_rows=len(all_rows),
            all_rows_for_years=all_rows,
        )
    )


@app.route("/api/batches/<int:batch_id>/custom-chart", methods=["GET"])
def api_custom_chart(batch_id: int):
    init_db()
    with get_db() as conn:
        rec = conn.execute("SELECT * FROM report_batches WHERE id = ?", (batch_id,)).fetchone()
    if not rec:
        return jsonify({"error": "Batch not found"}), 404

    columns = json.loads(rec["columns_json"])
    all_rows = deserialize_rows(rec)
    filtered_rows, _ = apply_filters_and_sort(columns, all_rows, request.args)
    keys = resolve_keys(columns)

    year_filter = (request.args.get("year") or "ALL").strip()
    month_filter = (request.args.get("monthFilter") or "ALL").strip()
    sla_filter = (request.args.get("slaFilter") or "all").strip()
    group_mode = (request.args.get("groupMode") or "category").strip()
    date_col_key = request.args.get("dateColumnKey") or ""
    chosen_date_key = date_col_key if any(c["key"] == date_col_key for c in columns) else (keys["notif_date"] or keys["completn_date"] or "")
    date_from_str = (request.args.get("dateFrom") or "").strip()
    date_to_str = (request.args.get("dateTo") or "").strip()
    date_from = datetime.strptime(date_from_str[:10], "%Y-%m-%d").date() if date_from_str else None
    date_to = datetime.strptime(date_to_str[:10], "%Y-%m-%d").date() if date_to_str else None

    def resolve_row_date(r):
        cells = r["cells"]
        dt = parse_flexible_date(cells.get(chosen_date_key)) if chosen_date_key else None
        if not dt and keys["notif_date"] and chosen_date_key != keys["notif_date"]:
            dt = parse_flexible_date(cells.get(keys["notif_date"]))
        if not dt and keys["completn_date"] and chosen_date_key != keys["completn_date"]:
            dt = parse_flexible_date(cells.get(keys["completn_date"]))
        if not dt and keys["year"] and keys["month"]:
            yv = to_num(cells.get(keys["year"]))
            mv = to_num(cells.get(keys["month"]))
            if yv and mv and 1900 <= yv <= 2100 and 1 <= mv <= 12:
                dt = datetime(int(yv), int(mv), 1).date()
        return dt

    scoped_rows = []
    for r in filtered_rows:
        dt = resolve_row_date(r)
        if year_filter != "ALL":
            matched_yr = str(dt.year) if dt else (str(r["cells"][keys["year"]]).strip() if keys["year"] and r["cells"].get(keys["year"]) else None)
            if matched_yr != year_filter:
                continue
        if month_filter != "ALL":
            matched_mo = f"{dt.month:02d}" if dt else None
            if not matched_mo and keys["month"] and r["cells"].get(keys["month"]):
                mn = to_num(r["cells"][keys["month"]])
                if mn and 1 <= mn <= 12:
                    matched_mo = f"{int(mn):02d}"
            if matched_mo != month_filter:
                continue
        if date_from and (not dt or dt < date_from):
            continue
        if date_to and (not dt or dt > date_to):
            continue
        if sla_filter != "all":
            is_c, is_ov, is_on = classify_outcome(r["cells"], keys)
            if sla_filter == "overdue" and not is_ov:
                continue
            if sla_filter == "onTime" and not is_on:
                continue
            if sla_filter == "closed" and not is_c:
                continue
            if sla_filter == "open" and is_c:
                continue
        scoped_rows.append(r)

    group_by = request.args.get("groupByKey") or request.args.get("groupBy") or (columns[0]["key"] if columns else "")
    metric = request.args.get("metric") or "count"
    value_col = request.args.get("metricColumnKey") or request.args.get("valueColumn") or ""
    limit = min(40, max(3, int(request.args.get("limit") or 12)))

    buckets = {}
    for r in scoped_rows:
        cells = r["cells"]
        if group_mode != "category":
            dt = resolve_row_date(r)
            if not dt:
                continue
            if group_mode == "yearly":
                b_key = str(dt.year)
                grp_label = str(dt.year)
            elif group_mode == "monthly":
                b_key = f"{dt.year}-{dt.month:02d}"
                grp_label = dt.strftime("%b %Y")
            elif group_mode == "weekly":
                iso = dt.isocalendar()
                b_key = f"{iso.year}-W{iso.week:02d}"
                grp_label = f"W{iso.week:02d} ({dt.strftime('%b %d')})"
            else:
                b_key = dt.strftime("%Y-%m-%d")
                grp_label = dt.strftime("%b %d, %Y")
        else:
            grp_label = str(cells.get(group_by) or "(Blank)").strip() or "(Blank)"
            b_key = grp_label

        if b_key not in buckets:
            buckets[b_key] = {"sortKey": b_key, "label": grp_label, "count": 0, "closed": 0, "open": 0, "overdue": 0, "onTime": 0, "el_sum": 0.0, "el_cnt": 0, "val_sum": 0.0, "val_cnt": 0}
        b = buckets[b_key]
        b["count"] += 1
        is_c, is_ov, is_on = classify_outcome(cells, keys)
        if is_c:
            b["closed"] += 1
        else:
            b["open"] += 1
        if is_ov:
            b["overdue"] += 1
        elif is_on:
            b["onTime"] += 1
        el = to_num(cells.get(keys["elapsed"])) if keys["elapsed"] else None
        if el is not None:
            b["el_sum"] += el
            b["el_cnt"] += 1
        if value_col:
            vc = to_num(cells.get(value_col))
            if vc is not None:
                b["val_sum"] += vc
                b["val_cnt"] += 1

    entries = []
    for b in buckets.values():
        denom = b["onTime"] + b["overdue"]
        if metric == "closed":
            val = b["closed"]
        elif metric == "open":
            val = b["open"]
        elif metric == "overdue":
            val = b["overdue"]
        elif metric == "onTime":
            val = b["onTime"]
        elif metric == "slaPct":
            val = round((b["onTime"] / denom) * 100, 1) if denom else 0.0
        elif metric == "overduePct":
            val = round((b["overdue"] / denom) * 100, 1) if denom else 0.0
        elif metric == "avgElapsed":
            val = round(b["el_sum"] / b["el_cnt"], 1) if b["el_cnt"] else 0.0
        elif metric == "sumColumn":
            val = round(b["val_sum"], 2)
        elif metric == "avgColumn":
            val = round(b["val_sum"] / b["val_cnt"], 2) if b["val_cnt"] else 0.0
        else:
            val = b["count"]
        entries.append({"sortKey": b["sortKey"], "label": b["label"], "value": val, "count": b["count"], "onTime": b["onTime"], "overdue": b["overdue"]})

    if group_mode != "category":
        entries.sort(key=lambda e: e["sortKey"])
        top = entries[-limit:]
    else:
        entries.sort(key=lambda e: (-e["value"], e["label"]))
        top = entries[:limit]

    col_labels = {c["key"]: c["label"] for c in columns}
    metric_labels = {
        "count": "Record Count",
        "closed": "Closed Items",
        "open": "Open Backlog",
        "onTime": "On Time SLA Items",
        "overdue": "Overdue SLA Items",
        "slaPct": "SLA Compliance %",
        "overduePct": "Overdue Rate %",
        "avgElapsed": "Avg Elapsed Days",
        "sumColumn": f"Sum of {col_labels.get(value_col, value_col or 'Value')}",
        "avgColumn": f"Average {col_labels.get(value_col, value_col or 'Value')}",
    }
    return jsonify({
        "groupLabel": col_labels.get(group_by, group_by) if group_mode == "category" else group_mode.title(),
        "metricLabel": metric_labels.get(metric, "Record Count"),
        "totalMatchedRows": len(scoped_rows),
        "labels": [e["label"] for e in top],
        "values": [e["value"] for e in top],
        "counts": [e["count"] for e in top],
        "onTimeCounts": [e["onTime"] for e in top],
        "overdueCounts": [e["overdue"] for e in top],
    })


@app.route("/api/batches/<int:batch_id>/custom-pivot", methods=["GET"])
def api_custom_pivot(batch_id: int):
    init_db()
    with get_db() as conn:
        rec = conn.execute("SELECT * FROM report_batches WHERE id = ?", (batch_id,)).fetchone()
    if not rec:
        return jsonify({"error": "Batch not found"}), 404

    columns = json.loads(rec["columns_json"])
    all_rows = deserialize_rows(rec)
    rows, _ = apply_filters_and_sort(columns, all_rows, request.args)
    keys = resolve_keys(columns)
    row_key = request.args.get("rowKey") or (columns[0]["key"] if columns else "")
    col_key = request.args.get("colKey") or (columns[1]["key"] if len(columns) > 1 else "")
    metric = request.args.get("metric") or "count"
    col_labels = {c["key"]: c["label"] for c in columns}
    return jsonify(
        build_pivot(
            rows,
            row_key,
            col_key,
            keys,
            col_labels.get(row_key, row_key),
            col_labels.get(col_key, col_key),
            metric_mode=metric,
        )
    )


def _sanitize_filter_state_payload(raw_state) -> dict:
    if not isinstance(raw_state, dict):
        raw_state = {}
    clean_filters = {}
    raw_filters = raw_state.get("filters")
    if isinstance(raw_filters, dict):
        for k, vals in list(raw_filters.items())[:MAX_FILTER_COLS]:
            if isinstance(k, str) and isinstance(vals, list) and vals:
                clean_filters[k[:120]] = [str(v)[:500] for v in vals[:MAX_FILTER_VALUES]]
    clean_sort = []
    raw_sort = raw_state.get("sort")
    if isinstance(raw_sort, list):
        for s in raw_sort[:2]:
            if isinstance(s, dict) and s.get("key"):
                d = "desc" if str(s.get("dir", "asc")).lower() == "desc" else "asc"
                clean_sort.append({"key": str(s["key"])[:120], "dir": d})
    clean_visible_cols = None
    raw_vis = raw_state.get("visibleCols")
    if isinstance(raw_vis, list):
        seen_vis = set()
        clean_visible_cols = []
        for c in raw_vis[:200]:
            k = str(c or "").strip()[:120]
            if k and k not in seen_vis:
                seen_vis.add(k)
                clean_visible_cols.append(k)
    return {
        "filters": clean_filters,
        "sort": clean_sort,
        "group": "all",
        "scope": str(raw_state.get("scope") or "ALL")[:120],
        "exact": bool(raw_state.get("exact", False)),
        "q": str(raw_state.get("q") or "")[:200],
        "year": str(raw_state.get("year") or "ALL")[:16],
        "chartPreset": str(raw_state.get("chartPreset") or "all")[:20],
        "dateFrom": str(raw_state.get("dateFrom") or "")[:16],
        "dateTo": str(raw_state.get("dateTo") or "")[:16],
        "customDate": str(raw_state.get("customDate") or "")[:16],
        "customMonth": str(raw_state.get("customMonth") or "")[:16],
        "customYear": str(raw_state.get("customYear") or "")[:16],
        "visibleCols": clean_visible_cols,
    }


@app.route("/api/batches/<int:batch_id>/filter-state", methods=["GET", "POST", "DELETE"])
def api_batch_filter_state(batch_id: int):
    init_db()
    with get_db() as conn:
        rec = conn.execute("SELECT id FROM report_batches WHERE id = ?", (batch_id,)).fetchone()
        if not rec:
            return jsonify({"error": "Batch not found"}), 404
        if request.method == "GET":
            row = conn.execute("SELECT state_json, updated_at FROM batch_filter_states WHERE batch_id = ?", (batch_id,)).fetchone()
            if not row:
                return jsonify({"batchId": batch_id, "state": None})
            try:
                parsed = json.loads(row["state_json"])
            except Exception:
                parsed = None
            return jsonify({"batchId": batch_id, "state": parsed, "updatedAt": row["updated_at"]})
        if request.method == "DELETE":
            conn.execute("DELETE FROM batch_filter_states WHERE batch_id = ?", (batch_id,))
            return jsonify({"batchId": batch_id, "cleared": True})

        body = request.get_json(silent=True) or {}
        state_obj = _sanitize_filter_state_payload(body.get("state", body))
        now = datetime.now(timezone.utc).isoformat()
        conn.execute(
            """
            INSERT INTO batch_filter_states (batch_id, state_json, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(batch_id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at
            """,
            (batch_id, json.dumps(state_obj), now),
        )
        return jsonify({"batchId": batch_id, "state": state_obj, "updatedAt": now})


@app.route("/api/filter-presets", methods=["GET", "POST"])
def api_filter_presets():
    init_db()
    with get_db() as conn:
        if request.method == "GET":
            rows = conn.execute(
                "SELECT id, name, batch_id, state_json, created_at, updated_at FROM saved_filter_presets ORDER BY updated_at DESC"
            ).fetchall()
            out = []
            for r in rows:
                try:
                    st = json.loads(r["state_json"])
                except Exception:
                    st = _sanitize_filter_state_payload({})
                out.append(
                    {
                        "id": r["id"],
                        "name": r["name"],
                        "batchId": r["batch_id"],
                        "state": st,
                        "createdAt": r["created_at"],
                        "updatedAt": r["updated_at"],
                    }
                )
            return jsonify(out)

        body = request.get_json(silent=True) or {}
        name = str(body.get("name") or "").strip()[:100]
        if not name:
            return jsonify({"error": "Please provide a name for this filter preset."}), 400
        preset_id = str(body.get("id") or "").strip() or f"flt_{secrets.token_hex(6)}"
        batch_id = int(body.get("batchId") or 0)
        state_obj = _sanitize_filter_state_payload(body.get("state") or {})
        now = datetime.now(timezone.utc).isoformat()
        existing = conn.execute("SELECT created_at FROM saved_filter_presets WHERE id = ?", (preset_id,)).fetchone()
        created_at = existing["created_at"] if existing else now
        conn.execute(
            """
            INSERT INTO saved_filter_presets (id, name, batch_id, state_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET name = excluded.name, batch_id = excluded.batch_id, state_json = excluded.state_json, updated_at = excluded.updated_at
            """,
            (preset_id, name, batch_id, json.dumps(state_obj), created_at, now),
        )
        return (
            jsonify(
                {
                    "id": preset_id,
                    "name": name,
                    "batchId": batch_id,
                    "state": state_obj,
                    "createdAt": created_at,
                    "updatedAt": now,
                }
            ),
            201,
        )


@app.route("/api/filter-presets/<preset_id>", methods=["DELETE"])
def api_delete_filter_preset(preset_id: str):
    init_db()
    with get_db() as conn:
        conn.execute("DELETE FROM saved_filter_presets WHERE id = ?", (preset_id,))
    return jsonify({"deleted": preset_id})


MAX_EXCEL_CELL_CHARS = 32000


def sanitize_excel_cell(val):
    if val is None or isinstance(val, (int, float, bool)):
        return val
    text = str(val)
    if text.startswith("data:") and len(text) > 200:
        return "[Embedded File/Image Data]"
    if len(text) > MAX_EXCEL_CELL_CHARS:
        return text[: MAX_EXCEL_CELL_CHARS - 20] + "... [truncated]"
    return text


def sanitize_excel_row(row_vals):
    return [sanitize_excel_cell(v) for v in row_vals]


def _resolve_export_columns(columns, args):
    raw_cols = str(args.get("cols") or "").strip()
    if raw_cols:
        wanted = [k.strip() for k in raw_cols.split(",") if k.strip()]
        if wanted:
            wanted_set = set(wanted)
            matched = [c for c in columns if c["key"] in wanted_set]
            if matched:
                return matched
    category = str(args.get("category") or "all").strip()
    if category and category != "all":
        cat_cols = [c for c in columns if c.get("category") == category]
        if cat_cols:
            return cat_cols
    return columns


@app.route("/api/batches/<int:batch_id>/export/excel", methods=["GET"])
def api_export_excel(batch_id: int):
    init_db()
    with get_db() as conn:
        rec = conn.execute("SELECT * FROM report_batches WHERE id = ?", (batch_id,)).fetchone()
    if not rec:
        return jsonify({"error": "Batch not found"}), 404

    try:
        columns = json.loads(rec["columns_json"])
        all_rows = deserialize_rows(rec)
        rows, filter_summary = apply_filters_and_sort(columns, all_rows, request.args)
        export_cols = _resolve_export_columns(columns, request.args)
        analytics = compute_analytics_from_data(columns, rows, year_filter="ALL", total_workbook_rows=len(all_rows), all_rows_for_years=all_rows)
        hs = analytics.get("headerStats") or {}

        wb = Workbook(write_only=True)
        ws_raw = wb.create_sheet("Grid View")
        ws_raw.append(sanitize_excel_row([c["label"] for c in export_cols]))
        col_keys = [c["key"] for c in export_cols]
        for r in rows:
            ws_raw.append(sanitize_excel_row([r["cells"].get(k) for k in col_keys]))

        ws_sum = wb.create_sheet("Cards & Charts Summary")
        ws_sum.append(["LedgerGrid Operations — Filtered Report Summary"])
        ws_sum.append(["Workbook", rec["file_name"], "Sheet", rec["sheet_name"]])
        ws_sum.append(["Filter Scope", filter_summary or "All Records (No Active Filter)", "Matching Rows", len(rows), "Total Workbook Rows", len(all_rows)])
        ws_sum.append([])
        ws_sum.append(["4 HEADER STAT CARDS (FILTERED DATA ONLY)"])
        ws_sum.append(["Card", "Matched Rows", "Populated", "Distinct Values", "Top Breakdown (Filtered Count & Share)"])
        for title, st in (("Location", hs.get("location")), ("Area", hs.get("area")), ("Status", hs.get("status")), ("Main Work Center", hs.get("mainWorkCenter"))):
            if st and st.get("found"):
                b_str = " | ".join(f"{b['name']}: {b['count']} ({b['pct']}%)" for b in st.get("breakdown", [])) or "No populated values"
                ws_sum.append([title, st.get("totalRows", len(rows)), st.get("populatedCount", 0), st.get("distinctCount", 0), b_str])
            else:
                ws_sum.append([title, len(rows), 0, 0, "Column not found in workbook"])
        ws_sum.append([])
        ws_sum.append(["CHART 1 & 4 — PERIOD TREND (MONTHLY / DAILY)"])
        ws_sum.append(["Period", "Intake", "Closed", "On Time", "Overdue", "SLA %"])
        trend = analytics["dailySeries"] if (len(analytics["monthlySeries"]) <= 1 and analytics["dailySeries"]) else analytics["monthlySeries"]
        for s in trend:
            ws_sum.append([s["label"], s["total"], s["closed"], s["onTime"], s["overdue"], f"{s['slaCompliancePct']}%"])
        ws_sum.append([])
        ws_sum.append(["CHART 2 — WORK CENTER SLA SPLIT"])
        ws_sum.append(["Main Work Center", "Total", "On Time", "Overdue", "Open / Other", "SLA %"])
        for w in analytics["workCenterBars"]:
            ws_sum.append([w["name"], w["total"], w["onTime"], w["overdue"], w["other"], f"{w['compliancePct']}%"])
        ws_sum.append([])
        ws_sum.append(["CHART 3 — WEEKLY / DAILY OPERATIONS VOLUME"])
        ws_sum.append(["Period", "Total Intake", "Closed", "Overdue"])
        vol_trend = analytics["dailySeries"] if (len(analytics["monthlySeries"]) <= 1 and analytics["dailySeries"]) else analytics["weeklySeries"]
        for s in vol_trend:
            ws_sum.append([s["label"], s["total"], s["closed"], s["overdue"]])
        ws_sum.append([])
        ws_sum.append(["CHART 5 — COMPANY / BREAKDOWN"])
        ws_sum.append([analytics.get("companyColumnLabel") or "Breakdown", "Total", "On Time", "Overdue", "Open / Other", "SLA %"])
        for c_item in analytics["companyBreakdown"]:
            ws_sum.append([c_item["name"], c_item["total"], c_item["onTime"], c_item["overdue"], c_item["other"], f"{c_item['compliancePct']}%"])

        output = io.BytesIO()
        wb.save(output)
        output.seek(0)
        base_name = os.path.splitext(rec["file_name"])[0]
        is_subset = bool(filter_summary) or len(export_cols) < len(columns)
        suffix = "Filtered_Report" if is_subset else "Full_Report"
        return send_file(
            output,
            as_attachment=True,
            download_name=f"{base_name}_{suffix}.xlsx",
            mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        )
    except Exception as exc:
        return jsonify({"error": f"Failed to export Excel report: {exc}"}), 500


@app.route("/api/batches/<int:batch_id>/export/pdf", methods=["GET", "POST"])
def api_export_pdf(batch_id: int):
    init_db()
    with get_db() as conn:
        rec = conn.execute("SELECT * FROM report_batches WHERE id = ?", (batch_id,)).fetchone()
    if not rec:
        return jsonify({"error": "Batch not found"}), 404

    if not HAS_REPORTLAB:
        return jsonify({"error": "Install reportlab (`pip install reportlab`) for server-side PDF export."}), 500

    columns = json.loads(rec["columns_json"])
    all_rows = deserialize_rows(rec)
    rows, filter_summary = apply_filters_and_sort(columns, all_rows, request.args)
    export_cols = _resolve_export_columns(columns, request.args)
    analytics = compute_analytics_from_data(columns, rows, year_filter="ALL", total_workbook_rows=len(all_rows), all_rows_for_years=all_rows)
    hs = analytics.get("headerStats") or {}

    buffer = io.BytesIO()
    doc = SimpleDocTemplate(buffer, pagesize=landscape(A4), leftMargin=24, rightMargin=24, topMargin=24, bottomMargin=24)
    styles = getSampleStyleSheet()
    scope_line = f"Scope: {filter_summary}" if filter_summary else f"Total Items: {rec['row_count']:,}"
    elements = [
        Paragraph(f"<b>LedgerGrid Operations Report — {html.escape(str(rec['file_name']))}</b>", styles["Title"]),
        Paragraph(
            html.escape(f"Sheet: {rec['sheet_name']} | {scope_line} | Filtered Rows: {len(rows):,} | Visible Columns: {len(export_cols)} of {len(columns)}"),
            styles["Normal"],
        ),
        Spacer(1, 10),
    ]

    card_rows = [["Header Stat Card", "Filtered Rows", "Populated", "Distinct", "Breakdown (Filtered Data Only)"]]
    for title, st in (("Location", hs.get("location")), ("Area", hs.get("area")), ("Status", hs.get("status")), ("Main Work Center", hs.get("mainWorkCenter"))):
        if st and st.get("found"):
            b_str = " | ".join(f"{b['name']}: {b['count']} ({b['pct']}%)" for b in st.get("breakdown", [])[:5]) or "No populated values"
            card_rows.append([title, f"{len(rows):,}", f"{st.get('populatedCount', 0):,}", f"{st.get('distinctCount', 0):,}", textwrap.fill(b_str, 55)])
        else:
            card_rows.append([title, f"{len(rows):,}", "0", "0", "Column not detected in sheet"])
    kpi_table = Table(card_rows)
    kpi_table.setStyle(
        TableStyle(
            [
                ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#09090B")),
                ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
                ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
                ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#D4D4D8")),
                ("ALIGN", (1, 1), (3, -1), "CENTER"),
                ("PADDING", (0, 0), (-1, -1), 5),
                ("FONTSIZE", (0, 0), (-1, -1), 8),
            ]
        )
    )
    elements.append(kpi_table)
    elements.append(Spacer(1, 10))

    wc_rows = [["Main Work Center", "Total", "On Time", "Overdue", "Open / Other", "SLA %"]]
    for w in analytics["workCenterBars"][:10]:
        wc_rows.append([w["name"], str(w["total"]), str(w["onTime"]), str(w["overdue"]), str(w["other"]), f"{w['compliancePct']}%"])
    if len(wc_rows) > 1:
        elements.append(Paragraph("<b>Filtered Chart Data — Main Work Center SLA Split</b>", styles["Heading3"]))
        wc_tbl = Table(wc_rows)
        wc_tbl.setStyle(TableStyle([("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#18181B")), ("TEXTCOLOR", (0, 0), (-1, 0), colors.white), ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"), ("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#D4D4D8")), ("FONTSIZE", (0, 0), (-1, -1), 7.5), ("PADDING", (0, 0), (-1, -1), 4)]))
        elements.append(wc_tbl)
        elements.append(Spacer(1, 10))

    # Export exact visible grid columns & filtered/sorted rows (chunked into up to 10-column bands)
    band_size = 10 if len(export_cols) > 8 else max(1, len(export_cols))
    total_cols = len(export_cols)
    row_chunk_size = 350
    for band_idx in range(0, max(1, total_cols), band_size):
        band_cols = export_cols[band_idx : band_idx + band_size]
        col_start = band_idx + 1
        col_end = min(total_cols, band_idx + len(band_cols))
        if band_idx > 0:
            elements.append(PageBreak())
        elements.append(
            Paragraph(
                html.escape(f"Grid Records — Columns {col_start}–{col_end} of {total_cols} ({len(rows):,} Rows)"),
                styles["Heading3"],
            )
        )
        if not rows:
            elements.append(Paragraph("No records match the current scope.", styles["Normal"]))
            continue
        for r_start in range(0, len(rows), row_chunk_size):
            r_slice = rows[r_start : r_start + row_chunk_size]
            tbl_data = [["Row #", *[textwrap.fill(str(c["label"]), 18) for c in band_cols]]]
            for offset, r in enumerate(r_slice, start=r_start + 1):
                cells = r.get("cells") or {}
                row_vals = [str(r.get("rowIndex") or r.get("rowNumber") or offset)]
                for c in band_cols:
                    raw_val = cells.get(c["key"])
                    txt = "—" if raw_val is None or str(raw_val).strip() == "" else str(raw_val)
                    row_vals.append(textwrap.fill(txt, 22))
                tbl_data.append(row_vals)
            rec_tbl = Table(tbl_data, repeatRows=1)
            rec_tbl.setStyle(
                TableStyle(
                    [
                        ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#09090B")),
                        ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
                        ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
                        ("GRID", (0, 0), (-1, -1), 0.35, colors.HexColor("#E4E4E7")),
                        ("FONTSIZE", (0, 0), (-1, -1), 6.5),
                        ("LEADING", (0, 0), (-1, -1), 8),
                        ("PADDING", (0, 0), (-1, -1), 3),
                        ("VALIGN", (0, 0), (-1, -1), "TOP"),
                    ]
                )
            )
            elements.append(rec_tbl)
            elements.append(Spacer(1, 6))

    doc.build(elements)
    buffer.seek(0)
    base_name = os.path.splitext(rec["file_name"])[0]
    is_subset = bool(filter_summary) or len(export_cols) < len(columns)
    suffix = "Filtered_Report" if is_subset else "Full_Report"
    return send_file(buffer, as_attachment=True, download_name=f"{base_name}_{suffix}.pdf", mimetype="application/pdf")


UPLOAD_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
UPLOAD_TMP_ROOT = os.path.join(tempfile.gettempdir(), "lg_uploads")
MAX_UPLOAD_BYTES = 100 * 1024 * 1024
MAX_CHUNK_BYTES = 4 * 1024 * 1024
MAX_TOTAL_CHUNKS = 200


@app.errorhandler(413)
def handle_payload_too_large(_err):
    return jsonify({"error": "Upload failed (HTTP 413): File payload exceeds server or hosting gateway limit."}), 413


def _cleanup_stale_upload_dirs():
    try:
        if not os.path.isdir(UPLOAD_TMP_ROOT):
            return
        cutoff = time.time() - 1800
        for entry in os.listdir(UPLOAD_TMP_ROOT):
            p = os.path.join(UPLOAD_TMP_ROOT, entry)
            try:
                if os.path.isdir(p) and os.path.getmtime(p) < cutoff:
                    shutil.rmtree(p, ignore_errors=True)
            except OSError:
                pass
    except OSError:
        pass


def _resolve_upload_dir(upload_id: str) -> str:
    if not isinstance(upload_id, str) or not UPLOAD_ID_RE.fullmatch(upload_id):
        raise ValueError("Invalid upload session identifier.")
    os.makedirs(UPLOAD_TMP_ROOT, exist_ok=True)
    real_root = os.path.realpath(UPLOAD_TMP_ROOT)
    target = os.path.realpath(os.path.join(real_root, upload_id))
    if not target.startswith(real_root + os.sep):
        raise ValueError("Invalid upload directory path.")
    return target


def _validate_upload_ext(filename: str) -> str:
    safe_name = os.path.basename((filename or "").strip())
    lower = safe_name.lower()
    if lower.endswith(".xls"):
        raise ValueError("Legacy .xls binary format is not supported directly. Please save the workbook as .xlsx or .csv and upload again.")
    if not (lower.endswith(".xlsx") or lower.endswith(".xlsm") or lower.endswith(".csv")):
        raise ValueError("Unsupported format. Please upload .xlsx, .xlsm, or .csv.")
    return safe_name


def _parse_restore_meta(raw_id, raw_confirmed) -> tuple[int | None, bool]:
    rid = None
    try:
        cand = int(str(raw_id or "").strip())
        if 1 <= cand <= 1_000_000_000:
            rid = cand
    except (TypeError, ValueError):
        rid = None
    conf = str(raw_confirmed or "").strip().lower() in ("1", "true", "yes")
    return rid, conf


def _save_pending_batch(parsed: dict, restore_batch_id: int | None = None, restore_confirmed: bool = False) -> tuple[dict, int]:
    uploaded_at = datetime.now(timezone.utc).isoformat()
    rows_json_placeholder, rows_blob = serialize_rows(parsed["rows"])
    is_conf_int = 1 if restore_confirmed else 0
    with get_db() as conn:
        if restore_batch_id is not None:
            existing = conn.execute(
                "SELECT id, file_name, sheet_name, row_count, is_confirmed, uploaded_at FROM report_batches WHERE id = ?",
                (restore_batch_id,),
            ).fetchone()
            if existing:
                same_sig = (
                    existing["file_name"].strip().lower() == parsed["fileName"].strip().lower()
                    and existing["sheet_name"].strip().lower() == parsed["sheetName"].strip().lower()
                    and int(existing["row_count"]) == int(parsed["rowCount"])
                )
                if same_sig:
                    if restore_confirmed and not existing["is_confirmed"]:
                        conn.execute("UPDATE report_batches SET is_confirmed = 1 WHERE id = ?", (restore_batch_id,))
                    final_conf = bool(existing["is_confirmed"] or restore_confirmed)
                    return (
                        {
                            "id": restore_batch_id,
                            "uploadedAt": existing["uploaded_at"],
                            "fileName": parsed["fileName"],
                            "sheetName": parsed["sheetName"],
                            "rowCount": parsed["rowCount"],
                            "columnCount": parsed["columnCount"],
                            "isConfirmed": final_conf,
                            "columns": parsed["columns"],
                        },
                        201,
                    )
            else:
                conn.execute("DELETE FROM report_batches WHERE is_confirmed = 0 AND id != ?", (restore_batch_id,))
                conn.execute(
                    """
                    INSERT INTO report_batches
                    (id, file_name, sheet_name, uploaded_at, row_count, column_count, columns_json, rows_json, rows_blob, is_confirmed)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        restore_batch_id,
                        parsed["fileName"],
                        parsed["sheetName"],
                        uploaded_at,
                        parsed["rowCount"],
                        parsed["columnCount"],
                        json.dumps(parsed["columns"]),
                        rows_json_placeholder,
                        rows_blob,
                        is_conf_int,
                    ),
                )
                return (
                    {
                        "id": restore_batch_id,
                        "uploadedAt": uploaded_at,
                        "fileName": parsed["fileName"],
                        "sheetName": parsed["sheetName"],
                        "rowCount": parsed["rowCount"],
                        "columnCount": parsed["columnCount"],
                        "isConfirmed": bool(is_conf_int),
                        "columns": parsed["columns"],
                    },
                    201,
                )

        conn.execute("DELETE FROM report_batches WHERE is_confirmed = 0")
        cur = conn.execute(
            """
            INSERT INTO report_batches
            (file_name, sheet_name, uploaded_at, row_count, column_count, columns_json, rows_json, rows_blob, is_confirmed)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                parsed["fileName"],
                parsed["sheetName"],
                uploaded_at,
                parsed["rowCount"],
                parsed["columnCount"],
                json.dumps(parsed["columns"]),
                rows_json_placeholder,
                rows_blob,
                is_conf_int,
            ),
        )
        batch_id = cur.lastrowid

    return (
        {
            "id": batch_id,
            "uploadedAt": uploaded_at,
            "fileName": parsed["fileName"],
            "sheetName": parsed["sheetName"],
            "rowCount": parsed["rowCount"],
            "columnCount": parsed["columnCount"],
            "isConfirmed": bool(is_conf_int),
            "columns": parsed["columns"],
        },
        201,
    )


@app.route("/api/upload", methods=["POST"])
def api_upload():
    init_db()
    if "file" not in request.files:
        return jsonify({"error": "No file part provided"}), 400
    f = request.files["file"]
    if not f.filename:
        return jsonify({"error": "Empty filename"}), 400
    is_gzip = (request.headers.get("X-Compressed", "").strip().lower() == "gzip")
    restore_id, restore_conf = _parse_restore_meta(
        request.headers.get("X-Restore-Batch-Id"),
        request.headers.get("X-Restore-Confirmed"),
    )
    try:
        parsed = parse_uploaded_file(f, is_gzip=is_gzip)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception as exc:
        return jsonify({"error": f"Unable to parse workbook: {exc}"}), 400

    payload, status = _save_pending_batch(parsed, restore_batch_id=restore_id, restore_confirmed=restore_conf)
    return jsonify(payload), status


@app.route("/api/upload/chunk", methods=["POST"])
def api_upload_chunk():
    init_db()
    _cleanup_stale_upload_dirs()
    upload_id = request.headers.get("X-Upload-Id", "").strip()
    raw_name = unquote(request.headers.get("X-File-Name", "").strip())
    try:
        chunk_index = int(request.headers.get("X-Chunk-Index", "-1"))
        total_chunks = int(request.headers.get("X-Total-Chunks", "0"))
    except ValueError:
        return jsonify({"error": "Invalid chunk numbering headers."}), 400

    if not (1 <= total_chunks <= MAX_TOTAL_CHUNKS) or not (0 <= chunk_index < total_chunks):
        return jsonify({"error": "Chunk index out of allowed range."}), 400

    try:
        _validate_upload_ext(raw_name)
        upload_dir = _resolve_upload_dir(upload_id)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400

    chunk_bytes = request.get_data(cache=False)
    if not chunk_bytes or len(chunk_bytes) > MAX_CHUNK_BYTES:
        return jsonify({"error": "Chunk payload is empty or exceeds per-chunk limit."}), 400

    os.makedirs(upload_dir, exist_ok=True)
    part_path = os.path.join(upload_dir, f"part_{chunk_index:05d}")
    with open(part_path, "wb") as out_fh:
        out_fh.write(chunk_bytes)

    total_size = 0
    for fn in os.listdir(upload_dir):
        if fn.startswith("part_"):
            try:
                total_size += os.path.getsize(os.path.join(upload_dir, fn))
            except OSError:
                pass
    if total_size > MAX_UPLOAD_BYTES:
        shutil.rmtree(upload_dir, ignore_errors=True)
        return jsonify({"error": "Combined upload exceeds 100 MB limit."}), 413

    return jsonify({"ok": True, "chunkIndex": chunk_index, "receivedBytes": len(chunk_bytes)}), 200


@app.route("/api/upload/complete", methods=["POST"])
def api_upload_complete():
    init_db()
    body = request.get_json(silent=True) or {}
    upload_id = str(body.get("uploadId", "")).strip()
    raw_name = str(body.get("fileName", "")).strip()
    try:
        total_chunks = int(body.get("totalChunks", 0))
    except (TypeError, ValueError):
        return jsonify({"error": "Invalid totalChunks value."}), 400

    if not (1 <= total_chunks <= MAX_TOTAL_CHUNKS):
        return jsonify({"error": "Invalid totalChunks range."}), 400

    try:
        safe_name = _validate_upload_ext(raw_name)
        upload_dir = _resolve_upload_dir(upload_id)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400

    missing = [
        idx
        for idx in range(total_chunks)
        if not os.path.isfile(os.path.join(upload_dir, f"part_{idx:05d}"))
    ]
    if missing:
        return (
            jsonify(
                {
                    "error": "Upload chunk missing on worker; retrying missing chunks.",
                    "missingChunks": missing,
                }
            ),
            409,
        )

    ext = os.path.splitext(safe_name)[1].lower()
    assembled_path = os.path.join(upload_dir, f"assembled{ext}")
    total_size = 0
    try:
        with open(assembled_path, "wb") as dst:
            for idx in range(total_chunks):
                part_path = os.path.join(upload_dir, f"part_{idx:05d}")
                with open(part_path, "rb") as src:
                    while True:
                        buf = src.read(256 * 1024)
                        if not buf:
                            break
                        total_size += len(buf)
                        if total_size > MAX_UPLOAD_BYTES:
                            raise ValueError("Combined upload exceeds 100 MB limit.")
                        dst.write(buf)
        parsed = parse_uploaded_file(None, filename_override=safe_name, file_path=assembled_path)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception as exc:
        return jsonify({"error": f"Unable to parse workbook: {exc}"}), 400
    finally:
        shutil.rmtree(upload_dir, ignore_errors=True)

    restore_id, restore_conf = _parse_restore_meta(
        body.get("restoreBatchId") or request.headers.get("X-Restore-Batch-Id"),
        body.get("restoreConfirmed") or request.headers.get("X-Restore-Confirmed"),
    )
    payload, status = _save_pending_batch(parsed, restore_batch_id=restore_id, restore_confirmed=restore_conf)
    return jsonify(payload), status


if __name__ == "__main__":
    init_db()
    # Local dev only. In production run behind HTTPS with:  gunicorn -w 1 --threads 8 -b 127.0.0.1:5007 app:app
    app.run(host=os.environ.get("APP_HOST", "127.0.0.1"), port=int(os.environ.get("APP_PORT", "5007")), debug=False)
