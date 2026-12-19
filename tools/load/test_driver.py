"""Kiểm driver trên TCP fixture và launcher sản phẩm, chỉ dùng DB tạm."""
import asyncio
import json
from pathlib import Path
import random
import secrets
import shutil
import signal
import socket
import sqlite3
import struct
import subprocess
import sys
import tempfile
import time
import unittest

from driver import Bot, auth_during_steady, login_probe, run, summarize
from schedule import Schedule, make_plan
from report import apply_schedule_report
from verify_exam import receipt_fingerprint

ROOT = Path(__file__).resolve().parents[2]


class DriverTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.mode = 'ok'
        self.active = 0
        self.peak = 0
        self.server = await asyncio.start_server(self.peer, '127.0.0.1', 0)
        self.addAsyncCleanup(self.cleanup)
        self.port = self.server.sockets[0].getsockname()[1]

    async def cleanup(self):
        """Ngừng listener fixture sau mỗi ca."""
        self.server.close()
        await self.server.wait_closed()

    async def peer(self, reader, writer):
        """Event xen response và split header để kiểm framing/correlation."""
        self.active += 1
        self.peak = max(self.peak, self.active)
        try:
            while True:
                size = struct.unpack('!I', await reader.readexactly(4))[0]
                request = json.loads(await reader.readexactly(size))
                if self.mode == 'hello-slow' and request['type'] == 'sys.hello':
                    await asyncio.sleep(.08)
                if self.mode == 'timeout':
                    await reader.read()
                    return
                if self.mode == 'close':
                    return
                if self.mode == 'oversize':
                    writer.write(struct.pack('!I', 65537))
                    await writer.drain()
                    return
                reply = dict(request, kind='response', ok=True, effect='NONE', error=None,
                             body={'resume_token': 'private-token-fixture'})
                if self.mode == 'wrong-id':
                    reply['request_id'] = '0' * 32
                if self.mode == 'auth-error' and request['type'] == 'auth.login':
                    reply.update(ok=False, error={'code': 'INVALID_CREDENTIALS'})
                if request['type'] == 'auth.login' and request['body']['username'].startswith('auth'):
                    if self.mode == 'auth-load-error':
                        reply.update(ok=False, error={'code': 'RATE_LIMITED'})
                    elif self.mode == 'auth-load-eof':
                        return
                if request['type'] == 'state.get':
                    reply['body'] = {'activity': {'kind': 'NONE', 'room_id': None, 'attempt_id': None},
                                     'user': {'user_id': '1', 'role': 'USER'}}
                    if self.mode == 'auth-active':
                        reply['body']['activity'] = {'kind': 'ROOM', 'room_id': '1'}
                if (self.mode == 'auth-slow' and request['type'] == 'auth.login'
                        and request['body']['username'].startswith('auth')):
                    await asyncio.sleep(.16)
                if self.mode == 'setup-slow' and request['type'] == 'auth.login':
                    await asyncio.sleep(.16)
                if self.mode in ('expected-error', 'expected-unknown') and request['type'] == 'answer.save':
                    reply.update(ok=False, effect='NONE', body=None, error={'code': 'BUSY'})
                    if self.mode == 'expected-unknown':
                        reply['effect'] = 'UNKNOWN'
                event = {'v': 1, 'kind': 'event', 'type': 'room.changed'}
                frames = []
                for value in [event, reply]:
                    payload = json.dumps(value).encode()
                    frames.append(struct.pack('!I', len(payload)) + payload)
                # Header bị chia; phần còn lại và response nằm chung một lượt ghi.
                writer.write(frames[0][:1])
                await writer.drain()
                await asyncio.sleep(.001)
                writer.write(frames[0][1:] + frames[1])
                await writer.drain()
        except (asyncio.IncompleteReadError, ConnectionError):
            pass
        finally:
            self.active -= 1
            writer.close()
            await writer.wait_closed()

    async def test_five_bots_events_and_safe_trace(self):
        report = await run('127.0.0.1', self.port, [f'user{i}' for i in range(5)], 'secret-fixture')
        self.assertEqual(report['status'], 'PASS')
        self.assertEqual(self.peak, 5)
        self.assertEqual(report['summary']['network_attempts'], 20)
        self.assertEqual(report['summary']['outcomes'], {'ACK': 20})
        self.assertNotIn('secret-fixture', json.dumps(report))
        self.assertNotIn('private-token-fixture', json.dumps(report))

    async def test_slow_reader_does_not_hold_another_connection(self):
        """Fixture loopback giữ một reader, bot kia vẫn nhận ACK trên stream riêng."""
        normal_finished = asyncio.Event()

        async def behavior(bot, context):
            if bot.bot_id == 1:
                bot.writer.transport.pause_reading()
                try:
                    pending = asyncio.create_task(bot.request('state.get', {}))
                    await asyncio.wait_for(normal_finished.wait(), 2)
                    self.assertFalse(pending.done())
                finally:
                    bot.writer.transport.resume_reading()
                await pending
            else:
                await bot.request('state.get', {})
                normal_finished.set()

        report = await run('127.0.0.1', self.port, ['slow', 'normal'], 'fixture', behavior=behavior)
        self.assertEqual(report['status'], 'PASS')

    async def test_rejections_timeout_eof_and_correlation(self):
        for mode in ['auth-error', 'timeout', 'close', 'wrong-id', 'oversize']:
            self.mode = mode
            report = await run('127.0.0.1', self.port, ['user1'], 'fixture', timeout=1)
            self.assertEqual(report['status'], 'FAIL', mode)
            self.assertNotEqual(report['summary']['outcomes'], {'ACK': 4}, mode)
            if mode in ['timeout', 'close']:
                self.assertEqual(report['summary']['outcomes'], {'UNKNOWN': 1})

    async def test_connection_failure_is_not_pass(self):
        self.server.close()
        await self.server.wait_closed()
        report = await run('127.0.0.1', self.port, ['user1'], 'fixture', timeout=.1)
        self.assertEqual(report['status'], 'FAIL')
        self.assertEqual(report['summary']['network_attempts'], 0)

    async def test_auth_load_is_independent_and_does_not_hide_active_accounts(self):
        """Auth chậm không đổi lịch save; activity sai vẫn làm cả run FAIL."""
        for mode in ['auth-slow', 'auth-active', 'auth-load-error', 'auth-load-eof']:
            self.mode = mode
            plan = make_plan('steady50', 42, bots=5, auth_load=True)
            plan['bots'] = plan['bots'][:1]
            plan['auth_load']['offsets'] = [.01, .06, .11]
            schedule = Schedule(plan, duration=.24, interval=.04)

            async def behavior(bot, context):
                """Chỉ kiểm điều phối trên NET fixture, không giả lập oracle bài thi."""
                async def save(index):
                    await bot.request('answer.save', {}, operation_id=secrets.token_hex(16))
                async def read():
                    await bot.request('state.get', {})
                await schedule.run_bot(bot, save, read, remaining_ms=10000)

            report = await run('127.0.0.1', self.port, ['exam_user'], 'private-fixture',
                               timeout=.1, schedule=schedule, behavior=behavior,
                               auth_accounts=[f'auth_{index}' for index in range(10)])
            self.assertEqual(report['steady']['logical_operations'], 6)
            self.assertEqual(report['steady']['outcomes'], {'ACK': 6})
            self.assertEqual(report['auth_load']['logical_operations'], 3)
            self.assertNotIn('private-fixture', json.dumps(report))
            if mode != 'auth-slow':
                self.assertEqual(report['auth_load']['status'], 'FAIL')
                self.assertEqual(report['status'], 'FAIL')
                if mode == 'auth-load-eof':
                    self.assertEqual(report['auth_load']['outcomes'], {'UNKNOWN': 3})
                elif mode == 'auth-load-error':
                    self.assertEqual(report['auth_load']['errors'], {'RATE_LIMITED': 3})
                else:
                    self.assertEqual(report['auth_load']['outcomes'], {'ACK': 3})
            else:
                self.assertEqual(report['status'], 'PASS', report['schedule'])
                self.assertEqual(report['auth_load']['status'], 'PASS')
                logins = [row for row in report['trace'] if row.get('phase') == 'auth-load']
                self.assertLess(logins[1]['start_mono'], logins[0]['end_mono'])
                self.assertEqual(report['acceptance']['AC-16'], 'NOT_RUN')
                report['auth_slots'].pop()
                self.assertEqual(apply_schedule_report(report, schedule)['auth_load']['status'], 'FAIL')
                self.assertEqual(report['auth_load']['expected'], 3)

    async def test_setup_hash_wait_uses_auth_timeout_not_command_timeout(self):
        """Login chậm hơn budget lệnh thường vẫn được đợi; sau auth trở lại bình thường."""
        self.mode = 'setup-slow'
        async def behavior(bot, context):
            self.assertEqual(bot.timeout, .1)
            await login_probe(bot, context)
        report = await run('127.0.0.1', self.port, ['exam_user'], 'fixture', timeout=.1, behavior=behavior)
        self.assertEqual(report['status'], 'PASS')

    async def test_auth_accounts_overlap_rejected_before_connect(self):
        """Username normalize giống server, tránh login đổi binding của bot thi."""
        plan = make_plan('steady50', 1, bots=5, auth_load=True)
        schedule = Schedule(plan)
        accounts = [f'exam_{index}' for index in range(5)]
        with self.assertRaises(ValueError):
            await run('127.0.0.1', self.port, accounts, 'fixture', schedule=schedule,
                      auth_accounts=['EXAM_0', *[f'auth_{index}' for index in range(9)]])
        self.assertEqual(self.peak, 0)

    async def test_auth_worker_cancelled_when_setup_never_reaches_t0(self):
        """Lỗi trước barrier phải trả report, không chờ task auth vô hạn."""
        plan = make_plan('steady50', 1, bots=5, auth_load=True)
        plan['bots'] = plan['bots'][:1]
        schedule = Schedule(plan, duration=.1, interval=.05)
        async def fail(bot, context):
            raise RuntimeError('fixture before T0')
        report = await asyncio.wait_for(run(
            '127.0.0.1', self.port, ['exam_user'], 'fixture', schedule=schedule,
            behavior=fail, auth_accounts=[f'auth_{index}' for index in range(10)]), 2)
        self.assertEqual(report['status'], 'FAIL')
        self.assertEqual(report['auth_load']['recorded_slots'], 0)
        self.assertIsNone(schedule.t0)

    async def test_auth_load_without_scheduler_handoff_returns_failure(self):
        """Consumer quên gọi lịch không được làm worker auth chờ Event mãi."""
        plan = make_plan('steady50', 1, bots=5, auth_load=True)
        plan['bots'] = plan['bots'][:1]
        schedule = Schedule(plan, duration=.1, interval=.05)
        report = await asyncio.wait_for(run(
            '127.0.0.1', self.port, ['exam_user'], 'fixture', schedule=schedule,
            auth_accounts=[f'auth_{index}' for index in range(10)]), 2)
        self.assertEqual(report['status'], 'FAIL')
        self.assertEqual(report['auth_load']['recorded_slots'], 0)

    async def test_hello_cannot_shift_auth_send_past_steady_end(self):
        """Hello trễ phải ghi missed, không tính login ngoài cửa sổ là xen tải."""
        self.mode = 'hello-slow'
        plan = make_plan('steady50', 1, bots=5, auth_load=True)
        plan['auth_load']['offsets'] = [0]
        schedule = Schedule(plan, duration=.04, interval=.02)
        schedule.t0 = time.monotonic()
        schedule.started.set()
        slots, trace = [], []
        await auth_during_steady('127.0.0.1', self.port, [f'auth_{i}' for i in range(10)],
                                 'fixture', 1, trace, schedule, slots)
        self.assertEqual(slots[0]['status'], 'MISSED')
        self.assertIn(slots[0]['code'], ('STEADY_ENDED', 'SCHEDULER_LATE'))
        self.assertFalse(any(row['type'] == 'auth.login' for row in trace))


    async def test_caught_request_failure_still_fails_run(self):
        async def behavior(bot, context):
            self.mode = 'wrong-id'
            try:
                await bot.request('state.get', {})
            except ValueError:
                pass
        report = await run('127.0.0.1', self.port, ['user1'], 'fixture', behavior=behavior)
        self.assertEqual(report['status'], 'FAIL')
        self.assertEqual(report['summary']['outcomes'], {'ACK': 2, 'UNKNOWN': 1})

    async def test_behavior_deadline_cancels_sent_request_as_unknown(self):
        """Deadline behavior đến trước deadline request: chưa biết server đã lưu chưa."""
        observed = []

        async def behavior(bot, context):
            self.mode = 'timeout'
            observed.append(bot)
            await bot.request('answer.save', {'attempt_id': '1', 'position': 1,
                              'selected_option': 'B', 'expected_revision': 0},
                              operation_id='1' * 32)

        report = await run('127.0.0.1', self.port, ['user1'], 'fixture',
                           timeout=3, behavior=behavior, behavior_timeout=1)
        self.assertEqual(report['status'], 'FAIL')
        self.assertEqual(report['bots'][0]['code'], 'TimeoutError')
        self.assertEqual(report['summary']['outcomes'], {'ACK': 2, 'UNKNOWN': 1})
        request = report['trace'][-1]
        self.assertTrue(request['sent'])
        self.assertEqual((request['type'], request['status'], request['code']),
                         ('answer.save', 'UNKNOWN', 'CancelledError'))
        self.assertTrue(observed[0].writer.is_closing())

    async def test_declared_rejection_does_not_hide_unknown(self):
        """Chỉ rejection NONE đã khai báo được trả về; UNKNOWN vẫn dừng behavior."""
        for mode, expected in [('expected-error', 'EXPECTED_REJECTION'), ('expected-unknown', 'UNKNOWN')]:
            self.mode = mode
            trace = []
            bot = Bot(1, '127.0.0.1', self.port, .5, trace)
            bot.expected_errors = {'answer.save': ['BUSY']}
            try:
                await bot.connect()
                if mode == 'expected-error':
                    reply = await bot.request('answer.save', {}, operation_id='a' * 32)
                    self.assertFalse(reply['ok'])
                else:
                    with self.assertRaises(RuntimeError):
                        await bot.request('answer.save', {}, operation_id='a' * 32)
                self.assertEqual(trace[-1]['status'], expected)
            finally:
                await bot.close()

    async def test_retry_keeps_one_logical_operation(self):
        trace = [dict(bot_id=1, type='answer.save', logical_id='op1', attempt=1,
                      status='UNKNOWN', code='TimeoutError', sent=True, start_mono=1, end_mono=2),
                 dict(bot_id=1, type='answer.save', logical_id='op1', attempt=2,
                      status='ACK', code=None, sent=True, start_mono=3, end_mono=4)]
        report = summarize(trace)
        self.assertEqual(report['logical_operations'], 1)
        self.assertEqual(report['network_attempts'], 2)
        self.assertEqual(report['retries'], 1)
        self.assertEqual(report['logical_latency_ms']['p95'], 3000)
        self.assertIsNone(summarize([])['logical_latency_ms']['p95'])


class ProductTests(unittest.TestCase):
    def test_five_logins_real_launcher_and_cli_failure(self):
        """Seed S offline bằng CLI sẵn có; runner không ghi DB bypass."""
        binary = ROOT / 'build/dev/bin/exam-server'
        self.assertTrue(binary.exists(), 'build native first')
        with tempfile.TemporaryDirectory(prefix='exam-load-') as temp:
            directory = Path(temp)
            with socket.socket() as probe:
                probe.bind(('127.0.0.1', 0))
                port = probe.getsockname()[1]
            config = directory / 'server.json'
            config.write_text(json.dumps({
                'bind_host': '127.0.0.1', 'port': port,
                'database_path': str(directory / 'exam.sqlite3'),
                'log_directory': str(directory / 'log'), 'node_executable': shutil.which('node'),
                'business_entry_path': str(ROOT / 'apps/business/dist/main.js')}))
            password = secrets.token_urlsafe(16)
            seeded = subprocess.run([str(binary), '--seed', 'S', '--config', str(config)],
                                    input=f'{secrets.token_urlsafe(16)}\n{password}\n', text=True,
                                    capture_output=True, timeout=45)
            self.assertEqual(seeded.returncode, 0, 'temporary seed failed')
            child = subprocess.Popen([str(binary), '--config', str(config)],
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                # Tái dùng waiter đồng bộ đã có; không dùng nó làm transport async.
                sys.path.insert(0, str(ROOT / 'tests'))
                from launcher_test import wait_for
                def ready():
                    """Chỉ probe listener; không tạo dữ liệu nghiệp vụ."""
                    try:
                        with socket.create_connection(('127.0.0.1', port), timeout=.1):
                            return True
                    except OSError:
                        return False
                wait_for(ready)
                accounts = [f'seed_user_{i:02d}' for i in range(1, 6)]
                report = asyncio.run(run('127.0.0.1', port, accounts, password))
                self.assertEqual(report['status'], 'PASS', report)
                self.assertEqual(sum(row['authenticated'] for row in report['bots']), 5)
                self.assertEqual(report['summary']['network_attempts'], 20)
                self.assertNotIn(password, json.dumps(report))
                account_path = directory / 'accounts.json'
                account_path.write_text(json.dumps(accounts))
                output = directory / 'report.json'
                command = [sys.executable, str(ROOT / 'tools/load/driver.py'),
                           '--host', '127.0.0.1', '--port', str(port),
                           '--accounts', str(account_path), '--output', str(output)]
                # Tách terminal cha để getpass đọc mật khẩu fixture qua stdin.
                success = subprocess.run(command, input=password + '\n', text=True,
                                         capture_output=True, timeout=30, start_new_session=True)
                self.assertEqual(success.returncode, 0)
                accepted = json.loads(output.read_text())
                self.assertEqual(accepted['summary']['outcomes'], {'ACK': 20})
                self.assertEqual(accepted['by_type']['auth.login']['outcomes'], {'ACK': 5})
                self.assertNotIn(password, output.read_text() + success.stdout + success.stderr)
                result = subprocess.run([sys.executable, str(ROOT / 'tools/load/driver.py'),
                                         '--host', '127.0.0.1', '--port', str(port),
                                         '--accounts', str(account_path), '--output', str(output)],
                                        input='wrong-test-password\n', text=True,
                                         capture_output=True, timeout=30, start_new_session=True)
                self.assertEqual(result.returncode, 1)
                rejected = json.loads(output.read_text())
                self.assertEqual(rejected['status'], 'FAIL')
                self.assertEqual(rejected['summary']['errors']['INVALID_CREDENTIALS'], 5)
                exam = subprocess.run([*command, '--exam'], input=password + '\n', text=True,
                                      capture_output=True, timeout=45, start_new_session=True)
                self.assertEqual(exam.returncode, 0, exam.stdout + exam.stderr)
                evidence = json.loads(output.read_text())
                self.assertEqual(evidence['status'], 'PASS')
                self.assertEqual(len({bot['exam']['attempt_id'] for bot in evidence['bots']}), 5)
                self.assertEqual(evidence['by_type']['room.join']['outcomes'], {'ACK': 4})
                self.assertEqual(evidence['by_type']['attempt.items']['outcomes'], {'ACK': 30})
                self.assertEqual(evidence['by_type']['answer.save']['outcomes'], {'ACK': 155})
                self.assertEqual(evidence['by_type']['answer.save']['retries'], 1)
                self.assertEqual(evidence['by_type']['attempt.submit']['outcomes'], {'ACK': 5})
                for bot in evidence['bots']:
                    sent = [row['start_mono'] for row in evidence['trace']
                            if row['bot_id'] == bot['bot_id'] and row['type'] == 'answer.save']
                    self.assertTrue(all(second - first >= .059 for first, second in zip(sent, sent[1:])),
                                    'save/replay pacing below 60 ms')
                    acks = bot['exam']['latest_save_acks']
                    self.assertEqual(len(acks), 30)
                    self.assertEqual([ack['revision'] for ack in acks], [2] + [1] * 29)
                    rng = random.Random(evidence['seed'] + bot['bot_id'])
                    expected = [rng.choice('ABCD') for _ in acks]
                    expected[0] = rng.choice('ABCD'.replace(expected[0], ''))
                    self.assertEqual([ack['selected_option'] for ack in acks], expected)
                public_report = output.read_text()
                self.assertNotIn('selected_option', json.dumps(evidence['trace']))
                for forbidden in (password, 'correct_option', 'resume_token', 'seed_user_01'):
                    self.assertNotIn(forbidden, public_report)
                profile = directory / 'profile.json'
                grouped_output = directory / 'grouped.json'
                small_config = {**evidence['exam_config'], 'easy_count': 3, 'medium_count': 0, 'hard_count': 0}
                profile.write_text(json.dumps({'groups': [
                    {'kind': 'EXAM', 'bots': 2, 'config': small_config},
                    {'kind': 'EXAM', 'bots': 3, 'config': {**small_config, 'topic_id': '1'}},
                ]}))
                grouped = subprocess.run([*command[:-1], str(grouped_output), '--profile', str(profile)],
                                         input=password + '\n', text=True, capture_output=True, timeout=45,
                                         start_new_session=True)
                self.assertEqual(grouped.returncode, 0, grouped.stdout + grouped.stderr)
                group_report = json.loads(grouped_output.read_text())
                self.assertEqual([bot['exam']['group_id'] for bot in group_report['bots']], [1, 1, 2, 2, 2])
                self.assertEqual(group_report['by_type']['answer.save']['retries'], 2)

                # Profile JSON không được âm thầm bỏ qua cờ chỉ dành steady50.
                for flags in (['--bots', '5'], ['--auth-accounts', str(account_path)]):
                    invalid = subprocess.run([*command[:-1], str(directory / 'invalid.json'),
                        '--profile', str(profile), *flags], input='', text=True,
                        capture_output=True, timeout=5, start_new_session=True)
                    self.assertEqual(invalid.returncode, 2)
                    self.assertNotIn('Test USER password', invalid.stderr)
                    self.assertFalse((directory / 'invalid.json').exists())

                async def workload(bot, context, attempt, positions, save):
                    """Mẫu consumer T32: tự gọi ping và chọn slot save bằng callback."""
                    self.assertEqual(context['group_id'], 1)
                    await bot.request('sys.ping', {'nonce': secrets.token_hex(16)})
                    await save(positions[-1])

                # Dùng tài khoản khác để kiểm scheduler sau nhiều ca login/đăng nhập sai.
                scheduled = asyncio.run(run('127.0.0.1', port, ['seed_user_06', 'seed_user_07'], password, workload=workload,
                                            groups=[{'kind': 'EXAM', 'bots': 2, 'config': small_config}]))
                self.assertEqual(scheduled['status'], 'PASS', scheduled['summary']['errors'])
                self.assertEqual(scheduled['by_type']['answer.save']['outcomes'], {'ACK': 2})
                scheduled_output = directory / 'scheduled.json'
                scheduled_output.write_text(json.dumps(scheduled))
            finally:
                child.send_signal(signal.SIGTERM)
                try:
                    child.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()

            self.assertEqual(child.returncode, 0)
            verify = [sys.executable, str(ROOT / 'tools/load/verify_exam.py'),
                      '--db', str(directory / 'exam.sqlite3'), '--trace', str(output)]
            checked = subprocess.run(verify, capture_output=True, text=True, timeout=10)
            self.assertEqual(checked.returncode, 0, checked.stdout + checked.stderr)
            report = json.loads(checked.stdout)
            self.assertEqual(report['status'], 'PASS')
            self.assertEqual(report['checked'], {'attempts': 5, 'snapshot_items': 150, 'latest_save_acks': 150})

            checked = subprocess.run([*verify[:-1], str(grouped_output)], capture_output=True, text=True, timeout=10)
            self.assertEqual(checked.returncode, 0, checked.stdout + checked.stderr)
            report = json.loads(checked.stdout)
            self.assertEqual(report['run_id'], group_report['run_id'])
            self.assertEqual([row['checked']['attempts'] for row in report['groups']], [2, 3])
            checked = subprocess.run([*verify[:-1], str(scheduled_output)], capture_output=True, text=True, timeout=10)
            self.assertEqual(checked.returncode, 0, checked.stdout + checked.stderr)
            self.assertEqual(json.loads(checked.stdout)['groups'][0]['checked']['latest_save_acks'], 2)

            # Giả lập revision đã commit sau ACK trong trace, vẫn chọn một đáp án sai để giữ nguyên điểm.
            bot = evidence['bots'][0]['exam']
            with sqlite3.connect(directory / 'exam.sqlite3') as fixture:
                position, old, revision, saved_at, correct = fixture.execute("""
                    SELECT a.position, a.selected_option, a.revision, a.saved_at, i.correct_option_snapshot
                    FROM answers a JOIN attempt_items i USING (attempt_id, position)
                    WHERE a.attempt_id = ? AND a.selected_option <> i.correct_option_snapshot LIMIT 1
                """, (bot['attempt_id'],)).fetchone()
                chosen = next(choice for choice in 'ABCD' if choice not in (old, correct))
                receipt = {'attempt_id': bot['attempt_id'], 'position': position, 'selected_option': chosen,
                           'revision': revision + 1, 'saved_at': saved_at}
                fixture.execute('UPDATE answers SET selected_option = ?, revision = ? WHERE attempt_id = ? AND position = ?',
                                (chosen, revision + 1, bot['attempt_id'], position))
                fixture.execute("""
                    INSERT INTO operations (user_id, operation_id, operation_type, resource_id,
                                            payload_fingerprint, receipt, committed_at)
                    VALUES (?, ?, 'answer.save', ?, ?, ?, ?)
                """, (bot['user_id'], secrets.token_hex(16), bot['attempt_id'],
                      receipt_fingerprint('answer.save', receipt), json.dumps(receipt), saved_at))
            checked = subprocess.run(verify, capture_output=True, text=True, timeout=10)
            self.assertEqual(checked.returncode, 0, checked.stdout + checked.stderr)

            # Chỉ làm hỏng fixture đã dừng server. Verifier luôn phải dùng kết nối chỉ đọc của nó.
            with sqlite3.connect(directory / 'exam.sqlite3') as fixture:
                fixture.executescript("""
                    UPDATE attempts SET correct_count = (correct_count + 1) % (total_count + 1) WHERE id = 1;
                    UPDATE attempt_items SET prompt_snapshot = 'private-test-prompt' WHERE attempt_id = 2 AND position = 1;
                    UPDATE answers SET selected_option = CASE selected_option WHEN 'A' THEN 'B' ELSE 'A' END
                        WHERE attempt_id = 3 AND position = 1;
                """)
                fixture.execute('INSERT INTO user_activity (user_id, room_id) VALUES (?, ?)',
                                (bot['user_id'], bot['room_id']))
            # Ghép nhầm hai chủ bài trong trace nhưng giữ nguyên cả danh sách user và bài.
            fourth, fifth = (row['exam'] for row in evidence['bots'][3:5])
            fourth['user_id'], fifth['user_id'] = fifth['user_id'], fourth['user_id']
            output.write_text(json.dumps(evidence))
            checked = subprocess.run(verify, capture_output=True, text=True, timeout=10)
            self.assertEqual(checked.returncode, 1, checked.stdout + checked.stderr)
            damaged = json.loads(checked.stdout)
            self.assertEqual(damaged['status'], 'FAIL')
            self.assertTrue({'SCORE', 'SNAPSHOT_CONTENT', 'ANSWER_ACK', 'ACTIVITY', 'ATTEMPT_OWNER'}
                            <= {failure['code'] for failure in damaged['failures']})
            self.assertNotIn('private-test-prompt', checked.stdout + checked.stderr)


if __name__ == '__main__':
    unittest.main()
