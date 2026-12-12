"""Private local owner account. No stored decryption key or persistent sessions."""

import hmac
import os
import sqlite3
from contextlib import closing

from argon2.low_level import Type, hash_secret_raw
from cryptography.hazmat.primitives.ciphers.aead import AESGCM


def derive(password, salt):
    root = hash_secret_raw(password.encode(), salt, time_cost=3, memory_cost=65536,
                           parallelism=1, hash_len=32, type=Type.ID)
    return (hmac.digest(root, b"studio-login-v1", "sha256"),
            hmac.digest(root, b"cartesia-encryption-v1", "sha256"))


class Vault:
    def __init__(self, home):
        home.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.path = home / "owner.sqlite3"
        with closing(sqlite3.connect(self.path)) as db:
            db.execute("""CREATE TABLE IF NOT EXISTS owner (
                id INTEGER PRIMARY KEY CHECK (id=1), username TEXT NOT NULL,
                salt BLOB NOT NULL, verifier BLOB NOT NULL, sealed BLOB,
                voice TEXT NOT NULL DEFAULT '')""")
            db.commit()
        self.path.chmod(0o600)

    def exists(self):
        with closing(sqlite3.connect(self.path)) as db:
            return db.execute("SELECT 1 FROM owner").fetchone() is not None

    def register(self, username, password):
        salt = os.urandom(16)
        verifier, key = derive(password, salt)
        with closing(sqlite3.connect(self.path)) as db:
            try:
                db.execute("INSERT INTO owner(id,username,salt,verifier) VALUES(1,?,?,?)",
                           (username, salt, verifier))
                db.commit()
            except sqlite3.IntegrityError:
                return None
        return key

    def login(self, username, password):
        with closing(sqlite3.connect(self.path)) as db:
            row = db.execute("SELECT username,salt,verifier FROM owner").fetchone()
        if row is None:
            return None
        verifier, key = derive(password, row[1])
        if hmac.compare_digest(verifier, row[2]) and username == row[0]:
            return key
        return None

    def describe(self):
        with closing(sqlite3.connect(self.path)) as db:
            return db.execute("SELECT sealed IS NOT NULL,voice FROM owner").fetchone()

    def set_voice(self, key, secret, voice):
        with closing(sqlite3.connect(self.path)) as db:
            if secret is not None:
                sealed = None
                if secret:
                    nonce = os.urandom(12)
                    sealed = nonce + AESGCM(key).encrypt(nonce, secret.encode(), b"cartesia-v1")
                db.execute("UPDATE owner SET sealed=?", (sealed,))
            db.execute("UPDATE owner SET voice=?", (voice,))
            db.commit()

    def unlock(self, key):
        with closing(sqlite3.connect(self.path)) as db:
            data = db.execute("SELECT sealed FROM owner").fetchone()[0]
        if not data:
            return None
        return AESGCM(key).decrypt(data[:12], data[12:], b"cartesia-v1").decode()
