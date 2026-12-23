"""Kiểm binary client qua pipe thật, config tạm và TCP loopback; không cần Electron/DB."""
import argparse
import json
import os
from pathlib import Path
import select
import signal
import socket
import struct
import subprocess
import tempfile
import time
import unittest

BINARY = None
INSTANCE = 'abcdefabcdefabcdefabcdefabcdefab'
TOKEN = '0123456789abcdef' * 4
USER = {'user_id': '9223372036854775807', 'username': 'minhquan',
        'display_name': 'Minh Quân', 'role': 'USER'}


def receive(fd, timeout=3):
    """Đọc frame có deadline, không dựa vào một read là một message."""
    until = time.monotonic() + timeout
    def exact(size):
        data = bytearray()
        while len(data) < size:
            ready, _, _ = select.select([fd], [], [], max(0, until - time.monotonic()))
            if not ready:
                raise TimeoutError('Frame chưa đủ trong deadline test')
            chunk = os.read(fd, size - len(data))
            if not chunk:
                raise EOFError('EOF trước frame hoàn chỉnh')
            data.extend(chunk)
        return bytes(data)
    length, = struct.unpack('!I', exact(4))
    if not 2 <= length <= 65536:
        raise AssertionError('Length không thuộc IPC/NET')
    return json.loads(exact(length))


def send(fd, value):
    """Ghi toàn frame fixture; subprocess/socket đều dùng descriptor riêng."""
    raw = json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode()
    data = struct.pack('!I', len(raw)) + raw
    while data:
        count = os.write(fd, data)
        data = data[count:]


class ClientCliTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='exam-client-')
        self.addCleanup(self.temp.cleanup)
        self.config = Path(self.temp.name) / 'client.json'
        self.config.write_text(json.dumps({'server_host': '127.0.0.1', 'server_port': 5550}))
        self.process = None

    def tearDown(self):
        if self.process is not None:
            if self.process.poll() is None:
                self.process.kill()
            self.process.wait(timeout=3)
            for stream in (self.process.stdin, self.process.stdout, self.process.stderr):
                if stream is not None:
                    stream.close()

    def start(self, stderr=subprocess.PIPE):
        self.process = subprocess.Popen([str(BINARY), '--config', str(self.config)],
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        stderr=stderr, bufsize=0)
        ready = receive(self.process.stdout.fileno())
        self.assertEqual(ready['type'], 'local.ready')
        self.assertEqual(ready['body']['protocol_version'], 1)

    def request(self, number, kind, body):
        send(self.process.stdin.fileno(), {'v': 1, 'kind': 'request',
             'request_id': f'{number:032x}', 'type': kind, 'operation_id': None, 'body': body})

    def response(self, number):
        while True:
            value = receive(self.process.stdout.fileno())
            self.assertNotIn(TOKEN, json.dumps(value))
            if value['kind'] == 'response' and value['request_id'] == f'{number:032x}':
                return value

    def test_ready_status_shutdown(self):
        self.start()
        self.request(1, 'local.status', {})
        status = self.response(1)
        self.assertEqual(status['body'], {'transport': 'DISCONNECTED',
                         'auth': 'UNAUTHENTICATED', 'user': None, 'server_instance_id': None})
        self.request(2, 'local.shutdown', {})
        self.assertEqual(self.response(2)['body'], {'stopping': True})
        self.assertEqual(self.process.wait(timeout=3), 0)
        rows = [json.loads(line) for line in self.process.stderr.read().splitlines()]
        self.assertTrue(rows)
        self.assertTrue(all(row['source'] == 'ClientC' for row in rows))

    def test_full_diagnostic_pipe_does_not_block_ipc(self):
        """stderr đầy trước startup: vòng poll và IPC vẫn hoạt động, diagnostic được bỏ."""
        read_fd, write_fd = os.pipe()
        self.addCleanup(os.close, read_fd)
        self.addCleanup(os.close, write_fd)
        os.set_blocking(write_fd, False)
        while True:
            try:
                os.write(write_fd, b'x' * 512)
            except BlockingIOError:
                break
        self.start(stderr=write_fd)
        self.request(1, 'local.status', {})
        self.assertTrue(self.response(1)['ok'])
        self.request(2, 'local.shutdown', {})
        self.assertTrue(self.response(2)['ok'])
        self.assertEqual(self.process.wait(timeout=3), 0)

    def test_invalid_config_before_ready(self):
        self.config.write_text('{"server_host":"127.0.0.1","server_port":null}')
        result = subprocess.run([str(BINARY), '--config', str(self.config)],
                                capture_output=True, timeout=3)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, b'')
        self.assertIn(b'server_port', result.stderr)

    def test_clean_stdin_eof(self):
        self.start()
        self.process.stdin.close()
        self.assertEqual(self.process.wait(timeout=3), 0)

    def test_truncated_stdin_eof(self):
        self.start()
        self.process.stdin.write(b'\0\0')
        self.process.stdin.close()
        self.assertEqual(self.process.wait(timeout=3), 1)

    def test_sigterm_stops_without_logout(self):
        self.start()
        self.process.send_signal(signal.SIGTERM)
        self.assertEqual(self.process.wait(timeout=3), 0)

    def test_tcp_hello_login_logout(self):
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            listener.listen()
            listener.settimeout(3)
            self.config.write_text(json.dumps({'server_host': '127.0.0.1',
                                              'server_port': listener.getsockname()[1]}))
            self.start()
            self.request(1, 'local.connect', {'host': '127.0.0.1', 'port': listener.getsockname()[1]})
            with listener.accept()[0] as peer:
                def answer(request, body, effect):
                    send(peer.fileno(), {**request, 'kind': 'response', 'ok': True,
                         'effect': effect, 'replayed': False, 'body': body, 'error': None})
                hello = receive(peer.fileno())
                self.assertEqual(hello['type'], 'sys.hello')
                answer(hello, {'server_instance_id': INSTANCE, 'protocol_version': 1,
                       'max_payload_bytes': 65536, 'heartbeat_interval_ms': 10000,
                       'idle_timeout_ms': 35000}, 'NONE')
                self.assertEqual(self.response(1)['body'], {'connected': True, 'server_instance_id': INSTANCE})
                self.request(2, 'auth.login', {'username': 'minhquan', 'password': 'secret-test'})
                login = receive(peer.fileno())
                self.assertNotEqual(login['request_id'], f'{2:032x}')
                answer(login, {'user': USER, 'resume_token': TOKEN, 'idle_ttl_ms': 86400000}, 'APPLIED')
                self.assertEqual(self.response(2)['body'], {'user': USER})
                self.request(3, 'auth.logout', {})
                logout = receive(peer.fileno())
                self.assertEqual(logout['type'], 'auth.logout')
                answer(logout, {'logged_out': True}, 'APPLIED')
                self.assertEqual(self.response(3)['body'], {'logged_out': True})
                peer.settimeout(3)
                self.assertEqual(peer.recv(1), b'')
            self.request(4, 'local.shutdown', {})
            self.response(4)
            self.assertEqual(self.process.wait(timeout=3), 0)
            rows = [json.loads(line) for line in self.process.stderr.read().splitlines()]
            self.assertTrue(all(row['source'] == 'ClientC' for row in rows))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--binary', required=True, type=Path)
    arguments, remaining = parser.parse_known_args()
    BINARY = arguments.binary.resolve()
    unittest.main(argv=[__file__, *remaining])
