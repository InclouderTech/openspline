"""Unlock the Studio vault locally and verify one real Cartesia reply over WebRTC."""
import asyncio
import getpass
import sqlite3
from contextlib import closing

from deploy_private import HOME
from probe_vm import test
from vault import Vault


def connect():
    vault = Vault(HOME)
    if not vault.exists() or not vault.describe()[0]:
        raise SystemExit("No saved key. Enter a Cartesia API key on the call page instead.")
    with closing(sqlite3.connect(vault.path)) as db:
        username, voice = db.execute("SELECT username,voice FROM owner WHERE id=1").fetchone()
    print("Connect this laptop's saved Cartesia voice to the running AWS call.")
    print("This sends the key over WebRTC and makes one short billable Hindi test.")
    print("The key stays in VM memory until forgotten or the app restarts.")
    print("Anyone with the private call code can then use this voice. Ctrl+C cancels.")
    secret = vault.login(username, getpass.getpass("Local Hindi Studio password (stays here): "))
    if secret is None:
        raise SystemExit("Incorrect Studio password. The key was not sent.")
    options = dict(key=vault.unlock(secret), voice=voice, remember=True)
    try:
        asyncio.run(test("asha", None, cartesia=options))
    except Exception as exc:
        raise SystemExit("Test failed (" + type(exc).__name__ +
                         "). Check the key, voice ID and that no other call is active.") from None
    print("Refresh the call page and select Cartesia - saved.")


if __name__ == "__main__":
    connect()
