#!/usr/bin/env python3
"""SCRUM-17: launcher binary + Node/SQLite thật, chỉ dùng thư mục/DB tạm."""
import argparse
import contextlib
import fcntl
import json
import os
from pathlib import Path
import shutil
import sqlite3
import signal
import socket
import struct
import subprocess
import tempfile
import time
import unittest

from client_cli_test import receive as receive_ipc, send as send_ipc

ROOT = Path(__file__).resolve().parents[1]
BINARY = None
NODE = None


def wait_for(predicate, timeout=5):
    """Đợi điều kiện test hữu hạn; child/process lỗi vẫn được teardown thu hồi."""
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        value = predicate()
        if value:
            return value
        time.sleep(0.01)
    raise AssertionError('condition timed out')


def frame(message):
    """Đóng frame test bằng struct chuẩn, không thay codec production."""
    payload = json.dumps(message).encode()
    return struct.pack('!I', len(payload)) + payload


def receive(sock):
    """Đọc đúng một response TCP kể cả kernel chia chunk."""
    def exact(count):
        data = b''
        while len(data) < count:
            chunk = sock.recv(count - len(data))
            if not chunk:
                raise AssertionError('unexpected TCP EOF')
            data += chunk
        return data
    length = struct.unpack('!I', exact(4))[0]
    return json.loads(exact(length))


class LauncherTests(unittest.TestCase):
    """Mỗi ca có config/dataset riêng, không mở DB của operator."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='exam launcher ')
        self.directory = Path(self.temp.name)
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            self.port = probe.getsockname()[1]
        self.config = self.directory / 'server.json'
        self.marker = self.directory / 'child.json'
        self.trace = self.directory / 'trace.jsonl'
        self.db = self.directory / 'exam.sqlite3'
        self.children = []
        self.sockets = []
        self.child_pids = set()
        self.base_config = {
            'bind_host': '127.0.0.1', 'port': self.port,
            'database_path': str(self.db), 'log_directory': str(self.directory / 'log'),
            'node_executable': NODE,
            'business_entry_path': str(ROOT / 'tests/fixtures/launcher/business.mjs'),
            'business_startup_timeout_ms': 1000, 'business_shutdown_timeout_ms': 1000,
        }
        self.config.write_text(json.dumps(self.base_config))

    def tearDown(self):
        # Thu PID trước khi kill parent cả khi assertion hỏng giữa ca nonreader.
        self.child_marker()
        for sock in self.sockets:
            sock.close()
        for child in self.children:
            if child.poll() is None:
                child.kill()
            child.communicate(timeout=5)
        # Ca parent crash có orphan Node; kết thúc đúng PID fixture trước xóa DB.
        for pid in self.child_pids:
            with contextlib.suppress(ProcessLookupError):
                os.kill(pid, signal.SIGKILL)
        self.temp.cleanup()

    def start(self, mode='normal', config=None, cwd=None, ready_at_ms=None):
        env = dict(os.environ, EXAM_LAUNCHER_TEST_MODE=mode,
                   EXAM_LAUNCHER_TEST_MARKER=str(self.marker),
                   EXAM_LAUNCHER_TEST_TRACE=str(self.trace))
        if ready_at_ms is not None:
            env['EXAM_LAUNCHER_TEST_READY_AT_MS'] = str(ready_at_ms)
        child = subprocess.Popen([BINARY, '--config', str(config or self.config)], cwd=cwd,
                                 env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.children.append(child)
        return child

    def child_marker(self):
        try:
            value = json.loads(self.marker.read_text())
            self.child_pids.add(value['pid'])
            return value
        except (FileNotFoundError, json.JSONDecodeError):
            return None

    def connect(self):
        def try_connect():
            try:
                return socket.create_connection(('127.0.0.1', self.port), timeout=0.2)
            except OSError:
                return None
        sock = wait_for(try_connect)
        sock.settimeout(3)
        self.sockets.append(sock)
        return sock

    def request(self, sock, kind, number):
        body = {}
        if kind == 'sys.hello':
            body = {'client_name': 'launcher-test', 'client_version': '1'}
        if kind == 'sys.ping':
            body = {'nonce': '1' * 32}
        request = {'v': 1, 'kind': 'request', 'request_id': f'{number:032x}',
                   'operation_id': None, 'type': kind, 'body': body}
        sock.sendall(frame(request))
        return request

    def stop(self, parent, expected=0):
        parent.send_signal(signal.SIGTERM)
        out, err = parent.communicate(timeout=5)
        self.assertEqual(parent.returncode, expected, err.decode())
        self.assertEqual(out, b'')

    def assert_unlocked(self):
        lock = Path(str(self.db.resolve()) + '.lock')
        with lock.open('a') as fd:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def assert_closed_port(self):
        with self.assertRaises(OSError):
            socket.create_connection(('127.0.0.1', self.port), timeout=0.2)

    def test_ready_before_listen_and_real_database(self):
        parent = self.start('delayed-ready', cwd='/')
        wait_for(lambda: self.child_marker())
        self.assert_closed_port()
        sock = self.connect()
        self.request(sock, 'sys.hello', 1)
        self.assertTrue(receive(sock)['ok'])
        self.assertTrue(self.db.is_file())
        self.stop(parent)
        self.assertEqual(self.child_marker()['stage'], 'closed')
        self.assert_unlocked()

    def test_request_routing_split_and_fifo(self):
        parent = self.start('split')
        sock = self.connect()
        self.request(sock, 'sys.hello', 1)
        self.assertTrue(receive(sock)['ok'])
        self.request(sock, 'auth.register', 2)
        response = receive(sock)
        self.assertEqual(response['request_id'], f'{2:032x}')
        self.assertFalse(response['ok'])
        sock.close()
        wait_for(lambda: self.trace.exists() and '"closed"' in self.trace.read_text())
        messages = [json.loads(line) for line in self.trace.read_text().splitlines()]
        kinds = [message['kind'] for message in messages]
        self.assertLess(kinds.index('opened'), kinds.index('request'))
        self.assertLess(kinds.index('request'), kinds.index('closed'))
        self.stop(parent)

    def test_shutdown_flushes_response_after_quiesce(self):
        parent = self.start('slow-response')
        sock = self.connect()
        self.request(sock, 'sys.hello', 1)
        receive(sock)
        self.request(sock, 'auth.register', 2)
        wait_for(lambda: self.trace.exists() and '"request"' in self.trace.read_text())
        parent.send_signal(signal.SIGINT)
        response = receive(sock)
        self.assertEqual(response['request_id'], f'{2:032x}')
        out, err = parent.communicate(timeout=5)
        self.assertEqual(parent.returncode, 0, err.decode())
        self.assertEqual(out, b'')
        self.assert_unlocked()

    def test_shutdown_drains_burst_after_child_closes_stdin(self):
        parent = self.start('shutdown-burst')
        peers = []
        # Vượt budget RX 16 frame/lượt, vẫn nằm trong quota 50 người/128 TCP.
        for _ in range(17):
            peer = self.connect()
            self.request(peer, 'sys.hello', 1)
            self.assertTrue(receive(peer)['ok'])
            self.request(peer, 'auth.register', 2)
            peers.append(peer)
        wait_for(lambda: self.trace.exists() and
                 sum(json.loads(line)['kind'] == 'request'
                     for line in self.trace.read_text().splitlines()) == 17)
        parent.send_signal(signal.SIGTERM)
        try:
            wait_for(lambda: (self.child_marker() or {}).get('stage') == 'shutdown-written')
            # Child đã ghi hết burst; đợi nó exit trước khi cho C đọc pipe.
            record = self.child_marker()
            time.sleep(0.05)
        finally:
            if parent.poll() is None:
                parent.send_signal(signal.SIGCONT)
        for peer in peers:
            response = receive(peer)
            self.assertEqual(response['request_id'], f'{2:032x}')
            self.assertEqual(response['type'], 'auth.register')
        out, err = parent.communicate(timeout=5)
        self.assertEqual(parent.returncode, 0, err.decode())
        self.assertEqual(out, b'')
        with self.assertRaises(ProcessLookupError):
            os.kill(record['pid'], 0)
        self.assert_unlocked()

    def test_shutdown_eof_without_stopped_remains_abnormal(self):
        parent = self.start('no-stopped')
        self.connect()
        self.stop(parent, expected=1)
        self.assert_unlocked()

    def test_ready_after_startup_deadline_never_listens(self):
        # Timeout config 1000 ms; phát ready sau mốc bắt đầu khoảng 1020 ms.
        ready_at = int(time.time() * 1000) + 1020
        parent = self.start('late-ready', ready_at_ms=ready_at)
        out, err = parent.communicate(timeout=4)
        self.assertEqual(parent.returncode, 1, err.decode())
        self.assertEqual(out, b'')
        self.assert_closed_port()
        self.assert_unlocked()

    def test_tcp_close_does_not_cut_partial_bp_request(self):
        parent = self.start('paused-reader')
        for _ in range(3):
            peer = self.connect()
            self.request(peer, 'sys.hello', 1)
            receive(peer)
            peer.sendall(frame({'v': 1, 'kind': 'request', 'type': 'auth.register',
                'request_id': '2' * 32, 'operation_id': None, 'body': {'padding': 'x' * 60000}}))
            # FIN đến khi BP request có thể còn trong FIFO/pipe gửi dở.
            peer.shutdown(socket.SHUT_WR)
        wait_for(lambda: self.trace.exists() and self.trace.read_text().count('"kind":"closed"') == 3)
        messages = [json.loads(line) for line in self.trace.read_text().splitlines()]
        for connection in ['1', '2', '3']:
            kinds = [item['kind'] for item in messages if item.get('connection_id') == connection]
            self.assertEqual(kinds, ['opened', 'request', 'closed'])
        # Router đã loại response của target chết; phiên BP vẫn dùng được.
        healthy = self.connect()
        self.request(healthy, 'sys.hello', 1)
        receive(healthy)
        self.request(healthy, 'auth.register', 2)
        self.assertEqual(receive(healthy)['type'], 'auth.register')
        self.stop(parent)

    def test_bad_startup_never_listens_and_releases_lock(self):
        for mode in ['bad-ready', 'raw-stdout', 'truncated', 'no-ready']:
            with self.subTest(mode=mode):
                parent = self.start(mode)
                out, err = parent.communicate(timeout=5)
                self.assertNotEqual(parent.returncode, 0, err.decode())
                self.assertEqual(out, b'')
                self.assert_closed_port()
                self.assert_unlocked()
                self.child_marker()
                self.marker.unlink(missing_ok=True)

    def test_config_exec_and_entry_failures(self):
        for change in [{'port': None}, {'business_entry_path': str(self.directory / 'absent.mjs')},
                       {'node_executable': str(self.directory / 'missing-node')}]:
            with self.subTest(change=change):
                self.config.write_text(json.dumps({**self.base_config, **change}))
                parent = self.start()
                out, err = parent.communicate(timeout=5)
                self.assertNotEqual(parent.returncode, 0, err.decode())
                self.assertEqual(out, b'')
                self.assert_closed_port()
                self.assert_unlocked()

    def test_second_launcher_and_symlink_alias_stay_locked(self):
        parent = self.start()
        self.connect()
        for alias in [False, True]:
            with self.subTest(alias=alias):
                config = self.directory / 'second.json'
                values = dict(self.base_config)
                if alias:
                    link = self.directory / 'alias.sqlite3'
                    link.symlink_to(self.db)
                    values['database_path'] = str(link)
                config.write_text(json.dumps(values))
                second = self.start(config=config)
                _, err = second.communicate(timeout=3)
                self.assertNotEqual(second.returncode, 0, err.decode())
                self.assertIn(b'lock', err)
        self.stop(parent)
        self.assert_unlocked()

    def test_child_keeps_fd3_lock_after_parent_crash(self):
        parent = self.start('orphan')
        record = wait_for(self.child_marker)
        self.assertEqual(record['stage'], 'db-open')
        # ps chỉ đọc đúng hai PID do test tạo; không thu argv/env của tiến trình khác.
        snapshot = subprocess.check_output(
            ['ps', '-o', 'pid=,ppid=,rss=,time=', '-p', f'{parent.pid},{record["pid"]}'],
            text=True, timeout=3)
        rows = [row.split() for row in snapshot.splitlines()]
        self.assertEqual({int(row[0]) for row in rows}, {parent.pid, record['pid']})
        self.assertTrue(all(int(row[2]) > 0 for row in rows))
        self.assertEqual(next(int(row[1]) for row in rows if int(row[0]) == record['pid']), parent.pid)
        print('C/Node trước parent crash (PID PPID RSS_KiB CPU_time):\n' + snapshot.strip(), flush=True)
        lock_path = Path(str(self.db.resolve()) + '.lock')
        lock_identity = (lock_path.stat().st_dev, lock_path.stat().st_ino)
        parent.kill()
        parent.communicate(timeout=3)
        with Path(str(self.db.resolve()) + '.lock').open('a') as lock:
            with self.assertRaises(BlockingIOError):
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        second = self.start()
        _, err = second.communicate(timeout=3)
        self.assertNotEqual(second.returncode, 0, err.decode())
        self.assertIn(b'lock', err)
        os.kill(record['pid'], signal.SIGTERM)
        wait_for(lambda: self._lock_available())
        self.assertEqual((lock_path.stat().st_dev, lock_path.stat().st_ino), lock_identity,
                         'cleanup must not unlink/recreate the shared lock file')

    def _lock_available(self):
        try:
            self.assert_unlocked()
            return True
        except BlockingIOError:
            return False

    def test_hung_child_and_stopped_without_exit_are_not_clean(self):
        for mode in ['ignore-shutdown', 'stopped-stay']:
            with self.subTest(mode=mode):
                parent = self.start(mode)
                self.connect()
                record = wait_for(self.child_marker)
                started = time.monotonic()
                self.stop(parent, expected=1)
                self.assertLess(time.monotonic() - started, 4)
                with self.assertRaises(ProcessLookupError):
                    os.kill(record['pid'], 0)
                self.assert_unlocked()
                self.child_marker()
                self.marker.unlink(missing_ok=True)

    def test_stderr_flood_does_not_block_tcp_or_pollute_stdout(self):
        parent = self.start('stderr-flood')
        sock = self.connect()
        self.request(sock, 'sys.hello', 1)
        receive(sock)
        for number in range(2, 5):
            self.request(sock, 'sys.ping', number)
            self.assertTrue(receive(sock)['ok'])
            time.sleep(1.01)
        self.stop(parent)
        for path in (self.directory / 'log').glob('*'):
            self.assertNotIn('private-test-value', path.read_text())

    def test_relative_config_paths_and_symlink_config_keep_config_directory(self):
        values = {**self.base_config, 'database_path': 'exam.sqlite3', 'log_directory': 'log'}
        elsewhere = self.directory / 'elsewhere'
        elsewhere.mkdir()
        target = elsewhere / 'source.json'
        target.write_text(json.dumps(values))
        self.config.unlink()
        self.config.symlink_to(target)
        parent = self.start(config=Path('server.json'), cwd=str(self.directory))
        self.connect()
        self.stop(parent)
        self.assertTrue(self.db.exists())
        self.assertFalse((elsewhere / 'exam.sqlite3').exists())

    def test_argv_paths_are_not_shell_commands(self):
        entry = self.directory / 'business $(touch SHELL_RAN).mjs'
        entry.symlink_to(ROOT / 'tests/fixtures/launcher/business.mjs')
        executable = self.directory / 'node with spaces'
        executable.symlink_to(NODE)
        values = {**self.base_config, 'node_executable': str(executable), 'business_entry_path': str(entry)}
        self.config.write_text(json.dumps(values))
        parent = self.start(cwd=str(self.directory))
        self.connect()
        self.stop(parent)
        self.assertFalse((self.directory / 'SHELL_RAN').exists())

    def test_node_executable_uses_path_lookup(self):
        self.config.write_text(json.dumps({**self.base_config, 'node_executable': 'node'}))
        parent = self.start()
        self.connect()
        self.stop(parent)

    def test_dataset_hardlink_and_dangling_symlink_are_rejected(self):
        parent = self.start()
        self.connect()
        self.stop(parent)
        alias = self.directory / 'hardlink.sqlite3'
        os.link(self.db, alias)
        second = self.start()
        _, err = second.communicate(timeout=3)
        self.assertNotEqual(second.returncode, 0, err.decode())
        alias.unlink()
        dangling = self.directory / 'dangling.sqlite3'
        dangling.symlink_to(self.directory / 'does-not-exist.sqlite3')
        self.config.write_text(json.dumps({**self.base_config, 'database_path': str(dangling)}))
        third = self.start()
        _, err = third.communicate(timeout=3)
        self.assertNotEqual(third.returncode, 0, err.decode())
        self.assertFalse(dangling.exists())

    def test_database_readiness_failure_never_listens(self):
        # Dùng DB tạm không version để provider openDatabase thực sự từ chối.
        with sqlite3.connect(self.db) as db:
            db.execute('CREATE TABLE unexpected (id INTEGER)')
        parent = self.start()
        _, err = parent.communicate(timeout=4)
        self.assertEqual(parent.returncode, 1, err.decode())
        self.assert_closed_port()
        self.assert_unlocked()

    def test_bp_nonreader_is_fail_stop_after_stall(self):
        parent = self.start('no-read')
        sock = self.connect()
        self.request(sock, 'sys.hello', 1)
        receive(sock)
        # Nhiều peer gửi một auth request/peer để tôn trọng AUTH_IN_PROGRESS.
        # Tổng >1MiB lấp pipe thật, không giả định dung lượng pipe macOS/Linux giống nhau.
        payload = {'v': 1, 'kind': 'request', 'type': 'auth.register',
                   'operation_id': None, 'body': {'test_padding': 'x' * 60000}}
        started = time.monotonic()
        peers = [sock]
        for _ in range(19):
            peer = self.connect()
            self.request(peer, 'sys.hello', 1)
            self.assertTrue(receive(peer)['ok'])
            peers.append(peer)
        for peer in peers:
            peer.sendall(frame({**payload, 'request_id': f'{2:032x}'}))
        # BP nghẽn vẫn không chặn sys.ping cục bộ trong C.
        self.request(sock, 'sys.ping', 10)
        self.assertTrue(receive(sock)['ok'])
        _, err = parent.communicate(timeout=19)
        self.assertEqual(parent.returncode, 1, err.decode())
        self.assertGreater(time.monotonic() - started, 14)
        self.assertLess(time.monotonic() - started, 19)
        self.assert_unlocked()

    def test_broken_child_stdout_fails_and_reaps(self):
        parent = self.start()
        self.connect()
        record = wait_for(self.child_marker)
        os.kill(record['pid'], signal.SIGKILL)
        _, err = parent.communicate(timeout=4)
        self.assertEqual(parent.returncode, 1, err.decode())
        with self.assertRaises(ProcessLookupError):
            os.kill(record['pid'], 0)
        self.assert_unlocked()

    def test_runtime_bad_bp_stops_listen_tcp_and_reaps_child(self):
        """Lỗi BP sau ready phải dừng instance, không trả thành công cho request đang chờ."""
        for mode in ['runtime-log', 'runtime-truncated', 'runtime-overcap']:
            with self.subTest(mode=mode):
                parent = self.start(mode)
                pending = self.connect()
                healthy = self.connect()
                for peer in [pending, healthy]:
                    self.request(peer, 'sys.hello', 1)
                    self.assertTrue(receive(peer)['ok'])
                record = wait_for(self.child_marker)
                self.request(pending, 'auth.register', 2)
                out, err = parent.communicate(timeout=5)
                self.assertEqual(parent.returncode, 1, err.decode())
                self.assertEqual(out, b'')
                self.assertEqual(pending.recv(1), b'')
                self.assertEqual(healthy.recv(1), b'')
                self.assert_closed_port()
                with self.assertRaises(ProcessLookupError):
                    os.kill(record['pid'], 0)
                self.assert_unlocked()
                self.marker.unlink(missing_ok=True)

    def test_paused_bp_reader_recovers_fifo_without_stopping_tcp(self):
        """Pipe thật bị lấp rồi đọc lại: C vẫn trả ping và mọi request giữ đúng correlation."""
        parent = self.start('gated-reader')
        wait_for(lambda: (self.child_marker() or {}).get('stage') == 'paused')
        record = self.child_marker()
        peers = [self.connect() for _ in range(20)]
        for peer in peers:
            self.request(peer, 'sys.hello', 1)
            self.assertTrue(receive(peer)['ok'])
        # >1 MiB vượt pipe buffer trên Linux/macOS; mỗi peer chỉ có một auth pending.
        for index, peer in enumerate(peers):
            peer.sendall(frame({'v': 1, 'kind': 'request', 'type': 'auth.register',
                                'request_id': f'{index + 10:032x}', 'operation_id': None,
                                'body': {'test_padding': 'x' * 60000}}))
            self.request(peer, 'sys.ping', 100)
        # Ping trên từng TCP đứng sau frame lớn: đủ 20 ACK chứng minh C đã đọc cả lô,
        # không chỉ mới nhận dữ liệu vào send buffer của phía test.
        for peer in peers:
            ping_reply = receive(peer)
            self.assertEqual(ping_reply['type'], 'sys.ping')
            self.assertTrue(ping_reply['ok'])
        os.kill(record['pid'], signal.SIGUSR1)
        for index, peer in enumerate(peers):
            response = receive(peer)
            self.assertEqual(response['request_id'], f'{index + 10:032x}')
            self.assertEqual(response['error']['code'], 'INVALID_ARGUMENT')
            self.assertEqual(response['effect'], 'NONE')
        fresh = self.connect()
        self.request(fresh, 'sys.hello', 1)
        self.assertTrue(receive(fresh)['ok'])
        self.stop(parent)
        self.assert_unlocked()

    def test_bp_failure_returns_unknown_to_real_c_client(self):
        """BP lỗi sau khi nhận auth.register: client C thật không giả NONE/APPLIED cho thao tác đã gửi."""
        parent = self.start('runtime-log')
        self.connect()
        client_config = self.directory / 'client.json'
        client_config.write_text(json.dumps({'server_host': '127.0.0.1', 'server_port': self.port}))
        client = subprocess.Popen([str(Path(BINARY).with_name('exam-client')), '--config', str(client_config)],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, bufsize=0)
        self.children.append(client)
        self.assertEqual(receive_ipc(client.stdout.fileno())['type'], 'local.ready')

        def call(number, kind, body):
            send_ipc(client.stdin.fileno(), {'v': 1, 'kind': 'request', 'type': kind,
                     'request_id': f'{number:032x}', 'operation_id': None, 'body': body})
            while True:
                value = receive_ipc(client.stdout.fileno())
                if value['kind'] == 'response':
                    self.assertEqual(value['request_id'], f'{number:032x}')
                    return value

        self.assertTrue(call(1, 'local.connect', {'host': '127.0.0.1', 'port': self.port})['ok'])
        reply = call(2, 'auth.register', {'username': 'unknown_user', 'display_name': 'Thử',
                                         'password': 'fixture-password'})
        self.assertFalse(reply['ok'])
        self.assertEqual(reply['effect'], 'UNKNOWN')
        self.assertEqual(reply['error']['code'], 'LOCAL_CONNECTION_LOST')
        status = call(3, 'local.status', {})
        self.assertIn(status['body']['transport'], ('DISCONNECTED', 'RECONNECTING'))
        self.assertTrue(call(4, 'local.shutdown', {})['ok'])
        out, err = client.communicate(timeout=5)
        self.assertEqual(client.returncode, 0, err.decode())
        # Shutdown ACK có thể đứng trước event STOPPED của đợt reconnect đang chờ.
        # Chỉ chấp nhận đúng một frame event này, không bỏ qua response dư/byte lỗi.
        if out:
            self.assertGreaterEqual(len(out), 4)
            length = struct.unpack('!I', out[:4])[0]
            self.assertTrue(2 <= length <= 65536)
            self.assertEqual(len(out), 4 + length)
            event = json.loads(out[4:])
            self.assertEqual(event['v'], 1)
            self.assertEqual(event['kind'], 'event')
            self.assertEqual(event['type'], 'local.connection_changed')
            self.assertEqual(event['body'], {'transport': 'DISCONNECTED', 'reason': 'STOPPED'})
        _, err = parent.communicate(timeout=5)
        self.assertEqual(parent.returncode, 1, err.decode())
        self.assert_unlocked()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--binary', required=True)
    parser.add_argument('--node', default=shutil.which('node'))
    args, rest = parser.parse_known_args()
    BINARY = str(Path(args.binary).resolve())
    NODE = args.node
    unittest.main(argv=[__file__, *rest])
