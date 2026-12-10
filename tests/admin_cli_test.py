#!/usr/bin/env python3
"""SCRUM-24: launcher thật, terminal giả lập và DB test tạm."""
import argparse
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import pty
import secrets
import select
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import termios
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
BINARY = None


class AdminCliTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='exam admin ')
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.config = self.directory / 'server.json'
        self.database = self.directory / 'exam.sqlite3'
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            self.port = probe.getsockname()[1]
        self.config.write_text(json.dumps({
            'bind_host': '127.0.0.1', 'port': self.port, 'database_path': self.database.name,
            'log_directory': 'log', 'node_executable': shutil.which('node'),
            'business_entry_path': str(ROOT / 'apps/business/dist/main.js'),
        }))
        self.command = [BINARY, '--create-admin', '--config', str(self.config)]
        self.password = secrets.token_urlsafe(18)

    @contextmanager
    def terminal(self):
        master, slave = pty.openpty()
        original = termios.tcgetattr(slave)
        child = subprocess.Popen(self.command, cwd='/', stdin=slave, stdout=slave, stderr=slave)
        try:
            yield child, master, slave, original
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=5)
            os.close(master)
            os.close(slave)

    def read_until(self, master, marker):
        received = b''
        deadline = time.monotonic() + 8
        while marker not in received:
            ready, _, _ = select.select([master], [], [], max(0, deadline - time.monotonic()))
            self.assertTrue(ready, f'Missing prompt or status {marker!r}')
            received += os.read(master, 4096)
        if self.password.encode() in received:
            self.fail('Password was echoed by the terminal or process')
        return received

    def prompt_password(self, master, slave, username):
        self.read_until(master, b'Username: ')
        os.write(master, username.encode() + b'\n')
        self.read_until(master, b'Password: ')
        self.assertFalse(termios.tcgetattr(slave)[3] & termios.ECHO)

    def create_admin(self):
        with self.terminal() as (child, master, slave, original):
            self.prompt_password(master, slave, 'Test_Admin')
            os.write(master, self.password.encode() + b'\n')
            self.read_until(master, b'Created admin: test_admin')
            self.assertEqual(child.wait(timeout=8), 0)
            self.assertEqual(termios.tcgetattr(slave), original)

    def test_create_offline_and_refuse_to_promote_existing_user(self):
        self.create_admin()
        with sqlite3.connect(self.database) as db:
            name, display, role, encoded = db.execute(
                'SELECT username_key, display_name, role, password_hash FROM users').fetchone()
            self.assertEqual((name, display, role), ('test_admin', 'Test_Admin', 'ADMIN'))
            stored = json.loads(encoded)
            derived = hashlib.scrypt(self.password.encode(), salt=bytes.fromhex(stored['salt']),
                                     n=65536, r=8, p=1, dklen=32, maxmem=96 * 1024 * 1024)
            if derived.hex() != stored['key']:
                self.fail('Created hash did not verify')
            db.execute("UPDATE users SET role='USER' WHERE username_key='test_admin'")
        with self.terminal() as (child, master, slave, original):
            self.read_until(master, b'Username: ')
            os.write(master, b'TEST_admin\n')
            self.read_until(master, b'Username already exists')
            self.assertNotEqual(child.wait(timeout=8), 0)
            self.assertEqual(termios.tcgetattr(slave), original)
        with sqlite3.connect(self.database) as db:
            self.assertEqual(db.execute('SELECT role, password_hash FROM users').fetchall(), [('USER', encoded)])

    def test_interrupt_and_sqlite_failure_restore_terminal_and_release_lock(self):
        with self.terminal() as (child, master, slave, original):
            self.prompt_password(master, slave, 'Test_Admin')
            child.send_signal(signal.SIGINT)
            self.assertNotEqual(child.wait(timeout=8), 0)
            self.assertEqual(termios.tcgetattr(slave), original)
        with sqlite3.connect(self.database) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM users').fetchone(), (0,))
            db.execute("CREATE TRIGGER fixture_fail_admin BEFORE INSERT ON users "
                       "BEGIN SELECT RAISE(ABORT, 'fixture insert failure'); END")
        with self.terminal() as (child, master, slave, original):
            self.prompt_password(master, slave, 'Test_Admin')
            os.write(master, self.password.encode() + b'\n')
            output = self.read_until(master, b'Admin creation failed')
            self.assertNotIn(b'Created admin', output)
            self.assertNotEqual(child.wait(timeout=8), 0)
            self.assertEqual(termios.tcgetattr(slave), original)
        with sqlite3.connect(self.database) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM users').fetchone(), (0,))
            db.execute('DROP TRIGGER fixture_fail_admin')
        self.create_admin()

    def test_live_server_blocks_admin_and_unlocked_direct_entry_is_rejected(self):
        server = subprocess.Popen([BINARY, '--config', str(self.config)], stdout=subprocess.DEVNULL,
                                  stderr=subprocess.DEVNULL)
        try:
            deadline = time.monotonic() + 10
            while True:
                self.assertIsNone(server.poll())
                try:
                    with socket.create_connection(('127.0.0.1', self.port), timeout=0.2):
                        break
                except OSError:
                    self.assertLess(time.monotonic(), deadline, 'server did not become ready')
                    time.sleep(0.05)
            result = subprocess.run(self.command, input='', text=True, capture_output=True, timeout=5)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('database lock', result.stderr)
            with sqlite3.connect(self.database) as db:
                self.assertEqual(db.execute('SELECT count(*) FROM users').fetchone(), (0,))
        finally:
            if server.poll() is None:
                server.terminate()
            try:
                server.wait(timeout=8)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()
        result = subprocess.run(['node', str(ROOT / 'apps/business/dist/main.js'), '--create-admin', '--config', str(self.config)],
                                input='', text=True, capture_output=True, timeout=5)
        self.assertNotEqual(result.returncode, 0)
        result = subprocess.run(self.command, input='', text=True, capture_output=True, timeout=5)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('interactive terminal required', result.stderr)
        with sqlite3.connect(self.database) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM users').fetchone(), (0,))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--binary', type=lambda value: str(Path(value).resolve()), required=True)
    args, remaining = parser.parse_known_args()
    BINARY = args.binary
    unittest.main(argv=[sys.argv[0], *remaining])
