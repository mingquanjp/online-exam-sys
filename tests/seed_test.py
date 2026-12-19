#!/usr/bin/env python3
"""Kiểm seed F/S/E qua launcher thật trên SQLite tạm."""
import argparse
import hashlib
import json
from pathlib import Path
import secrets
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
BINARY = None


class SeedTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix='exam seed ')
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name)
        self.passwords = [secrets.token_urlsafe(18), secrets.token_urlsafe(18)]
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            self.port = probe.getsockname()[1]

    def config(self, name):
        config = self.directory / f'{name}.json'
        config.write_text(json.dumps({
            'bind_host': '127.0.0.1', 'port': self.port, 'database_path': f'{name}.sqlite3',
            'log_directory': 'log', 'node_executable': shutil.which('node'),
            'business_entry_path': str(ROOT / 'apps/business/dist/main.js'),
        }))
        return config, config.with_suffix('.sqlite3')

    def seed(self, config, profile):
        result = subprocess.run([BINARY, '--seed', profile, '--config', str(config)],
                                input='\n'.join(self.passwords) + '\n', text=True,
                                capture_output=True, timeout=90, cwd=self.directory)
        if any(password in result.stdout or password in result.stderr for password in self.passwords):
            self.fail('CLI output contains a fixture password')
        return result

    def test_f_and_e_reproducible_roles_and_no_overwrite(self):
        exports = []
        for name in ['f1', 'f2']:
            config, db = self.config(name)
            result = self.seed(config, 'F')
            self.assertEqual(result.returncode, 0, result.stderr)
            with sqlite3.connect(db) as conn:
                exports.append(conn.execute('SELECT * FROM questions ORDER BY id').fetchall())
                self.assertEqual(conn.execute('SELECT difficulty, count(*) FROM questions GROUP BY difficulty').fetchall(),
                                 [('EASY', 4), ('HARD', 3), ('MEDIUM', 5)])
                accounts = conn.execute('SELECT username_key, role, password_hash FROM users ORDER BY id').fetchall()
                self.assertEqual([row[:2] for row in accounts], [('seed_admin', 'ADMIN'), ('seed_user_01', 'USER'),
                                                                   ('seed_user_02', 'USER')])
                self.assertEqual(len({json.loads(row[2])['salt'] for row in accounts}), 3)
                for row, password in zip(accounts[:2], self.passwords):
                    stored = json.loads(row[2])
                    actual = hashlib.scrypt(password.encode(), salt=bytes.fromhex(stored['salt']),
                                            n=65536, r=8, p=1, dklen=32, maxmem=96 * 1024 * 1024)
                    if actual.hex() != stored['key']:
                        self.fail('Fixture password failed to verify')
            self.assertNotEqual(self.seed(config, 'F').returncode, 0)
            with sqlite3.connect(db) as conn:
                self.assertEqual(conn.execute('SELECT count(*) FROM questions').fetchone(), (12,))
        self.assertEqual(*exports)

        config, db = self.config('edge')
        self.assertEqual(self.seed(config, 'E').returncode, 0)
        with sqlite3.connect(db) as conn:
            self.assertEqual(conn.execute('SELECT t.active, q.active FROM questions q JOIN topics t ON q.topic_id=t.id '
                                          'ORDER BY q.id').fetchall(), [(1, 1), (1, 0), (0, 1)])
            self.assertEqual(conn.execute("SELECT count(*) FROM users WHERE role='USER'").fetchone(), (2,))

    def test_s_has_50_users_and_40_questions_per_topic_and_difficulty(self):
        config, db = self.config('standard')
        result = self.seed(config, 'S')
        self.assertEqual(result.returncode, 0, result.stderr)
        with sqlite3.connect(db) as conn:
            self.assertEqual(conn.execute('SELECT role,count(*) FROM users GROUP BY role').fetchall(),
                             [('ADMIN', 1), ('USER', 50)])
            self.assertEqual(conn.execute('SELECT count(*) FROM questions q JOIN topics t ON q.topic_id=t.id '
                                          'WHERE q.active=1 AND t.active=1 GROUP BY t.id,q.difficulty').fetchall(),
                             [(40,)] * 9)

    def test_m_has_50_users_and_maximum_text_in_each_difficulty(self):
        config, db = self.config('maximum')
        result = self.seed(config, 'M')
        self.assertEqual(result.returncode, 0, result.stderr)
        with sqlite3.connect(db) as conn:
            self.assertEqual(conn.execute("SELECT count(*) FROM users WHERE role='USER'").fetchone(), (50,))
            self.assertEqual(conn.execute('SELECT count(*) FROM questions GROUP BY topic_id,difficulty').fetchall(),
                             [(100,)] * 9)
            fields = ('prompt', 'option_a', 'option_b', 'option_c', 'option_d')
            lengths = ','.join(f'min(length(CAST({field} AS BLOB)))' for field in fields)
            self.assertEqual(conn.execute(f'SELECT {lengths} FROM questions').fetchone(),
                             (4096, 1024, 1024, 1024, 1024))

    def test_live_server_holds_same_lock_and_node_requires_launcher(self):
        config, db = self.config('live')
        server = subprocess.Popen([BINARY, '--config', str(config)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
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
            result = self.seed(config, 'F')
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('database lock', result.stderr)
            with sqlite3.connect(db) as conn:
                self.assertEqual(conn.execute('SELECT count(*) FROM users').fetchone(), (0,))
        finally:
            if server.poll() is None:
                server.terminate()
            try:
                server.wait(timeout=8)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()
        config, db = self.config('direct')
        result = subprocess.run(['node', str(ROOT / 'apps/business/dist/main.js'), '--seed', 'F', '--config', str(config)],
                                input='', text=True, capture_output=True, timeout=5)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(db.exists())


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--binary', type=lambda value: str(Path(value).resolve()), required=True)
    args, remaining = parser.parse_known_args()
    BINARY = args.binary
    unittest.main(argv=[sys.argv[0], *remaining])
