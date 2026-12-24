"""Kiểm CLI chỉ đọc: kết quả trung thực, bộ lọc, input lỗi và streaming có bound."""
from copy import deepcopy
import io
import json
import select
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import log_view as view


def record(event='response_received', **extra):
    """@brief Tạo metadata giả, không dùng tài khoản/DB/log vận hành.

    @return Một record ClientC mới cho mỗi ca.
    """
    return dict(timestamp='2026-12-24T06:46:15.138Z', severity='INFO', source='ClientC',
                event=event, type='auth.login', request_id='a' * 32, socket_generation='2', **extra)


class LogViewTests(unittest.TestCase):
    """Chỉ dùng stream/file tạm; không khởi động sản phẩm hoặc phát tải."""

    def test_demo_detail_and_no_invented_result(self):
        args = view.parser().parse_args(['--timezone', 'utc'])
        success = record(ok=True)
        original = deepcopy(success)
        output = view.format_record(success, args)
        self.assertIn('result=OK', output)
        self.assertIn('2026-12-24T06:46:15.138+00:00', output)
        self.assertEqual(success, original)
        local = view.format_record(success, view.parser().parse_args([]))
        self.assertRegex(local, r'^2026-12-2[34]T.*[+-][0-9]{2}:[0-9]{2}')
        queued = record('request_queued')
        self.assertFalse(view.visible(queued, args))
        self.assertTrue(view.visible(queued, view.parser().parse_args(['--mode', 'detail'])))
        lifecycle = {'timestamp': success['timestamp'], 'source': 'C', 'severity': 'INFO',
                     'event': 'process_started'}
        text = view.format_record(lifecycle, args)
        self.assertIn('Tiến trình đã khởi động', text)
        for invented in ('req=', 'type=', 'result=', 'sẵn sàng'):
            self.assertNotIn(invented, text)
        self.assertNotIn('result=', view.format_record(queued, args))
        control = {**queued, 'event': 'response_queued', 'source': 'C', 'type': 'sys.hello', 'ok': True}
        self.assertTrue(view.visible(control, args))
        self.assertIn('queue gửi', view.format_record(control, args))
        failed = record(ok=False, error_code='INVALID_CREDENTIALS')
        self.assertIn('result=FAIL', view.format_record(failed, args))
        self.assertIn('code=INVALID_CREDENTIALS', view.format_record(failed, args))
        server_failed = {**failed, 'source': 'C', 'event': 'response_queued', 'severity': 'WARN'}
        self.assertTrue(view.visible(server_failed, args))
        server_failed['event'] = 'request_finished'
        self.assertTrue(view.visible(server_failed, args))

    def test_heartbeat_errors_are_preserved(self):
        args = view.parser().parse_args([])
        row = record(ok=True)
        row['type'] = 'sys.ping'
        self.assertFalse(view.visible(row, args))
        self.assertTrue(view.visible(row, view.parser().parse_args(['--show-heartbeat'])))
        row['ok'] = False
        self.assertTrue(view.visible(row, args))
        row.pop('ok')
        row['severity'] = 'WARN'
        self.assertTrue(view.visible(row, args))
        row['severity'] = 'INFO'
        self.assertTrue(view.visible(row, view.parser().parse_args(['--mode', 'detail'])))

    def test_demo_preserves_warning_error_and_false_independently(self):
        args = view.parser().parse_args([])
        for event in ('request_queued', 'request_received', 'response_queued'):
            for changes in ({'severity': 'WARN'}, {'severity': 'ERROR'}, {'ok': False}):
                row = {**record(event), **changes}
                with self.subTest(event=event, changes=changes):
                    self.assertTrue(view.visible(row, args))
        # Việc giữ lỗi không được vượt bộ lọc ID/level mà người dùng đã chọn.
        row = {**record('response_queued', ok=False), 'severity': 'WARN'}
        self.assertFalse(view.visible(row, view.parser().parse_args(['--request-id', 'b' * 32])))
        self.assertFalse(view.visible(row, view.parser().parse_args(['--level', 'ERROR'])))
        normal = record('response_queued', ok=True)
        self.assertFalse(view.visible(normal, args))
        self.assertTrue(view.visible(normal, view.parser().parse_args(['--mode', 'detail'])))

    def test_cli_early_server_rejections_without_business_result(self):
        rows = []
        codes = ('RATE_LIMITED', 'BUSY', 'AUTH_IN_PROGRESS', 'INVALID_ARGUMENT',
                 'HANDSHAKE_REQUIRED', 'UNSUPPORTED_VERSION', 'INTERNAL_ERROR')
        for index, code in enumerate(codes):
            severity = 'WARN'
            if code == 'INTERNAL_ERROR':
                severity = 'ERROR'
            # Reactor từ chối trước Node: chỉ có response_queued, không request_finished.
            rows.append(dict(timestamp='2026-12-24T06:46:15.138Z', source='C', severity=severity,
                             event='response_queued', type='room.list', request_id=f'{index + 1:032x}',
                             connection_id='12', generation=1, ok=False, error_code=code))
        raw = b''.join(json.dumps(row).encode() + b'\n' for row in rows)
        for mode in ('demo', 'detail'):
            result = subprocess.run([sys.executable, str(Path(view.__file__)), '--mode', mode,
                                     '--timezone', 'utc', '--full-ids'],
                                    input=raw, capture_output=True, check=True)
            lines = result.stdout.decode().splitlines()
            self.assertEqual(len(lines), len(rows))
            self.assertEqual(result.stderr, b'')
            for line, row in zip(lines, rows):
                self.assertIn('result=FAIL', line)
                self.assertIn('code=' + row['error_code'], line)
                self.assertIn('req=' + row['request_id'], line)
                self.assertIn('Đã đưa phản hồi vào queue gửi', line)
                self.assertNotIn('Đã có kết quả từ nghiệp vụ', line)

    def test_filters_use_full_identity_before_shortening(self):
        row = record(ok=True)
        args = view.parser().parse_args(['--request-id', 'a' * 32, '--socket-generation', '2'])
        self.assertTrue(view.visible(row, args))
        self.assertFalse(view.visible(row, view.parser().parse_args(['--request-id', 'a' * 8])))
        row.update(source='C', connection_id='12', generation=3)
        row.pop('socket_generation')
        self.assertTrue(view.visible(row, view.parser().parse_args(['--connection', '12/3'])))
        self.assertFalse(view.visible(row, view.parser().parse_args(['--connection', '12/2'])))
        self.assertFalse(view.visible(row, view.parser().parse_args(['--socket-generation', '3'])))
        self.assertIn('req=' + 'a' * 32, view.format_record(row, view.parser().parse_args(['--full-ids'])))
        self.assertFalse(view.visible(row, view.parser().parse_args(['--level', 'WARN'])))

    def test_bad_input_never_relayed(self):
        good = record(ok=True)
        self.assertEqual(view.parse_record(json.dumps(good).encode()), good)
        bad = [b'Electron raw SECRET', b'\xff', b'{"event":1,"event":2}', b'[]', b'[' * 1000 + b']']
        for changes in ({'body': {'password': 'SECRET'}}, {'message': 'SECRET'},
                        {'timestamp': '2026-13-24T06:46:15.138Z'}, {'event': []}, {'type': 'SECRET'},
                        {'reason': 'SECRET'}, {'request_id': '\x1b[31m'}, {'ok': 1}, {'generation': True},
                        {'error_code': 'oops SECRET'}, {'source': 'other'}):
            bad.append(json.dumps({**good, **changes}).encode())
        for raw in bad:
            with self.subTest(raw=raw):
                self.assertIsNone(view.parse_record(raw))

    def test_bound_and_oversize_recovery(self):
        good = json.dumps(record(ok=True)).encode() + b'\n'
        stream = io.BytesIO(b'x' * 100000 + b'\n' + good)
        self.assertEqual(list(view.iter_lines(stream)), [None, good])

    def test_cli_file_and_stdin_preserve_source(self):
        script = str(Path(view.__file__))
        rows = [record('request_queued'), record(ok=True)]
        data = b'raw SECRET\n' + b''.join(json.dumps(row).encode() + b'\n' for row in rows)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'input.jsonl'
            path.write_bytes(data)
            replay = subprocess.run([sys.executable, script, str(path), '--timezone', 'utc'],
                                    capture_output=True, check=True)
            pipe = subprocess.run([sys.executable, script, '--mode', 'detail', '--timezone', 'utc'],
                                  input=data, capture_output=True, check=True)
            self.assertEqual(path.read_bytes(), data)
        self.assertEqual(len(replay.stdout.splitlines()), 1)
        self.assertEqual(len(pipe.stdout.splitlines()), 2)
        self.assertNotIn(b'SECRET', replay.stdout + replay.stderr + pipe.stdout + pipe.stderr)

    def test_cli_flush_before_eof(self):
        process = subprocess.Popen([sys.executable, str(Path(view.__file__)), '--timezone', 'utc'],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            data = json.dumps(record(ok=True)).encode()
            process.stdin.write(data[:20])
            process.stdin.flush()
            process.stdin.write(data[20:] + b'\n')
            process.stdin.flush()
            self.assertTrue(select.select([process.stdout], [], [], 3)[0])
            self.assertIn(b'result=OK', process.stdout.readline())
            process.stdin.close()
            self.assertEqual(process.wait(timeout=3), 0)
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()
            process.stdout.close()
            process.stderr.close()


if __name__ == '__main__':
    unittest.main()
