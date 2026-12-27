#!/usr/bin/env python3
"""SCRUM-39: entry Node/SQLite và launcher C thật; chỉ dùng DB/thư mục tạm."""
import argparse
from contextlib import closing
import fcntl
from hashlib import sha256
import json
import os
from pathlib import Path
import select
import secrets
import shutil
import signal
import socket
import sqlite3
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest

from launcher_test import frame, receive, wait_for

ROOT = Path(__file__).resolve().parents[1]
BINARY = None
NODE = None


class BusinessTests(unittest.TestCase):
    """Mỗi ca có dataset và process riêng; không chạm dữ liệu operator."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='exam business ')
        self.directory = Path(self.temp.name)
        self.children = []
        self.locks = []
        self.sockets = []
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            self.port = probe.getsockname()[1]
        self.path = self.directory / 'server.json'
        self.db = self.directory / 'exam.sqlite3'
        self.config = {
            'bind_host': '127.0.0.1', 'port': self.port,
            'database_path': str(self.db), 'log_directory': str(self.directory / 'log'),
            'node_executable': NODE,
            'business_entry_path': str(ROOT / 'apps/business/dist/main.js'),
            'business_startup_timeout_ms': 1000, 'business_shutdown_timeout_ms': 1000,
        }
        self.write_config()

    def tearDown(self):
        for sock in self.sockets:
            sock.close()
        for child in self.children:
            if child.poll() is None:
                child.kill()
            child.communicate(timeout=5)
        for lock in self.locks:
            lock.close()
        self.temp.cleanup()

    def write_config(self):
        self.path.write_text(json.dumps(self.config))

    def spawn_node(self, inherited=True, config=None):
        """Cấp fd3 bằng exec wrapper test, giữ advisory lock thật qua exec."""
        command = [NODE, str(ROOT / 'apps/business/dist/main.js'), '--serve', '--config', str(config or self.path)]
        pass_fds = ()
        if inherited:
            lock = open(str(self.db) + '.lock', 'a')
            self.locks.append(lock)
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            pass_fds = (lock.fileno(),)
            command = [sys.executable, '-c',
                       'import os,sys; os.dup2(int(sys.argv[1]),3); os.set_inheritable(3,True); '
                       'os.execv(sys.argv[2],sys.argv[2:])', str(lock.fileno()), *command]
        child = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE, pass_fds=pass_fds)
        self.children.append(child)
        return child

    def send(self, child, message):
        child.stdin.write(frame(message))
        child.stdin.flush()

    def read_bp(self, child):
        """Đọc một BP với deadline thật, không treo khi child không trả ready."""
        deadline = time.monotonic() + 3

        def exact(count):
            data = b''
            while len(data) < count:
                self.assertGreater(deadline - time.monotonic(), 0, 'BP read timeout')
                ready, _, _ = select.select([child.stdout], [], [], max(0, deadline - time.monotonic()))
                self.assertTrue(ready, 'BP read timeout')
                chunk = os.read(child.stdout.fileno(), count - len(data))
                self.assertTrue(chunk, 'unexpected BP EOF')
                data += chunk
            return data

        length = struct.unpack('!I', exact(4))[0]
        self.assertGreaterEqual(length, 2)
        self.assertLessEqual(length, 69632)
        return json.loads(exact(length))

    def initialize(self, child):
        self.send(child, {'bridge_v': 1, 'kind': 'init', 'server_config_path': str(self.path)})
        ready = self.read_bp(child)
        self.assertEqual(ready['kind'], 'ready')
        self.assertEqual(ready['protocol_version'], 1)
        self.assertEqual(ready['bridge_max_payload_bytes'], 69632)
        self.assertRegex(ready['server_instance_id'], '^[0-9a-f]{32}$')
        return ready

    def assert_exit(self, child, code, no_more_stdout=True):
        out, err = child.communicate(timeout=5)
        self.assertEqual(child.returncode, code, err.decode())
        if no_more_stdout:
            self.assertEqual(out, b'')
        # Diagnostic chỉ metadata JSONL, không raw Error/SQL/config hoặc secret test.
        for line in err.splitlines():
            row = json.loads(line)
            expected_source = 'Node'
            if Path(child.args[0]).name == 'exam-client':
                expected_source = 'ClientC'
            self.assertEqual(row['source'], expected_source)
        return out

    def test_ready_shutdown_real_entry_and_new_instance(self):
        first = self.spawn_node()
        ready = self.initialize(first)
        self.send(first, {'bridge_v': 1, 'kind': 'shutdown'})
        self.assertEqual(self.read_bp(first), {'bridge_v': 1, 'kind': 'stopped'})
        self.assert_exit(first, 0)
        self.locks[0].close()
        second = self.spawn_node()
        other = self.initialize(second)
        self.assertNotEqual(ready['server_instance_id'], other['server_instance_id'])
        self.send(second, {'bridge_v': 1, 'kind': 'shutdown'})
        self.assertEqual(self.read_bp(second)['kind'], 'stopped')
        self.assert_exit(second, 0)

    def test_missing_launcher_bad_config_and_init_mismatch_never_ready(self):
        child = self.spawn_node(inherited=False)
        self.assert_exit(child, 1)
        self.assertFalse(self.db.exists())
        child = self.spawn_node()
        self.send(child, {'bridge_v': 1, 'kind': 'init', 'server_config_path': '/tmp/other-config.json'})
        self.assert_exit(child, 1)
        self.assertFalse(self.db.exists())
        self.locks[-1].close()
        self.config['unexpected'] = True
        self.write_config()
        child = self.spawn_node()
        self.assert_exit(child, 1)
        self.assertFalse(self.db.exists())

    def test_no_init_timeout_and_truncated_eof(self):
        child = self.spawn_node()
        child.wait(timeout=3)
        self.assert_exit(child, 1)
        self.assertFalse(self.db.exists())
        self.locks[-1].close()
        child = self.spawn_node()
        child.stdin.write(b'\x00\x00')
        child.stdin.close()
        child.stdin = None
        self.assert_exit(child, 1)
        self.assertFalse(self.db.exists())

    def test_fifo_responses_before_stopped_after_coalesced_shutdown(self):
        child = self.spawn_node()
        self.initialize(child)
        messages = [{'bridge_v': 1, 'kind': 'opened', 'connection_id': '9007199254740993',
                     'generation': 7, 'peer_ip': '127.0.0.1'}]
        for index in range(1, 18):
            messages.append({'bridge_v': 1, 'kind': 'request', 'connection_id': '9007199254740993',
                             'generation': 7, 'payload': {'v': 1, 'kind': 'request',
                             'request_id': f'{index:032x}', 'type': 'auth.login',
                             'operation_id': None, 'body': {'password': 'private-fixture-value'}}})
        messages.append({'bridge_v': 1, 'kind': 'closed', 'connection_id': '9007199254740993',
                         'generation': 7, 'reason': 'EOF'})
        messages.append({'bridge_v': 1, 'kind': 'shutdown'})
        child.stdin.write(b''.join(frame(message) for message in messages))
        child.stdin.flush()
        child.stdin.close()
        child.stdin = None
        for index in range(1, 18):
            response = self.read_bp(child)
            self.assertEqual(response['kind'], 'response')
            self.assertEqual(response['connection_id'], '9007199254740993')
            self.assertEqual(response['generation'], 7)
            self.assertEqual(response['payload']['request_id'], f'{index:032x}')
            self.assertEqual(response['payload']['error']['code'], 'INVALID_ARGUMENT')
            self.assertNotIn('private-fixture-value', json.dumps(response))
        self.assertEqual(self.read_bp(child)['kind'], 'stopped')
        self.assert_exit(child, 0)

    def test_eof_without_shutdown_closes_database_and_exits_abnormally(self):
        child = self.spawn_node()
        self.initialize(child)
        child.stdin.close()
        child.stdin = None
        self.assert_exit(child, 1)

    def test_broken_stdout_fails_and_releases_child_database(self):
        child = self.spawn_node()
        self.initialize(child)
        child.stdout.close()
        child.stdout = None
        self.send(child, {'bridge_v': 1, 'kind': 'opened', 'connection_id': '1',
                          'generation': 1, 'peer_ip': '127.0.0.1'})
        self.send(child, {'bridge_v': 1, 'kind': 'request', 'connection_id': '1', 'generation': 1,
                          'payload': {'v': 1, 'kind': 'request', 'request_id': '1' * 32,
                                      'type': 'auth.login', 'operation_id': None, 'body': {}}})
        out, _err = child.communicate(timeout=5)
        self.assertEqual(out, None)
        self.assertEqual(child.returncode, 1)
        self.locks[-1].close()
        next_child = self.spawn_node()
        self.initialize(next_child)
        self.send(next_child, {'bridge_v': 1, 'kind': 'shutdown'})
        self.assertEqual(self.read_bp(next_child)['kind'], 'stopped')
        self.assert_exit(next_child, 0)

    def test_k07_and_bad_schema_never_ready(self):
        child = self.spawn_node()
        self.initialize(child)
        self.send(child, {'bridge_v': 1, 'kind': 'shutdown'})
        self.read_bp(child)
        self.assert_exit(child, 0)
        self.locks[-1].close()
        # Dùng Node SQLite cùng version production để tạo fixture K07, không mở DB thật.
        script = """const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1]);
        db.exec(`INSERT INTO users(id,username_key,display_name,password_hash,created_at)
          VALUES(1,'fixture','Fixture','fixture',1);
          INSERT INTO rooms(id,owner_id,name,easy_count,medium_count,hard_count,duration_seconds,
            created_at,waiting_expires_at,started_at,deadline_at,state)
          VALUES(1,1,'Fixture',1,0,0,60,1,1800001,10,60010,'RUNNING')`);db.close();"""
        subprocess.run([NODE, '-e', script, str(self.db)], check=True, capture_output=True)
        child = self.spawn_node()
        self.send(child, {'bridge_v': 1, 'kind': 'init', 'server_config_path': str(self.path)})
        self.assert_exit(child, 1)
        self.locks[-1].close()
        subprocess.run([NODE, '-e', "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1]);db.exec('PRAGMA foreign_keys=OFF;DROP TABLE users');db.close();", str(self.db)], check=True, capture_output=True)
        child = self.spawn_node()
        self.send(child, {'bridge_v': 1, 'kind': 'init', 'server_config_path': str(self.path)})
        self.assert_exit(child, 1)

    def test_wrong_direction_duplicate_init_and_invalid_generation(self):
        for message in [{'bridge_v': 1, 'kind': 'stopped'},
                        {'bridge_v': 1, 'kind': 'init', 'server_config_path': str(self.path)},
                        {'bridge_v': 1, 'kind': 'closed', 'connection_id': '1', 'generation': 2, 'reason': 'EOF'}]:
            child = self.spawn_node()
            self.initialize(child)
            self.send(child, message)
            self.assert_exit(child, 1)
            self.locks[-1].close()

    def test_real_c_launcher_hello_ping_business_error_shutdown(self):
        child = subprocess.Popen([BINARY, '--config', str(self.path)],
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.children.append(child)

        def connect():
            try:
                return socket.create_connection(('127.0.0.1', self.port), timeout=0.2)
            except OSError:
                return None

        sock = wait_for(connect)
        self.sockets.append(sock)
        sock.settimeout(3)
        for index, kind, body in [(1, 'sys.hello', {'client_name': 'business-test', 'client_version': '1'}),
                                  (2, 'sys.ping', {'nonce': '1' * 32}),
                                  (3, 'auth.login', {'username': 'fixture', 'password': 'private-fixture-value'})]:
            sock.sendall(frame({'v': 1, 'kind': 'request', 'request_id': f'{index:032x}',
                                'type': kind, 'operation_id': None, 'body': body}))
            response = receive(sock)
            self.assertEqual(response['request_id'], f'{index:032x}')
            if kind == 'auth.login':
                self.assertFalse(response['ok'])
                self.assertEqual(response['error']['code'], 'INVALID_CREDENTIALS')
            else:
                self.assertTrue(response['ok'])
        child.send_signal(signal.SIGTERM)
        out, err = child.communicate(timeout=5)
        self.assertEqual(child.returncode, 0, err.decode())
        self.assertEqual(out, b'')
        with open(str(self.db.resolve()) + '.lock', 'a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        log = (self.directory / 'log' / 'exam.log').read_text()
        self.assertNotIn('private-fixture-value', log)
        self.assertTrue(self.db.exists())

    def test_real_tcp_question_bank_authority_catalog_and_receipts(self):
        """SCRUM-23/45 qua C/BP/Auth/SQLite thật trên seed F tạm."""
        # Ca tích hợp dùng timeout startup mặc định để Node có thời gian nạp qua /mnt trên WSL.
        self.config.pop('business_startup_timeout_ms')
        self.write_config()
        admin_password, user_password = secrets.token_urlsafe(18), secrets.token_urlsafe(18)
        seeded = subprocess.run([BINARY, '--seed', 'F', '--config', str(self.path)],
                                input=f'{admin_password}\n{user_password}\n', text=True,
                                capture_output=True, timeout=15)
        self.assertEqual(seeded.returncode, 0, 'temporary seed F failed')
        child = subprocess.Popen([BINARY, '--config', str(self.path)], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.children.append(child)
        index = 0

        def call(sock, kind, body, op=None):
            nonlocal index
            index += 1
            request_id = f'{index:032x}'
            sock.sendall(frame({'v': 1, 'kind': 'request', 'request_id': request_id,
                                'type': kind, 'operation_id': op, 'body': body}))
            reply = receive(sock)
            self.assertEqual((reply['request_id'], reply['type'], reply['operation_id']), (request_id, kind, op))
            return reply

        def connect():
            try:
                return socket.create_connection(('127.0.0.1', self.port), timeout=0.2)
            except OSError:
                return None

        def hello():
            sock = wait_for(connect, timeout=10)
            self.sockets.append(sock)
            sock.settimeout(5)
            self.assertTrue(call(sock, 'sys.hello', {'client_name': 'bank-test', 'client_version': '1'})['ok'])
            return sock

        admin, user = hello(), hello()
        filters = dict(topic_id='1', difficulty='EASY', active=True, after_id=None, limit=1)
        question = dict(topic_id='1', difficulty='EASY', prompt='Câu hỏi test',
                        options=dict(A='a', B='b', C='c', D='d'), correct_option='D', active=True)
        catalog = dict(after_id=None, limit=1)
        create_op, update_op, conflict_op = (secrets.token_hex(16) for _ in range(3))
        self.assertEqual(call(user, 'catalog.list', catalog)['error']['code'], 'AUTH_REQUIRED')
        self.assertEqual(call(admin, 'admin.question.list', filters)['error']['code'], 'AUTH_REQUIRED')
        for sock, username, password in [(admin, 'seed_admin', admin_password), (user, 'seed_user_01', user_password)]:
            self.assertTrue(call(sock, 'auth.login', dict(username=username, password=password))['ok'])

        # D08: gọi NET trực tiếp cũng bị chặn trước handler, không chỉ ẩn menu FE.
        denied_reads = ['room.list', 'room.get', 'catalog.list', 'attempt.get', 'attempt.items',
                        'result.get', 'result.items', 'room.results', 'history.list']
        denied_writes = ['room.create', 'room.configure', 'room.join', 'room.leave', 'room.cancel',
                         'room.start', 'room.end', 'practice.start', 'answer.save', 'attempt.submit']
        for kind in denied_reads + denied_writes:
            op = secrets.token_hex(16) if kind in denied_writes else None
            denied = call(admin, kind, {}, op)
            self.assertEqual((denied['ok'], denied['effect'], denied['body'], denied['error']['code']),
                             (False, 'NONE', None, 'FORBIDDEN'), kind)
        valid_config = dict(topic_id=None, easy_count=1, medium_count=0, hard_count=0, duration_seconds=900)
        self.assertEqual(call(admin, 'room.create', dict(name='Không được tạo', config=valid_config),
                              secrets.token_hex(16))['error']['code'], 'FORBIDDEN')
        self.assertEqual(call(admin, 'practice.start', dict(config=valid_config),
                              secrets.token_hex(16))['error']['code'], 'FORBIDDEN')
        self.assertEqual(call(admin, 'history.list', dict(after_id=None))['error']['code'], 'FORBIDDEN')
        self.assertEqual(call(admin, 'state.get', {})['body']['user']['role'], 'ADMIN')
        with sqlite3.connect(f'{self.db.as_uri()}?mode=ro', uri=True) as db:
            for table in ('rooms', 'attempts', 'operations'):
                self.assertEqual(db.execute(f'SELECT count(*) FROM {table}').fetchone()[0], 0, table)

        self.assertEqual(call(user, 'admin.question.list', filters)['error']['code'], 'FORBIDDEN')
        self.assertEqual(call(user, 'admin.question.create', question, create_op)['error']['code'], 'FORBIDDEN')
        self.assertEqual(call(user, 'admin.question.update', dict(question, question_id='1', expected_version=1),
                              update_op)['error']['code'], 'FORBIDDEN')
        self.assertEqual(call(user, 'catalog.list', dict(after_id=None, limit=21))['error']['code'], 'INVALID_ARGUMENT')
        baseline = call(user, 'catalog.list', catalog)['body']
        self.assertEqual(baseline['all_available'], dict(easy=4, medium=5, hard=3))
        self.assertEqual(set(baseline['items'][0]), {'topic_id', 'name', 'available'})
        page = call(admin, 'admin.question.list', filters)['body']
        self.assertTrue(page['has_more'])
        self.assertIn('correct_option', page['items'][0])

        created = call(admin, 'admin.question.create', question, create_op)
        self.assertTrue(created['ok'], created['error'])
        self.assertEqual((created['effect'], created['replayed'], created['body']['version']), ('APPLIED', False, 1))
        question_id = created['body']['question_id']
        self.assertEqual(call(user, 'catalog.list', catalog)['body']['all_available']['easy'], 5)
        updated_body = dict(question, question_id=question_id, expected_version=1, active=False)
        updated = call(admin, 'admin.question.update', updated_body, update_op)
        self.assertEqual(updated['body'], dict(question_id=question_id, version=2))
        replayed = call(admin, 'admin.question.update', updated_body, update_op)
        self.assertEqual((replayed['effect'], replayed['replayed'], replayed['body']), ('APPLIED', True, updated['body']))
        conflict = call(admin, 'admin.question.update', updated_body, conflict_op)
        self.assertEqual((conflict['error']['code'], conflict['error']['details']),
                         ('VERSION_CONFLICT', {'current_version': 2}))
        self.assertEqual(call(user, 'catalog.list', catalog)['body'], baseline)
        self.assertEqual(call(admin, 'admin.question.update', dict(updated_body, active=True), update_op)['error']['code'],
                         'OPERATION_CONFLICT')

        topics = dict(active=None, after_id=None, limit=1)
        original = call(admin, 'admin.topic.list', topics)['body']['items'][0]
        topic_op, retire_op = (secrets.token_hex(16) for _ in range(2))
        name = 'Chủ đề test TCP'
        retire = dict(topic_id=original['topic_id'], name=original['name'],
                      expected_version=original['version'], active=False)
        self.assertEqual(call(user, 'admin.topic.list', topics)['error']['code'], 'FORBIDDEN')
        self.assertEqual(call(user, 'admin.topic.create', dict(name=name), topic_op)['error']['code'], 'FORBIDDEN')
        self.assertEqual(call(user, 'admin.topic.update', retire, retire_op)['error']['code'], 'FORBIDDEN')
        topic_created = call(admin, 'admin.topic.create', dict(name=f' {name} '), topic_op)
        self.assertTrue(topic_created['ok'], topic_created['error'])
        self.assertEqual(topic_created['body']['version'], 1)
        first = call(admin, 'admin.topic.list', topics)['body']
        self.assertTrue(first['has_more'])
        self.assertEqual(first['next_after'], original['topic_id'])
        second = call(admin, 'admin.topic.list', dict(topics, after_id=first['next_after']))['body']
        self.assertEqual(second['items'], [dict(topic_created['body'], name=name, active=True)])
        catalog_next = call(user, 'catalog.list', dict(catalog, after_id=first['next_after']))['body']
        self.assertEqual(catalog_next['items'][0]['available'], dict(easy=0, medium=0, hard=0))
        self.assertEqual(catalog_next['all_available'], baseline['all_available'])
        self.assertTrue(call(admin, 'admin.topic.create', dict(name=name), topic_op)['replayed'])
        duplicate = call(admin, 'admin.topic.create', dict(name=name), secrets.token_hex(16))
        self.assertEqual((duplicate['error']['code'], duplicate['error']['details']),
                         ('INVALID_ARGUMENT', {'field': 'name'}))
        retired = call(admin, 'admin.topic.update', retire, retire_op)
        self.assertEqual(retired['body'], dict(topic_id=original['topic_id'], version=original['version'] + 1))
        stale = call(admin, 'admin.topic.update', retire, secrets.token_hex(16))
        self.assertEqual((stale['error']['code'], stale['error']['details']),
                         ('VERSION_CONFLICT', {'current_version': retired['body']['version']}))
        self.assertEqual(call(admin, 'admin.topic.list', dict(topics, active=False))['body']['items'],
                         [dict(original, active=False, version=retired['body']['version'])])
        after_retire = call(user, 'catalog.list', catalog)['body']
        self.assertNotEqual(after_retire['items'][0]['topic_id'], original['topic_id'])
        self.assertEqual(after_retire['all_available'],
                         {level: total - baseline['items'][0]['available'][level]
                          for level, total in baseline['all_available'].items()})
        receipt = call(admin, 'operation.get', dict(operation_id=retire_op))['body']['receipt']
        self.assertEqual(receipt, dict(type='admin.topic.update', body=retired['body']))

        child.send_signal(signal.SIGTERM)
        child.communicate(timeout=5)
        self.assertEqual(child.returncode, 0)
        with sqlite3.connect(self.db) as db:
            self.assertEqual(db.execute('SELECT active, version FROM questions WHERE id = ?', (question_id,)).fetchone(), (0, 2))
            receipts = db.execute('SELECT receipt FROM operations WHERE resource_id = ? ORDER BY committed_at, operation_type',
                                  (question_id,)).fetchall()
            self.assertEqual([json.loads(row[0]) for row in receipts], [created['body'], updated['body']])
            self.assertEqual(db.execute('SELECT name, name_key, active, version FROM topics WHERE id = ?',
                                        (topic_created['body']['topic_id'],)).fetchone(), (name, name, 1, 1))
            self.assertEqual(db.execute("SELECT count(*) FROM operations WHERE operation_type LIKE 'admin.topic.%'")
                             .fetchone()[0], 2)

    def test_real_tcp_published_results_require_owner_and_host(self):
        """SCRUM-30: đọc điểm đã chốt qua TCP, Auth và SQLite trên DB tạm."""
        admin_password, user_password = secrets.token_urlsafe(18), secrets.token_urlsafe(18)
        seeded = subprocess.run([BINARY, '--seed', 'F', '--config', str(self.path)],
                                input=f'{admin_password}\n{user_password}\n', text=True,
                                capture_output=True, timeout=15)
        self.assertEqual(seeded.returncode, 0, 'temporary seed F failed')
        # Dựng phòng đã kết thúc để startup K07 giữ nguyên. Ca timer/công bố thuộc SCRUM-50.
        with sqlite3.connect(self.db) as db:
            db.executescript('''PRAGMA foreign_keys = ON;
                BEGIN;
                INSERT INTO rooms (id, owner_id, name, topic_id, easy_count, medium_count, hard_count,
                    duration_seconds, state, created_at, waiting_expires_at, started_at, deadline_at, ended_at)
                VALUES (1, 2, 'Phòng đã thi', 1, 4, 5, 3, 60, 'ENDED', 1, 1800001, 1000, 61000, 2000),
                       (2, 2, 'Phòng chờ', 1, 4, 5, 3, 60, 'WAITING', 1, 1800001, NULL, NULL, NULL);
                INSERT INTO room_members (room_id, user_id, joined_at) VALUES (1, 2, 1), (1, 3, 1), (2, 2, 1);
                INSERT INTO attempts (id, user_id, room_id, kind, state, topic_id, easy_count, medium_count,
                    hard_count, duration_seconds, total_count, started_at, deadline_at, finalized_at, finalize_reason, correct_count)
                VALUES (1, 2, 1, 'EXAM', 'FINALIZED', 1, 4, 5, 3, 60, 12, 1000, 61000, 1500, 'EARLY_SUBMIT', 1),
                       (2, 3, 1, 'EXAM', 'FINALIZED', 1, 4, 5, 3, 60, 12, 1000, 61000, 2000, 'HOST_END', 0);
                INSERT INTO attempt_items
                SELECT a.id, row_number() OVER (PARTITION BY a.id ORDER BY q.id), q.id, q.version, q.topic_id,
                    t.name, q.difficulty, q.prompt, q.option_a, q.option_b, q.option_c, q.option_d, q.correct_option
                FROM attempts a CROSS JOIN questions q JOIN topics t ON t.id = q.topic_id;
                INSERT INTO answers SELECT attempt_id, position, correct_option_snapshot, 1, 1400
                FROM attempt_items WHERE attempt_id = 1 AND position = 1;
                COMMIT;''')
            # Ca này cần phòng còn WAITING, không phải phòng đã hết hạn từ Unix epoch.
            created_at = int(time.time() * 1000)
            db.execute('UPDATE rooms SET created_at=?, waiting_expires_at=? WHERE id=2',
                       (created_at, created_at + 1800000))

        child = subprocess.Popen([BINARY, '--config', str(self.path)], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.children.append(child)
        index = 0

        def call(sock, kind, body):
            nonlocal index
            index += 1
            request_id = f'{index:032x}'
            sock.sendall(frame({'v': 1, 'kind': 'request', 'request_id': request_id,
                                'type': kind, 'operation_id': None, 'body': body}))
            reply = receive(sock)
            self.assertEqual((reply['request_id'], reply['type'], reply['operation_id']), (request_id, kind, None))
            return reply

        def connect():
            try:
                return socket.create_connection(('127.0.0.1', self.port), timeout=0.2)
            except OSError:
                return None

        sockets = []
        for username, password in [('seed_user_01', user_password), ('seed_user_02', user_password),
                                   ('seed_admin', admin_password)]:
            sock = wait_for(connect)
            self.sockets.append(sock)
            sockets.append(sock)
            sock.settimeout(5)
            self.assertTrue(call(sock, 'sys.hello', {'client_name': 'results-test', 'client_version': '1'})['ok'])
            if len(sockets) == 1:
                self.assertEqual(call(sock, 'result.get', {'attempt_id': '1'})['error']['code'], 'AUTH_REQUIRED')
                self.assertEqual(call(sock, 'room.results', {'room_id': '1'})['error']['code'], 'AUTH_REQUIRED')
            self.assertTrue(call(sock, 'auth.login', {'username': username, 'password': password})['ok'])

        host, student, admin = sockets
        own = call(host, 'result.get', {'attempt_id': '1'})
        self.assertTrue(own['ok'], own['error'])
        self.assertEqual((own['effect'], own['replayed']), ('NONE', False))
        result = {'attempt_id': '1', 'kind': 'EXAM', 'room_id': '1', 'finalized_at': 1500,
                  'finalize_reason': 'EARLY_SUBMIT', 'score': {'correct_count': 1, 'total_count': 12, 'score_text': '0.83'}}
        self.assertEqual(own['body'], {'result': result})
        self.assertEqual(call(student, 'result.get', {'attempt_id': '2'})['body']['result']['score']['score_text'], '0.00')
        self.assertEqual(call(host, 'result.get', {'attempt_id': '2'})['error']['code'], 'NOT_FOUND')
        self.assertEqual(call(admin, 'result.get', {'attempt_id': '1'})['error']['code'], 'FORBIDDEN')
        self.assertEqual(call(host, 'result.get', {'attempt_id': 1})['error']['code'], 'INVALID_ARGUMENT')
        table = call(host, 'room.results', {'room_id': '1'})
        self.assertTrue(table['ok'], table['error'])
        self.assertEqual((table['effect'], table['replayed']), ('NONE', False))
        self.assertEqual([item['user']['user_id'] for item in table['body']['items']], ['2', '3'])
        self.assertEqual(table['body']['items'][0]['result'], result)
        for other in (student, admin):
            self.assertEqual(call(other, 'room.results', {'room_id': '1'})['error']['code'], 'FORBIDDEN')
        hidden = call(host, 'room.results', {'room_id': '2'})
        self.assertEqual(hidden['error']['code'], 'RESULTS_NOT_RELEASED')
        self.assertIsNone(hidden['body'])
        child.send_signal(signal.SIGTERM)
        child.communicate(timeout=5)
        self.assertEqual(child.returncode, 0)

    def test_real_tcp_auth_register_resume_replace_logout_and_restart(self):
        """Auth thật qua C/BP/Node/scrypt/SQLite; mọi dữ liệu nằm trong dataset tạm."""
        def start():
            child = subprocess.Popen([BINARY, '--config', str(self.path)],
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            self.children.append(child)
            return child

        def connect():
            try:
                sock = socket.create_connection(('127.0.0.1', self.port), timeout=0.2)
                sock.settimeout(3)
                return sock
            except OSError:
                return None

        index = 0

        def call(sock, kind, body):
            nonlocal index
            index += 1
            sock.sendall(frame({'v': 1, 'kind': 'request', 'request_id': f'{index:032x}',
                                'type': kind, 'operation_id': None, 'body': body}))
            reply = receive(sock)
            self.assertEqual(reply['request_id'], f'{index:032x}')
            self.assertEqual(reply['type'], kind)
            return reply

        def hello():
            sock = wait_for(connect)
            self.sockets.append(sock)
            self.assertTrue(call(sock, 'sys.hello', {'client_name': 'auth-test', 'client_version': '1'})['ok'])
            return sock

        child = start()
        first = hello()
        registered = call(first, 'auth.register', {'username': 'Tcp_User', 'display_name': 'Thí sinh',
                                                   'password': 'private-fixture-value'})
        self.assertTrue(registered['ok'])
        self.assertEqual(registered['body']['user']['role'], 'USER')
        self.assertEqual(call(first, 'state.get', {})['error']['code'], 'AUTH_REQUIRED')
        logged = call(first, 'auth.login', {'username': 'TCP_USER', 'password': 'private-fixture-value'})
        self.assertTrue(logged['ok'])
        self.assertEqual(logged['effect'], 'APPLIED')
        old_token = logged['body']['resume_token']
        first.close()
        second = hello()
        resumed = call(second, 'auth.resume', {'resume_token': old_token})
        self.assertTrue(resumed['ok'])
        self.assertEqual(resumed['effect'], 'APPLIED')
        self.assertNotIn('resume_token', resumed['body'])
        self.assertEqual(call(second, 'state.get', {})['body']['activity'],
                         {'kind': 'NONE', 'room_id': None, 'attempt_id': None})
        third = hello()
        replaced = call(third, 'auth.login', {'username': 'tcp_user', 'password': 'private-fixture-value'})
        self.assertTrue(replaced['ok'])
        self.assertNotEqual(replaced['body']['resume_token'], old_token)
        self.assertEqual(second.recv(1), b'', 'old connection must close after replacement')
        fourth = hello()
        self.assertEqual(call(fourth, 'auth.resume', {'resume_token': old_token})['error']['code'], 'SESSION_INVALID')
        logged_out = call(third, 'auth.logout', {})
        self.assertEqual(logged_out['body'], {'logged_out': True})
        self.assertEqual(logged_out['effect'], 'APPLIED')
        self.assertEqual(call(third, 'state.get', {})['error']['code'], 'AUTH_REQUIRED')
        self.assertEqual(call(fourth, 'auth.resume', {'resume_token': replaced['body']['resume_token']})['error']['code'],
                         'SESSION_INVALID')
        child.send_signal(signal.SIGTERM)
        self.assert_exit(child, 0)
        restarted = start()
        fifth = hello()
        self.assertEqual(call(fifth, 'auth.resume', {'resume_token': old_token})['error']['code'], 'SESSION_INVALID')
        self.assertTrue(call(fifth, 'auth.login', {'username': 'tcp_user', 'password': 'private-fixture-value'})['ok'])
        restarted.send_signal(signal.SIGTERM)
        self.assert_exit(restarted, 0)
        log = (self.directory / 'log' / 'exam.log').read_text()
        self.assertNotIn('private-fixture-value', log)
        self.assertNotIn(old_token, log)

    def test_real_tcp_attempt_read_save_and_submit(self):
        """Đọc, lưu và nộp bài chính chủ qua C/Auth/SQLite thật."""
        self.config['business_startup_timeout_ms'] = 5000
        self.write_config()
        admin_password, user_password = secrets.token_urlsafe(18), secrets.token_urlsafe(18)
        seeded = subprocess.run([BINARY, '--seed', 'F', '--config', str(self.path)],
                                input=f'{admin_password}\n{user_password}\n', text=True,
                                capture_output=True, timeout=30)
        self.assertEqual(seeded.returncode, 0, 'temporary seed F failed')
        server = subprocess.Popen([BINARY, '--config', str(self.path)], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.children.append(server)
        index = 0
        finalized_events = []

        def call(sock, kind, body, operation=None):
            nonlocal index
            index += 1
            request_id = f'{index:032x}'
            sock.sendall(frame({'v': 1, 'kind': 'request', 'request_id': request_id,
                                'type': kind, 'operation_id': operation, 'body': body}))
            while True:
                reply = receive(sock)
                if reply['kind'] == 'event':
                    if reply['type'] == 'attempt.changed':
                        finalized_events.append((sock, reply['body']))
                    else:
                        self.assertEqual(reply['type'], 'room.changed')
                    continue
                self.assertEqual((reply['request_id'], reply['type'], reply['operation_id']),
                                 (request_id, kind, operation))
                return reply

        def connect():
            try:
                return socket.create_connection(('127.0.0.1', self.port), timeout=0.2)
            except OSError:
                return None

        sockets = []
        for _ in range(2):
            sock = wait_for(connect, timeout=8)
            sock.settimeout(5)
            self.sockets.append(sock)
            sockets.append(sock)
            self.assertTrue(call(sock, 'sys.hello', {'client_name': 'attempt-test', 'client_version': '1'})['ok'])
        owner, outsider = sockets
        metadata = {'attempt_id': '1'}
        page = {**metadata, 'after_position': 0}
        choice = {**metadata, 'position': 1, 'selected_option': 'A', 'expected_revision': 0}
        operation = secrets.token_hex(16)
        submit_operation = secrets.token_hex(16)
        commands = [('attempt.get', metadata, None), ('attempt.items', page, None),
                    ('answer.save', choice, operation), ('attempt.submit', metadata, submit_operation)]
        for kind, body, op in commands:
            self.assertEqual(call(owner, kind, body, op)['error']['code'], 'AUTH_REQUIRED')
        for sock, username in [(owner, 'seed_user_01'), (outsider, 'seed_user_02')]:
            self.assertTrue(call(sock, 'auth.login', {'username': username, 'password': user_password})['ok'])
        config = {'topic_id': None, 'easy_count': 4, 'medium_count': 5, 'hard_count': 3, 'duration_seconds': 1800}
        created = call(owner, 'room.create', {'name': 'Phòng kiểm tra dispatcher', 'config': config}, secrets.token_hex(16))
        self.assertTrue(created['ok'], created['error'])
        room_id = created['body']['room_id']

        # Chỉ DB tạm của test: room.create đã đăng ký hạn monotonic. Gán snapshot trực tiếp vì room.start thuộc SCRUM-29.
        with sqlite3.connect(self.db) as db:
            db.execute('PRAGMA foreign_keys = ON')
            db.execute("""UPDATE rooms SET state = 'RUNNING', started_at = created_at,
                deadline_at = waiting_expires_at WHERE id = ?""", (room_id,))
            db.execute("""INSERT INTO attempts (id, user_id, room_id, kind, state, topic_id, easy_count, medium_count,
                hard_count, duration_seconds, total_count, started_at, deadline_at)
                SELECT 1, owner_id, id, 'EXAM', 'OPEN', topic_id, easy_count, medium_count, hard_count,
                    duration_seconds, easy_count + medium_count + hard_count, started_at, deadline_at
                FROM rooms WHERE id = ?""", (room_id,))
            db.execute("""INSERT INTO attempt_items
                SELECT 1, row_number() OVER (ORDER BY q.id), q.id, q.version, q.topic_id,
                    t.name, q.difficulty, q.prompt, q.option_a, q.option_b, q.option_c, q.option_d, q.correct_option
                FROM questions q JOIN topics t ON t.id = q.topic_id""")
        for kind, body, op in commands:
            self.assertEqual(call(outsider, kind, body, op)['error']['code'], 'NOT_FOUND')
        current = call(owner, 'attempt.get', metadata)
        self.assertTrue(current['ok'], current['error'])
        self.assertEqual(current['effect'], 'NONE')
        self.assertEqual(current['body']['answers'], [])
        self.assertTrue(current['body']['attempt']['writable'])
        self.assertFalse(current['body']['attempt']['result_available'])
        first = call(owner, 'attempt.items', page)
        self.assertTrue(first['ok'], first['error'])
        self.assertEqual(first['effect'], 'NONE')
        self.assertEqual(first['body']['next_after_position'], 5)
        self.assertEqual(set(first['body']['items'][0]), {'position', 'topic_name', 'difficulty', 'prompt', 'options'})
        following = call(owner, 'attempt.items', {**page, 'after_position': first['body']['next_after_position']})
        self.assertEqual([item['position'] for item in following['body']['items']], list(range(6, 11)))
        self.assertEqual(call(owner, 'attempt.items', {**page, 'limit': 6})['error']['code'], 'INVALID_ARGUMENT')

        saved = call(owner, 'answer.save', choice, operation)
        self.assertTrue(saved['ok'], saved['error'])
        self.assertEqual((saved['effect'], saved['replayed'], saved['body']['revision']), ('APPLIED', False, 1))
        receipt = call(owner, 'operation.get', {'operation_id': operation})
        self.assertEqual(receipt['body']['receipt'], {'type': 'answer.save', 'body': saved['body']})
        replay = call(owner, 'answer.save', choice, operation)
        self.assertEqual((replay['effect'], replay['replayed'], replay['body']), ('APPLIED', True, saved['body']))
        rejected = call(owner, 'answer.save', {**choice, 'selected_option': 'C'}, secrets.token_hex(16))
        self.assertEqual((rejected['effect'], rejected['error']['code'], rejected['error']['details']),
                         ('NONE', 'REVISION_CONFLICT', {'current_revision': 1}))
        refreshed = call(owner, 'attempt.get', metadata)
        self.assertEqual(refreshed['body']['answers'], [{k: v for k, v in saved['body'].items() if k != 'attempt_id'}])
        self.assertEqual(call(owner, 'attempt.submit', {'attempt_id': 'invalid'}, submit_operation)['error']['code'],
                         'INVALID_ARGUMENT')
        self.assertEqual(call(owner, 'attempt.submit', metadata, operation)['error']['code'], 'OPERATION_CONFLICT')
        with sqlite3.connect(self.db) as db:
            db.execute("""CREATE TRIGGER fail_submit_receipt BEFORE INSERT ON operations
                WHEN NEW.operation_type = 'attempt.submit' BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END""")
        failed = call(owner, 'attempt.submit', metadata, submit_operation)
        self.assertEqual((failed['effect'], failed['error']['code']), ('NONE', 'DATABASE_ERROR'))
        self.assertTrue(call(owner, 'attempt.get', metadata)['body']['attempt']['writable'])
        self.assertEqual(call(owner, 'operation.get', {'operation_id': submit_operation})['body'],
                         {'found': False, 'receipt': None})
        self.assertEqual(finalized_events, [])
        with sqlite3.connect(self.db) as db:
            db.execute('DROP TRIGGER fail_submit_receipt')
        submitted = call(owner, 'attempt.submit', metadata, submit_operation)
        self.assertTrue(submitted['ok'], submitted['error'])
        self.assertEqual((submitted['effect'], submitted['replayed']), ('APPLIED', False))
        ack = submitted['body']
        self.assertEqual(ack, {**metadata, 'state': 'FINALIZED', 'finalize_reason': 'EARLY_SUBMIT',
                              'finalized_at': ack['finalized_at']})
        # ACK chỉ đi ra sau commit; đúng một câu đã lưu, 11 câu bỏ trống không được tính đúng.
        with sqlite3.connect(f'{self.db.as_uri()}?mode=ro', uri=True) as db:
            self.assertEqual(db.execute('SELECT correct_count FROM attempts WHERE id=1').fetchone(), (1,))
        receipt = call(owner, 'operation.get', {'operation_id': submit_operation})
        self.assertEqual(receipt['body']['receipt'], {'type': 'attempt.submit', 'body': ack})
        replay = call(owner, 'attempt.submit', metadata, submit_operation)
        self.assertEqual((replay['effect'], replay['replayed'], replay['body']), ('APPLIED', True, ack))
        duplicate = call(owner, 'attempt.submit', metadata, secrets.token_hex(16))
        self.assertEqual((duplicate['effect'], duplicate['replayed'], duplicate['body']), ('APPLIED', False, ack))
        final = call(owner, 'attempt.get', metadata)['body']['attempt']
        self.assertFalse(final['writable'])
        self.assertFalse(final['result_available'])
        self.assertEqual(call(owner, 'result.get', metadata)['error']['code'], 'RESULTS_NOT_RELEASED')
        self.assertEqual(call(owner, 'answer.save', {**choice, 'expected_revision': 1},
                              secrets.token_hex(16))['error']['code'], 'ATTEMPT_FINALIZED')
        self.assertEqual(call(outsider, 'operation.get', {'operation_id': submit_operation})['body'],
                         {'found': False, 'receipt': None})
        self.assertEqual(finalized_events, [(owner, {**metadata, 'reason': 'FINALIZED'})])
        server.send_signal(signal.SIGTERM)
        self.assert_exit(server, 0)

    def test_real_tcp_room_core_receipt_and_presence(self):
        """Room qua auth/C/BP/SQLite thật; dữ liệu F được seed offline trước khi listen."""
        seeded = subprocess.run([BINARY, '--seed', 'F', '--config', str(self.path)],
                                input='private-fixture-admin\nprivate-fixture-user\n', text=True,
                                capture_output=True, timeout=30)
        self.assertEqual(seeded.returncode, 0, seeded.stderr)
        server = subprocess.Popen([BINARY, '--config', str(self.path)],
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.children.append(server)
        index = 0
        events = []

        def call(sock, kind, body, operation=None):
            nonlocal index
            index += 1
            request_id = f'{index:032x}'
            sock.sendall(frame({'v': 1, 'kind': 'request', 'request_id': request_id,
                                'type': kind, 'operation_id': operation, 'body': body}))
            while True:
                reply = receive(sock)
                if reply['kind'] == 'event':
                    self.assertEqual(reply['type'], 'room.changed')
                    events.append(reply)
                    continue
                self.assertEqual(reply['request_id'], request_id)
                return reply

        def connect():
            try:
                sock = socket.create_connection(('127.0.0.1', self.port), timeout=0.2)
                sock.settimeout(3)
                return sock
            except OSError:
                return None

        def hello():
            sock = wait_for(connect)
            self.sockets.append(sock)
            self.assertTrue(call(sock, 'sys.hello', {'client_name': 'room-test', 'client_version': '1'})['ok'])
            return sock

        host = hello()
        user = hello()
        outsider = hello()
        admin = hello()
        room_config = {'topic_id': None, 'easy_count': 1, 'medium_count': 1, 'hard_count': 1, 'duration_seconds': 900}
        create_body = {'name': 'Phòng LAN', 'config': room_config}
        self.assertEqual(call(host, 'room.create', create_body, f'{101:032x}')['error']['code'], 'AUTH_REQUIRED')
        self.assertTrue(call(host, 'auth.register', dict(username='room_host', display_name='Chủ phòng test',
                                                       password='private-fixture-user'))['ok'])
        self.assertTrue(call(host, 'auth.login', {'username': 'room_host', 'password': 'private-fixture-user'})['ok'])
        logged = call(user, 'auth.login', {'username': 'seed_user_01', 'password': 'private-fixture-user'})
        self.assertTrue(logged['ok'])
        self.assertTrue(call(outsider, 'auth.login', {'username': 'seed_user_02', 'password': 'private-fixture-user'})['ok'])
        self.assertTrue(call(admin, 'auth.login', {'username': 'seed_admin', 'password': 'private-fixture-admin'})['ok'])
        created = call(host, 'room.create', create_body, f'{101:032x}')
        self.assertTrue(created['ok'])
        self.assertEqual(created['effect'], 'APPLIED')
        room = {'room_id': created['body']['room_id']}
        self.assertTrue(call(host, 'room.create', create_body, f'{101:032x}')['replayed'])
        # Cùng server/phiên phải giữ cả bank và room sau khi ghép hai dispatcher.
        catalog = {'after_id': None}
        self.assertEqual(call(user, 'catalog.list', catalog)['body']['all_available']['easy'], 4)
        question = {'topic_id': '1', 'difficulty': 'EASY', 'prompt': 'Câu kiểm tích hợp',
                    'options': {'A': 'a', 'B': 'b', 'C': 'c', 'D': 'd'}, 'correct_option': 'A', 'active': True}
        self.assertEqual(call(user, 'admin.question.create', question, f'{201:032x}')['error']['code'], 'FORBIDDEN')
        bank_created = call(admin, 'admin.question.create', question, f'{201:032x}')
        self.assertTrue(bank_created['ok'], bank_created['error'])
        self.assertEqual(call(user, 'catalog.list', catalog)['body']['all_available']['easy'], 5)
        self.assertTrue(call(admin, 'admin.question.create', question, f'{201:032x}')['replayed'])
        bank_receipt = call(admin, 'operation.get', {'operation_id': f'{201:032x}'})['body']['receipt']
        self.assertEqual(bank_receipt, {'type': 'admin.question.create', 'body': bank_created['body']})
        self.assertEqual(call(user, 'operation.get', {'operation_id': f'{201:032x}'})['body'],
                         {'found': False, 'receipt': None})
        # D08: cùng operation_id không cho phép vượt vai trò hoặc đọc receipt của user khác.
        self.assertEqual(call(user, 'admin.question.create', question, f'{101:032x}')['error']['code'],
                         'FORBIDDEN')
        self.assertEqual(call(admin, 'room.create', create_body, f'{201:032x}')['error']['code'],
                         'FORBIDDEN')
        self.assertEqual(call(host, 'operation.get', {'operation_id': f'{101:032x}'})['body']['receipt']['type'],
                         'room.create')
        self.assertTrue(call(user, 'room.join', room, f'{102:032x}')['ok'])
        view = call(host, 'room.get', room)['body']
        self.assertEqual(len(view['members']), 2)
        self.assertTrue(all(member['connected'] for member in view['members']))
        self.assertEqual(call(outsider, 'room.get', room)['error']['code'], 'FORBIDDEN')
        changed = {**room, 'expected_config_version': 1, 'name': 'Đã đổi', 'config': room_config}
        self.assertEqual(call(user, 'room.configure', changed, f'{103:032x}')['error']['code'], 'FORBIDDEN')
        self.assertEqual(call(host, 'room.configure', changed, f'{104:032x}')['body']['config_version'], 2)
        self.assertEqual(call(host, 'room.configure', changed, f'{105:032x}')['error']['code'], 'VERSION_CONFLICT')
        self.assertEqual(call(host, 'room.leave', room, f'{106:032x}')['error']['code'], 'OWNER_CANNOT_LEAVE')
        user.close()

        def offline():
            reply = call(host, 'room.get', room)
            self.assertTrue(reply['ok'], reply['error'])
            snapshot = reply['body']
            member = next(item for item in snapshot['members'] if item['user']['user_id'] == logged['body']['user']['user_id'])
            return snapshot if not member['connected'] else None

        disconnected = wait_for(offline)
        self.assertEqual(disconnected['room']['member_count'], 2)
        resumed = hello()
        self.assertTrue(call(resumed, 'auth.resume', {'resume_token': logged['body']['resume_token']})['ok'])
        members = call(host, 'room.get', room)['body']['members']
        self.assertTrue(next(item for item in members if item['user']['user_id'] == logged['body']['user']['user_id'])['connected'])
        self.assertEqual(call(resumed, 'state.get', {})['body']['activity']['room_id'], room['room_id'])
        self.assertTrue(call(resumed, 'room.leave', room, f'{107:032x}')['ok'])
        receipt = call(resumed, 'operation.get', {'operation_id': f'{107:032x}'})
        self.assertEqual(receipt['body']['receipt']['body'], {**room, 'left': True})
        self.assertEqual(call(resumed, 'state.get', {})['body']['activity']['kind'], 'NONE')
        self.assertTrue(call(resumed, 'room.join', room, f'{108:032x}')['ok'])
        listed = call(outsider, 'room.list', {'state': None, 'after_id': None})['body']
        self.assertEqual(len(listed['items']), 1)
        self.assertNotIn('members', listed['items'][0])
        self.assertTrue(any(event['body']['reason'] == 'MEMBERSHIP' for event in events))
        self.assertTrue(any(event['body']['reason'] == 'CONFIG' for event in events))
        self.assertTrue(any(event['body']['reason'] == 'PRESENCE' for event in events))
        self.assertNotIn('password_hash', json.dumps(view))
        self.assertNotIn('correct_option', json.dumps(view))
        # Sau reconnect/leave/configure, ngân hàng vẫn phục vụ trên đúng server đó.
        question_update = dict(question, question_id=bank_created['body']['question_id'], expected_version=1, active=False)
        self.assertTrue(call(admin, 'admin.question.update', question_update, f'{202:032x}')['ok'])
        self.assertEqual(call(resumed, 'catalog.list', catalog)['body']['all_available']['easy'], 4)
        self.assertTrue(call(host, 'room.create', create_body, f'{101:032x}')['replayed'])
        # Cancel qua auth/C/BP thật; chỉ USER chủ phòng được điều khiển phòng.
        self.assertEqual(call(resumed, 'room.cancel', room, f'{301:032x}')['error']['code'], 'FORBIDDEN')
        cancelled = call(host, 'room.cancel', room, f'{302:032x}')
        self.assertTrue(cancelled['ok'], cancelled['error'])
        self.assertEqual(cancelled['body']['cancel_reason'], 'HOST_CANCEL')
        self.assertEqual(cancelled['effect'], 'APPLIED')
        self.assertEqual(call(host, 'room.get', room)['body']['room']['state'], 'CANCELLED')
        self.assertEqual(len(call(resumed, 'room.get', room)['body']['members']), 2)
        self.assertEqual(call(resumed, 'state.get', {})['body']['activity']['kind'], 'NONE')
        self.assertEqual(call(host, 'state.get', {})['body']['activity']['kind'], 'NONE')
        self.assertTrue(call(host, 'room.cancel', room, f'{302:032x}')['replayed'])
        self.assertEqual(call(host, 'operation.get', {'operation_id': f'{302:032x}'})['body']['receipt'],
                         {'type': 'room.cancel', 'body': cancelled['body']})
        self.assertEqual(call(host, 'room.cancel', room, f'{303:032x}')['body'], cancelled['body'])
        self.assertEqual(call(resumed, 'room.join', room, f'{304:032x}')['error']['code'], 'ROOM_CANCELLED')
        self.assertTrue(any(event['body']['reason'] == 'CANCELLED' for event in events))
        with sqlite3.connect(f'{self.db.as_uri()}?mode=ro', uri=True) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM attempts').fetchone()[0], 0)
            self.assertEqual(db.execute('SELECT count(*) FROM user_activity').fetchone()[0], 0)
        server.send_signal(signal.SIGTERM)
        self.assert_exit(server, 0)

    def test_real_tcp_room_start_offline_roster_and_owned_attempts(self):
        """Start nguyên tử qua C/BP/auth thật; member offline resume lấy đúng bài đã gán."""
        admin_password, user_password = secrets.token_urlsafe(18), secrets.token_urlsafe(18)
        seeded = subprocess.run([BINARY, '--seed', 'F', '--config', str(self.path)],
                                input=f'{admin_password}\n{user_password}\n', text=True,
                                capture_output=True, timeout=30)
        self.assertEqual(seeded.returncode, 0, 'temporary seed F failed')
        server = subprocess.Popen([BINARY, '--config', str(self.path)], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.children.append(server)
        index = 0
        events = []

        def call(sock, kind, body, operation=None):
            nonlocal index
            index += 1
            request_id = f'{index:032x}'
            sock.sendall(frame({'v': 1, 'kind': 'request', 'request_id': request_id,
                                'type': kind, 'operation_id': operation, 'body': body}))
            while True:
                reply = receive(sock)
                if reply['kind'] == 'event':
                    events.append(reply)
                    continue
                self.assertEqual((reply['request_id'], reply['type'], reply['operation_id']),
                                 (request_id, kind, operation))
                return reply

        def connect():
            try:
                return socket.create_connection(('127.0.0.1', self.port), timeout=0.2)
            except OSError:
                return None

        def hello():
            sock = wait_for(connect)
            sock.settimeout(5)
            self.sockets.append(sock)
            self.assertTrue(call(sock, 'sys.hello', {'client_name': 'start-test', 'client_version': '1'})['ok'])
            return sock

        host, user, outsider = hello(), hello(), hello()
        self.assertTrue(call(host, 'auth.login', {'username': 'seed_user_01', 'password': user_password})['ok'])
        logged = call(user, 'auth.login', {'username': 'seed_user_02', 'password': user_password})
        self.assertTrue(logged['ok'])
        self.assertTrue(call(outsider, 'auth.login', {'username': 'seed_admin', 'password': admin_password})['ok'])
        config = dict(topic_id=None, easy_count=2, medium_count=2, hard_count=2, duration_seconds=900)
        created = call(host, 'room.create', {'name': 'Thi TCP thật', 'config': config}, secrets.token_hex(16))
        self.assertTrue(created['ok'], created['error'])
        room = {'room_id': created['body']['room_id']}
        self.assertTrue(call(user, 'room.join', room, secrets.token_hex(16))['ok'])
        user.close()
        wait_for(lambda: not call(host, 'room.get', room)['body']['members'][1]['connected'])
        start = {**room, 'expected_config_version': 1}
        operation = secrets.token_hex(16)
        self.assertEqual(call(outsider, 'room.start', start, operation)['error']['code'], 'FORBIDDEN')
        self.assertEqual(call(host, 'room.start', {**start, 'expected_config_version': 0}, operation)['error']['code'],
                         'VERSION_CONFLICT')
        started = call(host, 'room.start', start, operation)
        self.assertTrue(started['ok'], started['error'])
        self.assertEqual(started['effect'], 'APPLIED')
        self.assertEqual(set(started['body']), {'room_id', 'state', 'started_at', 'deadline_at', 'my_attempt_id'})
        self.assertEqual(started['body']['deadline_at'] - started['body']['started_at'], 900000)
        self.assertTrue(call(host, 'room.start', start, operation)['replayed'])
        self.assertEqual(call(host, 'operation.get', {'operation_id': operation})['body']['receipt'],
                         {'type': 'room.start', 'body': started['body']})
        self.assertEqual(call(host, 'room.start', start, secrets.token_hex(16))['error']['code'], 'ROOM_NOT_WAITING')
        self.assertEqual(call(host, 'room.cancel', room, secrets.token_hex(16))['error']['code'], 'ROOM_NOT_WAITING')
        self.assertEqual(call(outsider, 'room.join', room, secrets.token_hex(16))['error']['code'], 'FORBIDDEN')
        self.assertTrue(any(event['type'] == 'room.changed' and event['body']['reason'] == 'STARTED' for event in events))

        resumed = hello()
        self.assertTrue(call(resumed, 'auth.resume', {'resume_token': logged['body']['resume_token']})['ok'])
        activity = call(resumed, 'state.get', {})['body']['activity']
        own_id = call(resumed, 'room.get', room)['body']['my_attempt_id']
        self.assertEqual(activity['attempt_id'], own_id)
        self.assertNotEqual(own_id, started['body']['my_attempt_id'])
        metadata = call(resumed, 'attempt.get', {'attempt_id': own_id})['body']['attempt']
        self.assertEqual(metadata['started_at'], started['body']['started_at'])
        self.assertEqual(metadata['deadline_at'], started['body']['deadline_at'])
        self.assertTrue(0 < metadata['remaining_ms'] <= 900000)
        self.assertEqual(call(host, 'attempt.get', {'attempt_id': own_id})['error']['code'], 'NOT_FOUND')
        page = call(resumed, 'attempt.items', {'attempt_id': own_id, 'after_position': 0, 'limit': 2})['body']
        self.assertEqual(len(page['items']), 2)
        self.assertTrue(page['has_more'])
        self.assertNotIn('correct_option', json.dumps([started, metadata, page, events]))
        saved = call(resumed, 'answer.save', dict(attempt_id=own_id, position=1,
                     selected_option='A', expected_revision=0), secrets.token_hex(16))
        self.assertTrue(saved['ok'], saved['error'])
        submitted = call(resumed, 'attempt.submit', {'attempt_id': own_id}, secrets.token_hex(16))
        self.assertTrue(submitted['ok'], submitted['error'])
        self.assertEqual(call(host, 'room.get', room)['body']['room']['state'], 'RUNNING')
        self.assertEqual(call(resumed, 'result.get', {'attempt_id': own_id})['error']['code'], 'RESULTS_NOT_RELEASED')
        self.assertEqual(call(resumed, 'state.get', {})['body']['activity']['kind'], 'ROOM')
        with sqlite3.connect(f'{self.db.as_uri()}?mode=ro', uri=True) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM attempts').fetchone()[0], 2)
            self.assertEqual(db.execute('SELECT count(*) FROM attempt_items').fetchone()[0], 12)
            self.assertEqual(db.execute('SELECT count(*) FROM user_activity').fetchone()[0], 2)
            self.assertEqual(db.execute('SELECT count(DISTINCT started_at), count(DISTINCT deadline_at) FROM attempts')
                             .fetchone(), (1, 1))
        self.assertEqual(call(resumed, 'room.end', room, secrets.token_hex(16))['error']['code'], 'FORBIDDEN')
        end_operation = secrets.token_hex(16)
        ended = call(host, 'room.end', room, end_operation)
        self.assertTrue(ended['ok'], ended['error'])
        self.assertEqual(set(ended['body']), {'room_id', 'state', 'ended_at'})
        self.assertEqual(ended['body']['state'], 'ENDED')
        self.assertTrue(call(host, 'room.end', room, end_operation)['replayed'])
        self.assertEqual(call(host, 'room.end', room, secrets.token_hex(16))['body'], ended['body'])
        self.assertEqual(call(host, 'operation.get', {'operation_id': end_operation})['body']['receipt'],
                         {'type': 'room.end', 'body': ended['body']})
        self.assertEqual(call(host, 'state.get', {})['body']['activity']['kind'], 'NONE')
        self.assertEqual(call(resumed, 'state.get', {})['body']['activity']['kind'], 'NONE')
        result = call(resumed, 'result.get', {'attempt_id': own_id})
        self.assertTrue(result['ok'], result['error'])
        self.assertEqual(result['body']['result']['finalize_reason'], 'EARLY_SUBMIT')
        self.assertEqual(result['body']['result']['finalized_at'], submitted['body']['finalized_at'])
        self.assertEqual(len(call(host, 'room.results', room)['body']['items']), 2)
        self.assertEqual(call(resumed, 'room.results', room)['error']['code'], 'FORBIDDEN')
        self.assertTrue(any(event['type'] == 'room.changed' and event['body']['reason'] == 'ENDED' for event in events))
        self.assertNotIn('correct_option', json.dumps([ended, result, events]))
        with sqlite3.connect(f'{self.db.as_uri()}?mode=ro', uri=True) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM user_activity').fetchone()[0], 0)
            self.assertEqual(db.execute('SELECT finalize_reason FROM attempts ORDER BY user_id').fetchall(),
                             [('HOST_END',), ('EARLY_SUBMIT',)])
        server.send_signal(signal.SIGTERM)
        self.assert_exit(server, 0)

    def test_real_tcp_exam_deadline_with_every_client_offline(self):
        """Thi 60 giây thật, mọi client đóng; idle dispatcher tự chốt trước khi có resume/query."""
        admin_password, user_password = secrets.token_urlsafe(18), secrets.token_urlsafe(18)
        seeded = subprocess.run([BINARY, '--seed', 'F', '--config', str(self.path)],
                                input=f'{admin_password}\n{user_password}\n', text=True,
                                capture_output=True, timeout=30)
        self.assertEqual(seeded.returncode, 0, 'temporary seed F failed')
        server = subprocess.Popen([BINARY, '--config', str(self.path)], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.children.append(server)
        index = 0

        def call(sock, kind, body, operation=None):
            nonlocal index
            index += 1
            request_id = f'{index:032x}'
            sock.sendall(frame({'v': 1, 'kind': 'request', 'request_id': request_id,
                                'type': kind, 'operation_id': operation, 'body': body}))
            while True:
                reply = receive(sock)
                if reply['kind'] == 'event':
                    continue
                self.assertEqual(reply['request_id'], request_id)
                return reply

        def connect():
            try:
                return socket.create_connection(('127.0.0.1', self.port), timeout=0.2)
            except OSError:
                return None

        def login(username, token=None):
            sock = wait_for(connect)
            sock.settimeout(5)
            self.sockets.append(sock)
            self.assertTrue(call(sock, 'sys.hello', {'client_name': 'deadline-test', 'client_version': '1'})['ok'])
            if token is None:
                logged = call(sock, 'auth.login', {'username': username, 'password': user_password})
            else:
                logged = call(sock, 'auth.resume', {'resume_token': token})
            self.assertTrue(logged['ok'])
            return sock, logged['body']

        host, _ = login('seed_user_01')
        user, logged = login('seed_user_02')
        created = call(host, 'room.create', {'name': 'Idle deadline', 'config': dict(
            topic_id=None, easy_count=1, medium_count=1, hard_count=1, duration_seconds=60)}, secrets.token_hex(16))
        self.assertTrue(created['ok'], created['error'])
        room = {'room_id': created['body']['room_id']}
        self.assertTrue(call(user, 'room.join', room, secrets.token_hex(16))['ok'])
        started = call(host, 'room.start', {**room, 'expected_config_version': 1}, secrets.token_hex(16))
        self.assertTrue(started['ok'], started['error'])
        own_id = call(user, 'room.get', room)['body']['my_attempt_id']
        answer = dict(attempt_id=own_id, position=1, selected_option='A', expected_revision=0)
        answer_operation = secrets.token_hex(16)
        self.assertTrue(call(user, 'answer.save', answer, answer_operation)['ok'])
        host.close()
        user.close()

        def ended_offline():
            self.assertIsNone(server.poll(), 'server must stay alive while all users are offline')
            with sqlite3.connect(f'{self.db.as_uri()}?mode=ro', uri=True) as db:
                state = db.execute('SELECT state FROM rooms WHERE id = ?', (room['room_id'],)).fetchone()[0]
                if state == 'ENDED':
                    self.assertEqual(db.execute('SELECT count(*) FROM user_activity').fetchone()[0], 0)
                    self.assertEqual(db.execute('SELECT state, finalize_reason FROM attempts').fetchall(),
                                     [('FINALIZED', 'TIME_EXPIRED'), ('FINALIZED', 'TIME_EXPIRED')])
                    return True
            time.sleep(0.1)
            return False

        wait_for(ended_offline, timeout=70)
        resumed, _ = login('seed_user_02', logged['resume_token'])
        self.assertEqual(call(resumed, 'state.get', {})['body']['activity']['kind'], 'NONE')
        metadata = call(resumed, 'attempt.get', {'attempt_id': own_id})['body']['attempt']
        self.assertFalse(metadata['writable'])
        self.assertTrue(metadata['result_available'])
        self.assertEqual(metadata['remaining_ms'], 0)
        self.assertTrue(call(resumed, 'answer.save', answer, answer_operation)['replayed'])
        self.assertEqual(call(resumed, 'answer.save', {**answer, 'expected_revision': 1}, secrets.token_hex(16))
                         ['error']['code'], 'DEADLINE_EXCEEDED')
        self.assertEqual(call(resumed, 'attempt.submit', {'attempt_id': own_id}, secrets.token_hex(16))
                         ['error']['code'], 'DEADLINE_EXCEEDED')
        result = call(resumed, 'result.get', {'attempt_id': own_id})
        self.assertTrue(result['ok'], result['error'])
        self.assertEqual(result['body']['result']['finalize_reason'], 'TIME_EXPIRED')
        self.assertNotIn('correct_option', json.dumps(result))
        server.send_signal(signal.SIGTERM)
        self.assert_exit(server, 0)

    def test_waiting_startup_expiry_and_idle_timer_with_real_entry(self):
        """Hạn UTC đã lưu: phòng cũ hủy trước ready, phòng còn hạn tự hủy khi không có client."""
        first = self.spawn_node()
        self.initialize(first)
        self.send(first, {'bridge_v': 1, 'kind': 'shutdown'})
        self.assertEqual(self.read_bp(first)['kind'], 'stopped')
        self.assert_exit(first, 0)
        self.locks[-1].close()
        # Dựng dữ liệu offline trong DB tạm, không rút ngắn timeout sản phẩm 1800 giây.
        now = int(time.time() * 1000)
        with sqlite3.connect(self.db) as db:
            for user in (1, 2):
                db.execute('''INSERT INTO users(id,username_key,display_name,password_hash,created_at)
                              VALUES (?, ?, 'Fixture', 'fixture', 1)''', (user, f'user_{user}'))
                expiry = now - 1
                if user == 2:
                    expiry = now + 2500
                db.execute('''INSERT INTO rooms(id,owner_id,name,easy_count,medium_count,hard_count,
                              duration_seconds,created_at,waiting_expires_at)
                              VALUES (?, ?, 'Waiting', 1, 0, 0, 60, ?, ?)''',
                           (user, user, expiry - 1800000, expiry))
                db.execute('INSERT INTO room_members VALUES (?, ?, ?)', (user, user, expiry - 1800000))
                db.execute('INSERT INTO user_activity(user_id, room_id) VALUES (?, ?)', (user, user))
        second = self.spawn_node()
        self.initialize(second)
        with sqlite3.connect(f'{self.db.as_uri()}?mode=ro', uri=True) as db:
            self.assertEqual(db.execute('SELECT state,cancel_reason FROM rooms WHERE id=1').fetchone(),
                             ('CANCELLED', 'WAIT_TIMEOUT'))
            self.assertEqual(db.execute('SELECT state FROM rooms WHERE id=2').fetchone()[0], 'WAITING')
            # Không gửi request sau ready: timer phải đánh thức dispatcher idle.
            expired = wait_for(lambda: db.execute("SELECT state='CANCELLED' FROM rooms WHERE id=2").fetchone()[0],
                               timeout=5)
            self.assertTrue(expired)
            self.assertEqual(db.execute('SELECT count(*) FROM user_activity').fetchone()[0], 0)
            self.assertEqual(db.execute('SELECT count(*) FROM room_members').fetchone()[0], 2)
            self.assertEqual(db.execute('SELECT count(*) FROM attempts').fetchone()[0], 0)
            self.assertEqual(db.execute('SELECT count(*) FROM operations').fetchone()[0], 0)
        self.send(second, {'bridge_v': 1, 'kind': 'shutdown'})
        self.assertEqual(self.read_bp(second)['kind'], 'stopped')
        self.assert_exit(second, 0)

    def test_waiting_startup_database_failure_never_ready(self):
        """Bảo trì phòng chờ lỗi phải rollback và không phát ready thành công giả."""
        first = self.spawn_node()
        self.initialize(first)
        self.send(first, {'bridge_v': 1, 'kind': 'shutdown'})
        self.read_bp(first)
        self.assert_exit(first, 0)
        self.locks[-1].close()
        with sqlite3.connect(self.db) as db:
            db.executescript('''INSERT INTO users(id,username_key,display_name,password_hash,created_at)
                VALUES (1,'fixture','Fixture','fixture',1);
                INSERT INTO rooms(id,owner_id,name,easy_count,medium_count,hard_count,duration_seconds,
                                  created_at,waiting_expires_at)
                VALUES (1,1,'Waiting',1,0,0,60,1,1800001);
                INSERT INTO room_members VALUES (1,1,1);
                INSERT INTO user_activity(user_id,room_id) VALUES (1,1);
                CREATE TRIGGER fixture_fail BEFORE DELETE ON user_activity
                BEGIN SELECT RAISE(ABORT,'fixture'); END;''')
        second = self.spawn_node()
        self.send(second, {'bridge_v': 1, 'kind': 'init', 'server_config_path': str(self.path)})
        self.assert_exit(second, 1)
        with sqlite3.connect(f'{self.db.as_uri()}?mode=ro', uri=True) as db:
            self.assertEqual(db.execute('SELECT state FROM rooms').fetchone()[0], 'WAITING')
            self.assertEqual(db.execute('SELECT count(*) FROM user_activity').fetchone()[0], 1)

    def test_real_c_client_ipc_auth_does_not_expose_token_and_accepts_terminal_ack(self):
        """Client C thật kiểm DTO/effect, lọc token và đưa kết quả ra IPC của Electron."""
        server = subprocess.Popen([BINARY, '--config', str(self.path)],
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.children.append(server)

        def listening():
            try:
                with socket.create_connection(('127.0.0.1', self.port), timeout=0.2):
                    return True
            except OSError:
                return False

        wait_for(listening)
        client_config = self.directory / 'client.json'
        client_config.write_text(json.dumps({'server_host': '127.0.0.1', 'server_port': self.port}))
        client = subprocess.Popen([str(Path(BINARY).with_name('exam-client')), '--config', str(client_config)],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.children.append(client)
        ready = self.read_bp(client)
        self.assertEqual(ready['type'], 'local.ready')
        index = 0

        def call(kind, body):
            nonlocal index
            index += 1
            self.send(client, {'v': 1, 'kind': 'request', 'request_id': f'{index:032x}',
                               'type': kind, 'operation_id': None, 'body': body})
            while True:
                response = self.read_bp(client)
                self.assertNotIn('resume_token', json.dumps(response))
                if response['kind'] == 'response':
                    self.assertEqual(response['request_id'], f'{index:032x}')
                    return response

        self.assertTrue(call('local.connect', {'host': '127.0.0.1', 'port': self.port})['ok'])
        registered = call('auth.register', {'username': 'ipc_user', 'display_name': 'Thí sinh',
                                            'password': 'private-fixture-value'})
        self.assertTrue(registered['ok'])
        self.assertEqual(call('auth.login', {'username': 'ipc_user', 'password': 'wrong-fixture-value'})['error']['code'],
                         'INVALID_CREDENTIALS')
        self.assertTrue(call('auth.login', {'username': 'ipc_user', 'password': 'private-fixture-value'})['ok'])
        self.assertEqual(call('state.get', {})['body']['user']['username'], 'ipc_user')
        self.assertEqual(call('room.list', {'state': None, 'after_id': None})['body'],
                         {'items': [], 'has_more': False, 'next_after': None})
        self.assertEqual(call('auth.logout', {})['body']['logged_out'], True)
        self.assertTrue(call('local.shutdown', {})['ok'])
        out, err = client.communicate(timeout=5)
        self.assertEqual(client.returncode, 0, err.decode())
        self.assertNotIn(b'private-fixture-value', err)
        self.assertEqual(out, b'')
        server.send_signal(signal.SIGTERM)
        self.assert_exit(server, 0)

        client_rows = [json.loads(line) for line in err.decode().splitlines()]
        server_text = (self.directory / 'log' / 'exam.log').read_text()
        server_rows = [json.loads(line) for line in server_text.splitlines()]
        for secret in ['private-fixture-value', 'wrong-fixture-value', 'resume_token', 'password_hash']:
            self.assertNotIn(secret, err.decode())
            self.assertNotIn(secret, server_text)
        queued = [row for row in client_rows if row['event'] == 'request_queued']
        self.assertTrue(queued)
        for row in queued:
            request_id = row['request_id']
            received = [item for item in server_rows if item.get('request_id') == request_id
                        and item['event'] == 'request_received']
            responses = [item for item in server_rows if item.get('request_id') == request_id
                         and item['event'] == 'response_queued']
            client_received = [item for item in client_rows if item.get('request_id') == request_id
                               and item['event'] == 'response_received']
            self.assertEqual(len(received), 1, row)
            self.assertEqual(len(responses), 1, row)
            self.assertEqual(len(client_received), 1, row)
            self.assertEqual(responses[0]['ok'], client_received[0]['ok'])
            self.assertEqual(received[0]['type'], row['type'])
        failed = [row for row in server_rows if row.get('error_code') == 'INVALID_CREDENTIALS']
        self.assertTrue(failed)
        self.assertTrue(all(row['severity'] == 'WARN' and row['ok'] is False for row in failed))
        self.assertTrue(any(row['event'] == 'request_finished' and row.get('ok') is True for row in server_rows))
        self.assertTrue(any(row['event'] == 'transport_opened' for row in server_rows))
        self.assertTrue(any(row['event'] == 'transport_closed' for row in server_rows))

    def test_real_c_client_reconnect_preserves_exam_and_fences_sessions(self):
        """C tự reconnect qua relay TCP thử nghiệm; auth/room/bài/deadline dùng server và DB thật."""
        admin_password, user_password = secrets.token_urlsafe(18), secrets.token_urlsafe(18)
        seeded = subprocess.run([BINARY, '--seed', 'F', '--config', str(self.path)],
                                input=f'{admin_password}\n{user_password}\n', text=True,
                                capture_output=True, timeout=30)
        self.assertEqual(seeded.returncode, 0, 'temporary seed F failed')

        def start_server():
            server = subprocess.Popen([BINARY, '--config', str(self.path)],
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            self.children.append(server)
            return server

        def connect():
            try:
                sock = socket.create_connection(('127.0.0.1', self.port), timeout=0.2)
                sock.settimeout(5)
                return sock
            except OSError:
                return None

        index = 0

        def tcp_call(sock, kind, body, operation=None):
            nonlocal index
            index += 1
            request_id = f'{index:032x}'
            sock.sendall(frame(dict(v=1, kind='request', request_id=request_id, type=kind,
                                    operation_id=operation, body=body)))
            while True:
                reply = receive(sock)
                if reply['kind'] == 'response':
                    self.assertEqual(reply['request_id'], request_id)
                    return reply

        def tcp_login(username):
            sock = wait_for(connect)
            self.sockets.append(sock)
            self.assertTrue(tcp_call(sock, 'sys.hello', {'client_name': 'reconnect-test', 'client_version': '1'})['ok'])
            self.assertTrue(tcp_call(sock, 'auth.login', {'username': username, 'password': user_password})['ok'])
            return sock

        server = start_server()
        host = tcp_login('seed_user_01')
        # Relay chỉ chuyển byte và ngắt một TCP theo lệnh test; không giả hello/auth/DB.
        listener = socket.socket()
        listener.bind(('127.0.0.1', 0))
        listener.listen()
        listener.settimeout(0.05)
        stop, cut = threading.Event(), threading.Event()
        connections, relay_errors = [], []

        def relay():
            try:
                while not stop.is_set():
                    try:
                        downstream, _ = listener.accept()
                    except socket.timeout:
                        continue
                    try:
                        with downstream, socket.create_connection(('127.0.0.1', self.port), timeout=1) as upstream:
                            connections.append(1)
                            while not stop.is_set():
                                if cut.is_set():
                                    cut.clear()
                                    break
                                ready, _, _ = select.select([downstream, upstream], [], [], 0.02)
                                ended = False
                                for source in ready:
                                    data = source.recv(65536)
                                    if not data:
                                        ended = True
                                        break
                                    target = downstream
                                    if source is downstream:
                                        target = upstream
                                    target.sendall(data)
                                if ended:
                                    break
                    except (ConnectionError, socket.timeout):
                        downstream.close()
                        continue
            except OSError as error:
                if not stop.is_set():
                    relay_errors.append(type(error).__name__)

        worker = threading.Thread(target=relay, daemon=True)
        worker.start()

        def stop_relay():
            stop.set()
            worker.join(timeout=3)
            listener.close()

        self.addCleanup(stop_relay)
        client_config = self.directory / 'client.json'
        client_config.write_text(json.dumps({'server_host': '127.0.0.1',
                                             'server_port': listener.getsockname()[1]}))
        client = subprocess.Popen([str(Path(BINARY).with_name('exam-client')), '--config', str(client_config)],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.children.append(client)

        def read_ipc():
            row = self.read_bp(client)
            self.assertNotIn('resume_token', json.dumps(row))
            self.assertNotIn(user_password, json.dumps(row))
            return row

        self.assertEqual(read_ipc()['type'], 'local.ready')

        def ipc_call(kind, body, operation=None):
            nonlocal index
            index += 1
            request_id = f'{index:032x}'
            self.send(client, dict(v=1, kind='request', request_id=request_id, type=kind,
                                   operation_id=operation, body=body))
            while True:
                reply = read_ipc()
                if reply['kind'] == 'response':
                    self.assertEqual(reply['request_id'], request_id)
                    return reply

        def auth_event(reason):
            while True:
                row = read_ipc()
                if row['type'] == 'local.auth_changed' and row['body']['reason'] == reason:
                    return row['body']

        self.assertTrue(ipc_call('local.connect', {'host': '127.0.0.1',
                                                 'port': listener.getsockname()[1]})['ok'])
        self.assertTrue(ipc_call('auth.login', {'username': 'seed_user_02', 'password': user_password})['ok'])
        config = dict(topic_id=None, easy_count=1, medium_count=1, hard_count=1, duration_seconds=900)
        created = tcp_call(host, 'room.create', {'name': 'Reconnect C thật', 'config': config}, secrets.token_hex(16))
        self.assertTrue(created['ok'], created['error'])
        room = {'room_id': created['body']['room_id']}
        self.assertTrue(ipc_call('room.join', room, secrets.token_hex(16))['ok'])
        self.assertTrue(tcp_call(host, 'room.start', {**room, 'expected_config_version': 1}, secrets.token_hex(16))['ok'])
        activity = ipc_call('state.get', {})['body']['activity']
        own = {'attempt_id': activity['attempt_id']}
        before = ipc_call('attempt.get', own)['body']
        items = ipc_call('attempt.items', {**own, 'after_position': 0})['body']
        saved = ipc_call('answer.save', {**own, 'position': 1, 'selected_option': 'A',
                                        'expected_revision': 0}, secrets.token_hex(16))
        self.assertTrue(saved['ok'], saved['error'])
        cut.set()
        resumed = auth_event('RESUME')
        self.assertEqual(resumed['user']['username'], 'seed_user_02')
        self.assertEqual(ipc_call('state.get', {})['body']['activity'], activity)
        after = ipc_call('attempt.get', own)['body']
        self.assertEqual(after['attempt']['attempt_id'], before['attempt']['attempt_id'])
        self.assertEqual(after['attempt']['deadline_at'], before['attempt']['deadline_at'])
        self.assertLessEqual(after['attempt']['remaining_ms'], before['attempt']['remaining_ms'])
        self.assertEqual(after['answers'], [{key: saved['body'][key] for key in
                                          ('position', 'selected_option', 'revision', 'saved_at')}])
        self.assertEqual(ipc_call('attempt.items', {**own, 'after_position': 0})['body'], items)
        with sqlite3.connect(f'{self.db.as_uri()}?mode=ro', uri=True) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM attempts').fetchone()[0], 2)
            self.assertEqual(db.execute('SELECT count(*) FROM user_activity').fetchone()[0], 2)

        # Login máy khác thu hồi token; C chỉ thử resume rồi dừng, không giành lại phiên.
        replacement = tcp_login('seed_user_02')
        self.assertEqual(auth_event('REPLACED')['auth'], 'REAUTH_REQUIRED')
        count = len(connections)
        time.sleep(1.3)
        self.assertEqual(len(connections), count)
        self.assertEqual(tcp_call(replacement, 'state.get', {})['body']['activity'], activity)
        self.assertTrue(tcp_call(host, 'room.get', room)['body']['members'][1]['connected'])

        # Login chủ động lại, kết thúc phòng để tuân K07 rồi mới restart server.
        self.assertTrue(ipc_call('local.connect', {'host': '127.0.0.1',
                                                 'port': listener.getsockname()[1]})['ok'])
        self.assertTrue(ipc_call('auth.login', {'username': 'seed_user_02', 'password': user_password})['ok'])
        self.assertTrue(tcp_call(host, 'room.end', room, secrets.token_hex(16))['ok'])
        instance = ipc_call('local.status', {})['body']['server_instance_id']
        server.send_signal(signal.SIGTERM)
        self.assert_exit(server, 0)
        rows = [json.loads(line) for line in (self.directory / 'log/exam.log').read_text().splitlines()]
        self.assertTrue(all('username' not in row for row in rows if row.get('type') == 'sys.hello'))
        auth_results = [row for row in rows if row['event'] == 'request_finished' and row.get('ok')]
        self.assertTrue(any(row.get('type') == 'auth.login' and row.get('username') == 'seed_user_01'
                            for row in auth_results))
        self.assertTrue(any(row.get('type') == 'auth.resume' and row.get('username') == 'seed_user_02'
                            for row in auth_results))
        self.assertTrue(any(row.get('type') == 'attempt.get' and row.get('username') == 'seed_user_02'
                            for row in auth_results))
        server = start_server()
        self.assertEqual(auth_event('SERVER_CHANGED')['auth'], 'REAUTH_REQUIRED')
        status = ipc_call('local.status', {})['body']
        self.assertNotEqual(status['server_instance_id'], instance)
        self.assertEqual(status['auth'], 'REAUTH_REQUIRED')
        self.assertTrue(ipc_call('auth.login', {'username': 'seed_user_02', 'password': user_password})['ok'])
        self.assertTrue(ipc_call('auth.logout', {})['ok'])
        count = len(connections)
        time.sleep(1.3)
        self.assertEqual(len(connections), count, 'logout must stop auto reconnect')
        self.assertTrue(ipc_call('local.shutdown', {})['ok'])
        self.assert_exit(client, 0)
        server.send_signal(signal.SIGTERM)
        self.assert_exit(server, 0)
        self.assertFalse(relay_errors)

    def test_real_tcp_operation_lookup_after_lost_ack(self):
        """Tra receipt đã commit sau mất ACK, gồm lưu đáp án và nộp bài thật."""
        self.config['business_startup_timeout_ms'] = 5000
        self.write_config()
        admin_password, user_password = secrets.token_urlsafe(18), secrets.token_urlsafe(18)
        seeded = subprocess.run([BINARY, '--seed', 'F', '--config', str(self.path)],
                                input=f'{admin_password}\n{user_password}\n', text=True,
                                capture_output=True, timeout=15)
        self.assertEqual(seeded.returncode, 0, 'temporary seed F failed')
        index = 0

        def start():
            child = subprocess.Popen([BINARY, '--config', str(self.path)], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            self.children.append(child)
            return child

        def stop(child):
            child.send_signal(signal.SIGTERM)
            child.communicate(timeout=5)
            self.assertEqual(child.returncode, 0)

        def send(sock, kind, body, operation_id=None):
            nonlocal index
            index += 1
            request_id = f'{index:032x}'
            sock.sendall(frame(dict(v=1, kind='request', request_id=request_id, type=kind,
                                    operation_id=operation_id, body=body)))
            return request_id

        def call(sock, kind, body, operation_id=None):
            """Đọc response khớp request, bỏ qua event phòng/bài xen giữa."""
            request_id = send(sock, kind, body, operation_id)
            while True:
                reply = receive(sock)
                if reply['kind'] == 'response':
                    self.assertEqual((reply['request_id'], reply['type'], reply['operation_id']),
                                     (request_id, kind, operation_id))
                    return reply

        def lose_ack(sock, kind, body, operation_id):
            """Xác nhận commit bằng kết nối SQLite chỉ đọc rồi đóng TCP trước khi đọc ACK."""
            send(sock, kind, body, operation_id)
            with closing(sqlite3.connect(f'{self.db.as_uri()}?mode=ro', uri=True)) as db:
                receipt, = wait_for(lambda: db.execute(
                    'SELECT receipt FROM operations WHERE operation_id = ? AND operation_type = ?',
                    (operation_id, kind)).fetchone())
            sock.close()
            return json.loads(receipt)

        def connect():
            try:
                return socket.create_connection(('127.0.0.1', self.port), timeout=0.2)
            except OSError:
                return None

        def hello():
            sock = wait_for(connect, timeout=8)
            self.sockets.append(sock)
            sock.settimeout(5)
            self.assertTrue(call(sock, 'sys.hello', {'client_name': 'operation-test', 'client_version': '1'})['ok'])
            return sock

        operation = secrets.token_hex(16)
        lookup = {'operation_id': operation}
        child = start()
        admin = hello()
        self.assertEqual(call(admin, 'operation.get', lookup)['error']['code'], 'AUTH_REQUIRED')
        credentials = {'username': 'seed_admin', 'password': admin_password}
        logged_in = call(admin, 'auth.login', credentials)
        self.assertTrue(logged_in['ok'])
        token = logged_in['body']['resume_token']
        bank_receipt = lose_ack(admin, 'admin.question.create', dict(topic_id='1', difficulty='EASY', prompt='Câu hỏi test',
                                options=dict(A='a', B='b', C='c', D='d'), correct_option='D', active=True), operation)
        self.assertEqual(bank_receipt, {'question_id': '13', 'version': 1})

        owner = hello()
        self.assertTrue(call(owner, 'auth.resume', {'resume_token': token})['ok'])
        found = call(owner, 'operation.get', lookup)
        self.assertTrue(found['ok'], found['error'])
        self.assertEqual((found['effect'], found['replayed']), ('NONE', False))
        self.assertEqual(found['body'], {'found': True, 'receipt': {'type': 'admin.question.create',
                                                                  'body': {'question_id': '13', 'version': 1}}})
        missing = {'found': False, 'receipt': None}
        self.assertEqual(call(owner, 'operation.get', {'operation_id': '0' * 32})['body'], missing)
        self.assertEqual(call(owner, 'operation.get', {'operation_id': 'wrong'})['error']['code'], 'INVALID_ARGUMENT')
        other = hello()
        self.assertTrue(call(other, 'auth.login', {'username': 'seed_user_01', 'password': user_password})['ok'])
        self.assertEqual(call(other, 'operation.get', lookup)['body'], missing)
        stop(child)

        with sqlite3.connect(self.db) as db:
            db.execute("UPDATE users SET role='USER', auth_version=auth_version + 1 WHERE username_key='seed_admin'")
            db.execute('''INSERT INTO rooms (id, owner_id, name, topic_id, easy_count, medium_count, hard_count,
                       duration_seconds, created_at, waiting_expires_at)
                       VALUES (1, 2, 'Phòng test', 1, 4, 5, 3, 60, 1, 1800001)''')
            db.execute('''INSERT INTO attempts (id, user_id, kind, state, topic_id, easy_count, medium_count, hard_count,
                       duration_seconds, total_count, started_at, deadline_at, finalized_at, finalize_reason, correct_count)
                       VALUES (1, 1, 'PRACTICE', 'FINALIZED', 1, 1, 0, 0, 60, 1, 1, 60001, 10, 'EARLY_SUBMIT', 0)''')
            # Các receipt fixture chỉ kiểm quyền đọc. Luồng ghi bài và phòng chưa nối ở PR này.
            saved_ids = {}
            for kind, body in [('room.leave', {'room_id': '1'}), ('room.join', {'room_id': '1'}),
                               ('room.create', {'room_id': '1'}), ('answer.save', {'attempt_id': '1', 'revision': 1})]:
                saved_ids[kind] = secrets.token_hex(16)
                db.execute('INSERT INTO operations VALUES (1, ?, ?, 1, ?, ?, 11)',
                           (saved_ids[kind], kind, '0' * 64, json.dumps(body)))
        child = start()
        owner = hello()
        self.assertTrue(call(owner, 'auth.login', credentials)['ok'])
        denied = call(owner, 'operation.get', lookup)
        self.assertEqual(denied['error']['code'], 'FORBIDDEN')
        self.assertIsNone(denied['body'])
        for kind in ('room.leave', 'answer.save'):
            allowed = call(owner, 'operation.get', {'operation_id': saved_ids[kind]})
            self.assertEqual(allowed['body']['receipt']['type'], kind)
        for kind in ('room.join', 'room.create'):
            blocked = call(owner, 'operation.get', {'operation_id': saved_ids[kind]})
            self.assertEqual(blocked['error']['code'], 'FORBIDDEN')

        # SCRUM-60: tạo bài bằng launcher thật trên cùng DB fixture, ghi qua NET.
        student = hello()
        auth = call(student, 'auth.login', {'username': 'seed_user_01', 'password': user_password})
        self.assertTrue(auth['ok'], auth['error'])
        token = auth['body']['resume_token']
        config = dict(topic_id='1', easy_count=1, medium_count=0, hard_count=0, duration_seconds=900)
        created = call(student, 'room.create', {'name': 'Receipt sau commit', 'config': config}, secrets.token_hex(16))
        self.assertTrue(created['ok'], created['error'])
        room = {'room_id': created['body']['room_id']}
        started = call(student, 'room.start', {**room, 'expected_config_version': created['body']['config_version']},
                       secrets.token_hex(16))
        self.assertTrue(started['ok'], started['error'])
        attempt = {'attempt_id': started['body']['my_attempt_id']}
        save = {**attempt, 'position': 1, 'selected_option': 'A', 'expected_revision': 0}
        save_id, submit_id = secrets.token_hex(16), secrets.token_hex(16)

        for kind, body, operation_id in [('answer.save', save, save_id), ('attempt.submit', attempt, submit_id)]:
            committed = lose_ack(student, kind, body, operation_id)
            self.assertEqual(committed['attempt_id'], attempt['attempt_id'], kind)
            student = hello()
            resumed = call(student, 'auth.resume', {'resume_token': token})
            self.assertTrue(resumed['ok'], resumed['error'])
            lookup = {'operation_id': operation_id}
            result = call(student, 'operation.get', lookup)
            self.assertEqual((result['ok'], result['effect']), (True, 'NONE'), kind)
            self.assertEqual(result['body'], {'found': True, 'receipt': {'type': kind, 'body': committed}})
            self.assertEqual(call(owner, 'operation.get', lookup)['body'], missing)
            replay = call(student, kind, body, operation_id)
            self.assertEqual((replay['effect'], replay['replayed'], replay['body']), ('APPLIED', True, committed))

        self.assertEqual(call(student, 'result.get', attempt)['error']['code'], 'RESULTS_NOT_RELEASED')
        ended = call(student, 'room.end', room, secrets.token_hex(16))
        self.assertTrue(ended['ok'], ended['error'])
        published = call(student, 'result.get', attempt)
        self.assertTrue(published['ok'], published['error'])
        with closing(sqlite3.connect(f'{self.db.as_uri()}?mode=ro', uri=True)) as db:
            attempt_id = attempt['attempt_id']
            self.assertEqual(db.execute('SELECT selected_option, revision FROM answers WHERE attempt_id = ?',
                                        (attempt_id,)).fetchall(), [('A', 1)])
            final = db.execute('''SELECT a.state, a.finalized_at, a.finalize_reason, a.correct_count,
                                    i.correct_option_snapshot
                                    FROM attempts a JOIN attempt_items i ON i.attempt_id = a.id WHERE a.id = ?''',
                               (attempt_id,)).fetchone()
            self.assertEqual(final[:4], ('FINALIZED', committed['finalized_at'], 'EARLY_SUBMIT', int(final[4] == 'A')))
            self.assertEqual(published['body']['result']['score']['correct_count'], final[3])
            self.assertEqual(db.execute('SELECT count(*) FROM operations WHERE operation_id IN (?, ?)',
                                        (save_id, submit_id)).fetchone(), (2,))
        stop(child)


    def cold_backup_seed(self):
        """Seed DB tạm qua launcher; dùng timeout sản phẩm cho Node trên /mnt."""
        self.config.pop('business_startup_timeout_ms')
        self.config.pop('business_shutdown_timeout_ms')
        self.write_config()
        password = secrets.token_urlsafe(18)
        seeded = subprocess.run([BINARY, '--seed', 'F', '--config', str(self.path)],
                                input=f'{secrets.token_urlsafe(18)}\n{password}\n',
                                capture_output=True, text=True, timeout=25)
        self.assertEqual(seeded.returncode, 0, 'temporary seed F failed')
        return password

    def cold_backup_command(self, mode, archive, config=None):
        """Gọi cùng binary và lock path như chế độ server."""
        return subprocess.run([BINARY, mode, str(archive), '--config', str(config or self.path)],
                              capture_output=True, text=True, timeout=20)

    def test_cold_backup_restores_committed_score_and_receipt(self):
        """Dừng C/Node sạch rồi backup/restore; đọc lại kết quả và receipt qua TCP."""
        password = self.cold_backup_seed()
        archive = self.directory / 'cold copy.sqlite3'
        restore_path = self.directory / 'restored exam.sqlite3'
        restore_config = self.directory / 'restore.json'
        restore_config.write_text(json.dumps(dict(self.config, database_path=str(restore_path))))
        index = 0

        def call(sock, kind, body, operation_id=None):
            nonlocal index
            index += 1
            request_id = f'{index:032x}'
            sock.sendall(frame(dict(v=1, kind='request', type=kind, request_id=request_id,
                                    operation_id=operation_id, body=body)))
            while True:
                reply = receive(sock)
                if reply['kind'] == 'event':
                    continue
                self.assertEqual(reply['request_id'], request_id)
                self.assertTrue(reply['ok'], reply['error'])
                return reply['body']

        def login(config):
            child = subprocess.Popen([BINARY, '--config', str(config)], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            self.children.append(child)

            def connect():
                try:
                    return socket.create_connection(('127.0.0.1', self.port), timeout=0.25)
                except OSError:
                    return None

            sock = wait_for(connect, timeout=10)
            self.sockets.append(sock)
            sock.settimeout(5)
            call(sock, 'sys.hello', {'client_name': 'backup-test', 'client_version': '1'})
            call(sock, 'auth.login', {'username': 'seed_user_01', 'password': password})
            return child, sock

        server, sock = login(self.path)
        locked = self.cold_backup_command('--backup', archive)
        self.assertNotEqual(locked.returncode, 0)
        self.assertIn('database lock', locked.stderr)
        self.assertFalse(archive.exists())

        config = dict(topic_id=None, easy_count=1, medium_count=0, hard_count=0, duration_seconds=60)
        room = call(sock, 'room.create', {'name': 'Backup fixture', 'config': config}, secrets.token_hex(16))
        room_ref = {'room_id': room['room_id']}
        started = call(sock, 'room.start', dict(room_ref, expected_config_version=1), secrets.token_hex(16))
        attempt = {'attempt_id': started['my_attempt_id']}
        answer = dict(attempt, position=1, selected_option='A', expected_revision=0)
        call(sock, 'answer.save', answer, secrets.token_hex(16))
        submit_id = secrets.token_hex(16)
        call(sock, 'attempt.submit', attempt, submit_id)
        call(sock, 'room.end', room_ref, secrets.token_hex(16))
        score = call(sock, 'result.get', attempt)
        receipt = call(sock, 'operation.get', {'operation_id': submit_id})
        server.send_signal(signal.SIGTERM)
        self.assert_exit(server, 0)

        backed_up = self.cold_backup_command('--backup', archive)
        self.assertEqual(backed_up.returncode, 0, backed_up.stderr)
        expected_sha = sha256(archive.read_bytes()).hexdigest()
        self.assertEqual(backed_up.stdout.strip(), 'SHA-256: ' + expected_sha)
        self.assertEqual(archive.stat().st_mode & 0o777, 0o600)

        # Cùng chuẩn flock cho phía archive; lỗi không tạo DB đích.
        with open(str(archive) + '.lock', 'r+b') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            busy_archive = self.cold_backup_command('--restore', archive, restore_config)
            self.assertNotEqual(busy_archive.returncode, 0)
            self.assertIn('archive lock', busy_archive.stderr)
        self.assertFalse(restore_path.exists())

        restored = self.cold_backup_command('--restore', archive, restore_config)
        self.assertEqual(restored.returncode, 0, restored.stderr)
        self.assertEqual(restored.stdout, backed_up.stdout)
        self.assertEqual(sha256(restore_path.read_bytes()).hexdigest(), expected_sha)
        self.assertNotEqual(self.cold_backup_command('--restore', archive, restore_config).returncode, 0)
        self.assertEqual(sha256(restore_path.read_bytes()).hexdigest(), expected_sha)
        # Server đã dừng; chỉ đọc snapshot độc lập, không tạo WAL/SHM khi kiểm tra.
        for suffix in ('-wal', '-shm', '-journal'):
            self.assertFalse(Path(str(restore_path) + suffix).exists())
        with closing(sqlite3.connect(f'{restore_path.as_uri()}?mode=ro&immutable=1', uri=True)) as db:
            self.assertEqual(db.execute('PRAGMA integrity_check').fetchall(), [('ok',)])
            self.assertEqual(db.execute('PRAGMA foreign_key_check').fetchall(), [])
            self.assertEqual(db.execute('SELECT revision FROM answers').fetchall(), [(1,)])
        self.assertEqual(sha256(restore_path.read_bytes()).hexdigest(), expected_sha)
        restored_server, restored_sock = login(restore_config)
        self.assertEqual(call(restored_sock, 'result.get', attempt), score)
        self.assertEqual(call(restored_sock, 'operation.get', {'operation_id': submit_id}), receipt)
        restored_server.send_signal(signal.SIGTERM)
        self.assert_exit(restored_server, 0)

    def test_cold_backup_rejects_wal_and_open_attempt_k07_still_blocks_restore_startup(self):
        """Từ chối DB còn WAL/ca mở và giữ ràng buộc K07 sau restore bản OPEN."""
        self.cold_backup_seed()
        archive = self.directory / 'open crash fixture.sqlite3'
        with closing(sqlite3.connect(self.db)) as db:
            with db:
                db.execute('''INSERT INTO attempts
                    (user_id, kind, easy_count, medium_count, hard_count, duration_seconds, total_count, started_at, deadline_at)
                    VALUES (2, 'PRACTICE', 1, 0, 0, 60, 1, 1, 60001)''')
            self.assertTrue(Path(str(self.db) + '-wal').is_file())
            refused = self.cold_backup_command('--backup', archive)
            self.assertNotEqual(refused.returncode, 0)
            self.assertIn('sidecar', refused.stderr)
            self.assertTrue(Path(str(self.db) + '-wal').is_file())
            self.assertFalse(archive.exists())

            # Chỉ chuẩn bị DB tạm cho ca K07: SQLite tự checkpoint và bỏ WAL.
            # Không xóa sidecar bằng tay hoặc dựa vào cleanup ngầm khi close().
            self.assertEqual(db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone(), (0, 0, 0))
            self.assertEqual(db.execute('PRAGMA journal_mode = DELETE').fetchone(), ('delete',))

        for suffix in ('-wal', '-shm', '-journal'):
            self.assertFalse(Path(str(self.db) + suffix).exists())
        refused = self.cold_backup_command('--backup', archive)
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn('K07', refused.stderr)
        self.assertFalse(archive.exists())

        # Dựng snapshot thử nghiệm chứa OPEN bằng API SQLite, độc lập với lệnh cold backup.
        with closing(sqlite3.connect(self.db)) as src, closing(sqlite3.connect(archive)) as dst:
            src.backup(dst)
        restore_path = self.directory / 'restored open.sqlite3'
        restore_config = self.directory / 'open.json'
        restore_config.write_text(json.dumps(dict(self.config, database_path=str(restore_path))))

        broken = self.directory / 'invalid.sqlite3'
        broken.write_bytes(b'not an SQLite database')
        refused = self.cold_backup_command('--restore', broken, restore_config)
        self.assertNotEqual(refused.returncode, 0)
        self.assertFalse(restore_path.exists())

        orphaned = self.directory / 'foreign key violation.sqlite3'
        shutil.copyfile(archive, orphaned)
        with closing(sqlite3.connect(orphaned)) as db:
            with db:
                db.execute('PRAGMA foreign_keys = OFF')
                db.execute('UPDATE attempts SET user_id = 999')
            self.assertEqual(db.execute('PRAGMA integrity_check').fetchall(), [('ok',)])
        refused = self.cold_backup_command('--restore', orphaned, restore_config)
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn('foreign_key_check', refused.stderr)
        self.assertFalse(restore_path.exists())

        restored = self.cold_backup_command('--restore', archive, restore_config)
        self.assertEqual(restored.returncode, 0, restored.stderr)
        with closing(sqlite3.connect(restore_path)) as db:
            self.assertEqual(db.execute('SELECT state FROM attempts').fetchall(), [('OPEN',)])
        startup = subprocess.run([BINARY, '--config', str(restore_config)], capture_output=True, timeout=15)
        self.assertNotEqual(startup.returncode, 0)
        with closing(sqlite3.connect(restore_path)) as db:
            self.assertEqual(db.execute('SELECT state FROM attempts').fetchall(), [('OPEN',)])


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--binary', required=True)
    parser.add_argument('--node', default='node')
    options, rest = parser.parse_known_args()
    BINARY = str(Path(options.binary).resolve())
    NODE = shutil.which(options.node)
    if NODE is None:
        parser.error('Node executable was not found')
    unittest.main(argv=[sys.argv[0], *rest])
