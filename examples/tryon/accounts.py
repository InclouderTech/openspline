"""Fitting-room accounts. Run as the service user to create or reset one."""
from contextlib import closing
from getpass import getpass
import hashlib
import hmac
import os
from pathlib import Path
import re
import sqlite3
import sys

DATABASE = Path(__file__).resolve().parent.parent / "accounts.sqlite3"


def derive(password, salt):
    return hashlib.scrypt(password.encode(), salt=salt, n=32768, r=8, p=3,
                          maxmem=64 * 1024 * 1024, dklen=32)


class Accounts:
    def __init__(self, path=DATABASE):
        self.path = path
        with closing(sqlite3.connect(path)) as db:
            db.execute("CREATE TABLE IF NOT EXISTS users (username TEXT PRIMARY KEY, "
                       "salt BLOB NOT NULL, digest BLOB NOT NULL)")

    def set_password(self, username, password):
        if not re.fullmatch(r"[a-zA-Z0-9._-]{1,64}", username) or not 16 <= len(password) <= 256:
            raise ValueError("Use a valid username and a 16 to 256 character password")
        salt = os.urandom(16)
        digest = derive(password, salt)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("INSERT OR REPLACE INTO users VALUES (?, ?, ?)",
                       (username.lower(), salt, digest))

    def verify(self, username, password):
        with closing(sqlite3.connect(self.path)) as db:
            row = db.execute("SELECT salt, digest FROM users WHERE username = ?",
                             (username.strip().lower(),)).fetchone()
        # Run the same expensive check even for unknown usernames.
        salt, expected = row or (bytes(16), bytes(32))
        return hmac.compare_digest(derive(password, salt), expected) and row is not None


if __name__ == "__main__":
    os.umask(0o077)
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python accounts.py USERNAME")
    if sys.stdin.isatty():
        password = getpass("New password: ")
        if password != getpass("Confirm password: "):
            raise SystemExit("Passwords do not match")
    else:
        password = sys.stdin.readline().rstrip("\r\n")
    Accounts().set_password(sys.argv[1], password)
    print("Account saved. Restart the fitting room to revoke existing sessions.")
