#!/usr/bin/env python3
"""
Admin tool: create / reset / delete LedgerGrid users in Supabase Auth (default)
or in the local SQLite database (--local).

  python create_user.py create  "Juan Dela Cruz" --local
  python create_user.py reset   "Juan Dela Cruz" --local
  python create_user.py delete  "Juan Dela Cruz" --local
"""
import getpass
import os
import re
import sqlite3
import sys
from datetime import datetime, timezone

import requests
from dotenv import load_dotenv
from werkzeug.security import generate_password_hash

load_dotenv()

SUPABASE_URL = os.environ.get("SUPABASE_URL", "").strip().rstrip("/")
EMAIL_DOMAIN = os.environ.get("AUTH_EMAIL_DOMAIN", "users.ledgergrid.example").strip().lower()
DB_PATH = os.path.join(os.path.dirname(__file__), "reports.db")
USERNAME_RE = re.compile(r"^[A-Za-z][A-Za-z ._-]{2,49}$")
GMAIL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?@gmail\.com$")
COMMON = {
    "password", "password123", "123456789012", "qwertyuiop12", "letmein12345", "welcome12345",
    "administrator", "ledgergrid123", "iloveyou1234", "changeme1234",
}


def headers(key: str) -> dict:
    h = {"apikey": key, "Content-Type": "application/json"}
    if key.startswith("eyJ"):
        h["Authorization"] = f"Bearer {key}"
    return h


def normalize_username(raw: str) -> str | None:
    name = re.sub(r"\s+", " ", raw.strip())
    if not (3 <= len(name) <= 50) or any(ch.isdigit() for ch in name):
        return None
    return name if USERNAME_RE.match(name) else None


def check_password(pw: str, username: str) -> str | None:
    if len(pw) < 8:
        return "Password must be at least 8 characters."
    if len(pw) > 128:
        return "Maximum 128 characters."
    if not any(c.isupper() for c in pw):
        return "Include at least 1 uppercase letter (A-Z)."
    if not any(c.islower() for c in pw):
        return "Include at least 1 lowercase letter (a-z)."
    if not re.search(r"[^A-Za-z0-9\s]", pw):
        return "Include at least 1 special character (!@#$%^&*)."
    if username.lower() in pw.lower():
        return "Password must not contain the username."
    if pw.lower() in COMMON or len(set(pw)) < 5:
        return "That password is too easy to guess."
    return None


def ask_gmail() -> str:
    while True:
        email = input("Recovery Gmail (@gmail.com): ").strip().lower()
        if GMAIL_RE.match(email):
            return email
        print("  ✗ Only valid @gmail.com email addresses are allowed.")


def ask_password(username: str) -> str:
    while True:
        pw = getpass.getpass("New password (8+ chars, Upper, Lower, Special): ")
        problem = check_password(pw, username)
        if problem:
            print(f"  ✗ {problem}")
            continue
        if pw != getpass.getpass("Repeat password: "):
            print("  ✗ Passwords do not match.")
            continue
        return pw


def find_user_id(key: str, email: str) -> str | None:
    page = 1
    while True:
        r = requests.get(f"{SUPABASE_URL}/auth/v1/admin/users", params={"page": page, "per_page": 200}, headers=headers(key), timeout=15)
        r.raise_for_status()
        users = r.json().get("users", [])
        for u in users:
            if (u.get("email") or "").lower() == email:
                return u["id"]
        if len(users) < 200:
            return None
        page += 1


def handle_local(action: str, username: str) -> int:
    conn = sqlite3.connect(DB_PATH)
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
    now_iso = datetime.now(timezone.utc).isoformat()
    if action == "create":
        email = ask_gmail()
        pw = ask_password(username)
        pw_hash = generate_password_hash(pw)
        try:
            conn.execute(
                "INSERT INTO local_users (username, email, password_hash, role, failed_attempts, locked_until, session_version, created_at) VALUES (?, ?, ?, 'admin', 0, 0, 1, ?)",
                (username, email, pw_hash, now_iso),
            )
            conn.commit()
            print(f"✓ Local user '{username}' ({email}) created in reports.db. You can sign in now.")
            return 0
        except sqlite3.IntegrityError:
            print(f"✗ Local user '{username}' already exists. Use 'reset' instead.")
            return 1
    elif action == "reset":
        row = conn.execute("SELECT id FROM local_users WHERE LOWER(username) = LOWER(?)", (username,)).fetchone()
        if not row:
            print(f"✗ No local user named '{username}'.")
            return 1
        pw = ask_password(username)
        conn.execute(
            "UPDATE local_users SET password_hash = ?, failed_attempts = 0, locked_until = 0, session_version = session_version + 1 WHERE id = ?",
            (generate_password_hash(pw), row[0]),
        )
        conn.commit()
        print(f"✓ Password reset for local user '{username}'.")
        return 0
    else:
        if input(f"Type the username again to delete local user '{username}': ").strip().lower() != username.lower():
            print("Cancelled.")
            return 1
        conn.execute("DELETE FROM local_users WHERE LOWER(username) = LOWER(?)", (username,))
        conn.commit()
        print("✓ Local user deleted.")
        return 0


def main() -> int:
    args = [a for a in sys.argv[1:] if a != "--local"]
    use_local = "--local" in sys.argv[1:]
    if len(args) != 2 or args[0] not in ("create", "reset", "delete"):
        print(__doc__)
        return 2
    action = args[0]
    username = normalize_username(args[1])
    if not username:
        print("Username must be 3-50 characters with NO numbers (0-9) (letters, space, dot, dash, underscore).")
        return 1

    if use_local:
        return handle_local(action, username)

    if not SUPABASE_URL:
        print("Set SUPABASE_URL in .env first (or pass --local to manage local users).")
        return 1
    key = os.environ.get("SUPABASE_SECRET_KEY", "").strip() or getpass.getpass("Supabase SECRET key (hidden): ").strip()
    if not key:
        return 1

    if action == "create":
        email = ask_gmail()
        pw = ask_password(username)
        r = requests.post(
            f"{SUPABASE_URL}/auth/v1/admin/users",
            headers=headers(key),
            json={"email": email, "password": pw, "email_confirm": True, "user_metadata": {"username": username}},
            timeout=15,
        )
        if r.status_code in (200, 201):
            print(f"✓ User '{username}' ({email}) created. They can sign in now.")
            return 0
        print(f"✗ Supabase said {r.status_code}: {r.json().get('msg') or r.json().get('message') or r.text}")
        return 1

    slug = re.sub(r"[^a-z0-9._-]+", ".", username.lower()).strip(".") or "user"
    email = f"{slug}@{EMAIL_DOMAIN}"
    uid = find_user_id(key, email)
    if not uid:
        email = ask_gmail()
        uid = find_user_id(key, email)
    if not uid:
        print(f"✗ No user named '{username}'.")
        return 1
    if action == "reset":
        pw = ask_password(username)
        r = requests.put(f"{SUPABASE_URL}/auth/v1/admin/users/{uid}", headers=headers(key), json={"password": pw}, timeout=15)
    else:
        if input(f"Type the username again to delete '{username}': ").strip().lower() != username.lower():
            print("Cancelled.")
            return 1
        r = requests.delete(f"{SUPABASE_URL}/auth/v1/admin/users/{uid}", headers=headers(key), timeout=15)
    ok = r.status_code in (200, 204)
    print("✓ Done." if ok else f"✗ Supabase said {r.status_code}: {r.text}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
