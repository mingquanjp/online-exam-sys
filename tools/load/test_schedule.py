"""Kiểm lịch/count bằng clock thật ngắn và fixture lỗi; không gọi đây là LT 50 người."""
import asyncio
import json
from pathlib import Path
import tempfile
import time
import unittest
import subprocess
import sys
from unittest.mock import AsyncMock, patch

from driver import summarize
from schedule import Schedule, make_plan, percentile
from report import enrich, read_metrics, STAGES
from resources import collect, linux_sample


def small_plan(count=2):
    """Giữ schema plan sản phẩm nhưng chỉ rút bot/thời gian cho kiểm công cụ."""
    plan = make_plan('steady50', 42)
    plan['bots'] = plan['bots'][:count]
    return plan


class PlanTests(unittest.TestCase):
    def test_ramp_and_auth_plan_keep_standard_duration_and_denominators(self):
        """5/20 là chạy tăng tải, không được mang nhãn nghiệm thu 50 người."""
        for count in (5, 20, 50):
            plan = make_plan('steady50', 42, bots=count, auth_load=True)
            schedule = Schedule(plan)
            self.assertEqual(plan['expected_saves'], count * 180)
            self.assertEqual(plan['groups'], {'exam': count * 180})
            self.assertEqual(schedule.duration, 900)
            self.assertEqual(schedule.preview, count != 50)
            auth = plan['auth_load']
            self.assertEqual(len(auth['offsets']), 87)
            self.assertEqual((auth['offsets'][0], auth['offsets'][-1]), (30, 890))
            self.assertEqual(auth['account_count'], 10)
            self.assertEqual(auth['timeout_seconds'], 60)
            # Cùng username chỉ được dùng lại sau 100 giây, ngoài cửa sổ rate 60 s.
            self.assertEqual(auth['offsets'][10] - auth['offsets'][0], 100)
        for profile, bots, auth in [('mixed', 5, False), ('steady49', None, True),
                                    ('login-burst', None, True), ('steady50', 49, False)]:
            with self.assertRaises(ValueError):
                make_plan(profile, 1, bots=bots, auth_load=auth)

    def test_plan_only_needs_no_server_accounts_or_password(self):
        """CLI preview không đọc credential hay mở TCP; báo đúng 5/20/50."""
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / 'plan.json'
            driver = Path(__file__).with_name('driver.py')
            for count in (5, 20, 50):
                result = subprocess.run([sys.executable, str(driver), '--profile', 'steady50',
                    '--bots', str(count), '--auth-accounts', str(Path(temporary) / 'missing.json'),
                    '--plan-only', '--output', str(output)],
                    input='', text=True, capture_output=True, timeout=5)
                self.assertEqual(result.returncode, 0, result.stderr)
                plan = json.loads(output.read_text())
                self.assertEqual(plan['status'], 'NOT_RUN')
                self.assertEqual(plan['plan']['expected_saves'], count * 180)
                self.assertEqual(len(plan['plan']['auth_load']['offsets']), 87)

    def test_counts_groups_seed_and_absolute_slots(self):
        for profile, expected, groups in [
            ('steady50', 9000, {'exam': 9000}), ('steady49', 8820, {'exam': 8820}),
            ('mixed', 9000, {'room_a': 5400, 'room_b': 1800, 'practice': 1800})]:
            plan = make_plan(profile, 73)
            schedule = Schedule(plan)
            self.assertEqual(plan, make_plan(profile, 73))
            self.assertNotEqual(plan['bots'], make_plan(profile, 74)['bots'])
            self.assertEqual(plan['expected_saves'], expected)
            self.assertEqual(plan['groups'], groups)
            self.assertEqual(sum(len(schedule.slots(row['bot_id'])) for row in plan['bots']), expected)
            for row in plan['bots']:
                slots = schedule.slots(row['bot_id'])
                self.assertEqual(len(slots), 180)
                self.assertTrue(0 <= slots[0] < 5 and slots[-1] < 900)
                self.assertAlmostEqual(slots[-1] - slots[0], 895)
            self.assertEqual(schedule.summary()['status'], 'FAIL')
            self.assertFalse(schedule.preview)

    def test_percentile_and_retry_error_denominator(self):
        self.assertEqual(percentile(range(1, 101)), {'p50': 50, 'p95': 95, 'p99': 99, 'max': 100})
        self.assertIsNone(percentile([])['p95'])
        trace = [dict(bot_id=1, type='answer.save', logical_id='same', attempt=1, sent=True,
                      start_mono=1, end_mono=1.1, status='ERROR', code='BUSY', rtt_ms=100),
                 dict(bot_id=1, type='answer.save', logical_id='same', attempt=2, sent=True,
                      start_mono=1.2, end_mono=1.3, status='ACK', code=None, rtt_ms=100),
                 dict(bot_id=2, type='answer.save', logical_id='lost', attempt=1, sent=True,
                      start_mono=1, end_mono=2, status='UNKNOWN', code='TimeoutError', rtt_ms=1000)]
        report = summarize(trace)
        self.assertEqual(report['logical_operations'], 2)
        self.assertEqual(report['network_attempts'], 3)
        self.assertEqual(report['retries'], 1)
        self.assertEqual(report['outcomes'], {'ACK': 1, 'UNKNOWN': 1})
        self.assertAlmostEqual(report['logical_latency_ms']['p95'], 300)
        self.assertAlmostEqual(report['attempt_rtt_ms']['p95'], 100)
        self.assertEqual(report['errors'], {'BUSY': 1, 'TimeoutError': 1})


class SchedulingTests(unittest.IsolatedAsyncioTestCase):
    async def test_slow_callback_misses_slots_without_catch_up(self):
        schedule = Schedule(small_plan(1), duration=.16, interval=.04)
        class Peer:
            bot_id = 1
            measurement = {}
        calls = []
        async def save(index):
            calls.append((index, time.monotonic()))
            await asyncio.sleep(.09)
        async def read():
            raise AssertionError('no read in this short fixture')
        await schedule.run_bot(Peer(), save, read, remaining_ms=10000)
        rows = [row for row in schedule.records if row['phase'] == 'steady']
        self.assertEqual(len(rows), 4)
        self.assertTrue(any(row['code'] == 'PENDING' for row in rows))
        self.assertLess(len(calls), 4)
        self.assertEqual(schedule.summary()['status'], 'FAIL')
        self.assertTrue(schedule.summary()['preview'])
        self.assertTrue(all(right[1] - left[1] >= .09 for left, right in zip(calls, calls[1:])))

    async def test_short_success_and_error_preserve_expected_count(self):
        for fail in [False, True]:
            # Giữ đúng ba slot và chừa thời gian cho event loop trên WSL.
            schedule = Schedule(small_plan(1), duration=.9, interval=.3)
            class Peer:
                bot_id = 1
                measurement = {}
            async def save(index):
                if fail and index == 0:
                    raise RuntimeError('fixture')
            async def read():
                pass
            await schedule.run_bot(Peer(), save, read, remaining_ms=10000)
            result = schedule.summary()
            self.assertEqual(result['expected'], 3)
            self.assertEqual(result['recorded'], 3)
            if fail:
                self.assertEqual(result['status'], 'FAIL')
                self.assertEqual(result['outcomes'], {'ERROR': 1, 'MISSED': 2})
            else:
                self.assertEqual(result['status'], 'PASS')

    async def test_deadline_invalid_aborts_barrier(self):
        schedule = Schedule(small_plan(2))
        results = await asyncio.wait_for(asyncio.gather(schedule.ready(904999), schedule.ready(1000000),
                                                       return_exceptions=True), 1)
        self.assertTrue(all(isinstance(row, Exception) for row in results))
        self.assertIsNone(schedule.t0)

    async def test_burst_measures_real_sends_and_retains_unknown(self):
        trace = []
        class Peer:
            measurement = {}
            inflight = False
            group = 'exam'
            def __init__(self, number):
                self.bot_id = number
                self.trace = trace
        bots = [Peer(1), Peer(2)]
        schedule = Schedule(small_plan(2))
        async def action(bot):
            start = time.monotonic()
            await asyncio.sleep(.001)
            trace.append(dict(bot_id=bot.bot_id, sent=True, status='ACK', phase='burst-save',
                              start_mono=start, end_mono=time.monotonic()))
        row = await schedule.burst(bots, action, 'burst-save')
        self.assertEqual(row['status'], 'PASS')
        self.assertLessEqual(row['barrier_skew_ms'], 100)
        async def unknown(bot):
            await action(bot)
            trace[-1]['status'] = 'UNKNOWN'
        self.assertEqual((await schedule.burst(bots, unknown, 'burst-save'))['status'], 'FAIL')
        async def too_slow(bot):
            await action(bot)
            trace[-1]['end_mono'] = trace[-1]['start_mono'] + 2.1
        self.assertEqual((await schedule.burst(bots, too_slow, 'burst-submit'))['status'], 'FAIL')


class MetricTests(unittest.TestCase):
    def report(self):
        return {'run_id': 'a' * 32, 'trace': [dict(request_id='b' * 32, sent=True,
                status='ACK', type='answer.save')], 'status': 'PASS'}

    def metrics(self):
        return [dict(run_id='a' * 32, request_id='b' * 32, connection_id='1', generation=1,
                     source='Node', stage=stage, mono_us=100 + index * 100, value=0)
                for index, stage in enumerate(STAGES)]

    def test_correlation_missing_logs_wrong_run_and_no_cross_clock_subtract(self):
        metrics = self.metrics()
        for row in metrics:
            if row['stage'] not in ('node_dispatch', 'commit_done', 'node_response'):
                row['source'] = 'C'
                row['mono_us'] += 900000000
        report = enrich(self.report(), metrics, 0)
        self.assertEqual(report['server_metrics']['status'], 'PASS')
        self.assertAlmostEqual(report['server_metrics']['intervals_ms']['Node:node_dispatch->commit_done']['p95'], .1)
        self.assertNotIn('C:bp_sent->node_dispatch', report['server_metrics']['intervals_ms'])
        self.assertEqual(enrich(self.report(), [], 0)['server_metrics']['status'], 'BLOCKED')
        with self.assertRaises(ValueError):
            enrich(self.report(), metrics, 0, {'run_id': 'c' * 32})

    def test_log_allowlist_filter_dropped_and_invalid(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            rows = [{**row, 'event': 'load_metric'} for row in self.metrics()]
            rows.append({**rows[0], 'run_id': 'c' * 32})
            rows.append({**rows[0], 'password': 'fixture-secret'})
            (directory / 'exam.log').write_text('\n'.join(json.dumps(row) for row in rows) + '\n')
            records, invalid = read_metrics(directory, 'a' * 32)
            self.assertEqual(len(records), 8)
            self.assertEqual(invalid, 1)
            self.assertNotIn('fixture-secret', json.dumps(records))
            report = enrich(self.report(), records, invalid)
            self.assertEqual(report['server_metrics']['status'], 'BLOCKED')

    def test_linux_proc_fixture_rss_cpu_io_and_nic(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for pid in [11, 12]:
                process = root / str(pid)
                process.mkdir()
                fields = ['S'] + ['0'] * 22
                fields[11], fields[12], fields[19], fields[21] = '100', '50', '900', '1024'
                (process / 'stat').write_text(f'{pid} (name with spaces) ' + ' '.join(fields))
                (process / 'io').write_text('read_bytes: 12\nwrite_bytes: 34\n')
            (root / 'net').mkdir()
            (root / 'net/dev').write_text('header\nheader\n eth0: 123 0 0 0 0 0 0 0 456 0 0 0 0 0 0 0\n')
            (root / 'diskstats').write_text('8 0 sda 1 2 3 4 5 6 7 8 9 10 11\n')
            database = root / 'fixture.sqlite3'
            database.write_bytes(b'123')
            row = linux_sample({'C': 11, 'Node': 12}, 'eth0', 'sda', database, proc=root)
            self.assertEqual(row['processes']['C']['read_bytes'], 12)
            self.assertGreater(row['processes']['Node']['rss_bytes'], 0)
            self.assertEqual(row['nic'], {'rx_bytes': 123, 'tx_bytes': 456})
            self.assertEqual(row['database_bytes'], 3)
            self.assertEqual(row['disk']['busy_ms'], 10)

class ResourceCollectionTests(unittest.IsolatedAsyncioTestCase):
    def sample(self):
        """Một mẫu proc tổng hợp, không đọc process hay DB thật của người dùng."""
        return {'mono': time.monotonic(), 'processes': {
            'C': {'start_ticks': 1, 'cpu_seconds': 0, 'rss_bytes': 4096},
            'Node': {'start_ticks': 2, 'cpu_seconds': 0, 'rss_bytes': 8192}}}

    async def test_completed_collection_writes_samples(self):
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / 'resources.json'
            with patch('resources.asyncio.to_thread', new=AsyncMock(return_value=self.sample())):
                report = await collect({'C': 11, 'Node': 12}, 'eth0', 'vda',
                                       Path(temporary) / 'test.sqlite3', 0, 'a' * 32, output)
            self.assertEqual(json.loads(output.read_text()), report)
            self.assertEqual(report['status'], 'PASS')
            self.assertEqual(report['samples'][0]['total_rss_bytes'], 12288)

    async def test_sampling_error_keeps_completed_samples(self):
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / 'resources.json'
            with patch('resources.asyncio.to_thread', new=AsyncMock(
                    side_effect=[self.sample(), ProcessLookupError('fixture process ended')])):
                report = await collect({'C': 11, 'Node': 12}, 'eth0', 'vda',
                                       Path(temporary) / 'test.sqlite3', 1, 'a' * 32, output)
            self.assertEqual(json.loads(output.read_text()), report)
            self.assertEqual(report['status'], 'FAIL')
            self.assertEqual(report['error'], 'ProcessLookupError')
            self.assertEqual(len(report['samples']), 1)

    async def test_workload_failure_and_sampler_cancel_preserve_both_results(self):
        """Workload FAIL không mất mẫu, cancellation vẫn truyền lại và không thành PASS."""
        sampled = asyncio.Event()

        async def take_sample(*args):
            sampled.set()
            return self.sample()

        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / 'resources.json'
            with patch('resources.asyncio.to_thread', new=AsyncMock(side_effect=take_sample)):
                sampler = asyncio.create_task(collect({'C': 11, 'Node': 12}, 'eth0', 'vda',
                    Path(temporary) / 'test.sqlite3', 60, 'a' * 32, output))
                with self.assertRaisesRegex(RuntimeError, 'fixture workload failed'):
                    try:
                        await asyncio.wait_for(sampled.wait(), 2)
                        raise RuntimeError('fixture workload failed')
                    finally:
                        sampler.cancel()
                        cleanup = await asyncio.gather(sampler, return_exceptions=True)
                self.assertIsInstance(cleanup[0], asyncio.CancelledError)
                self.assertTrue(sampler.cancelled())
            report = json.loads(output.read_text())
            self.assertEqual(report['run_id'], 'a' * 32)
            self.assertEqual(report['status'], 'FAIL')
            self.assertEqual(report['error'], 'CANCELLED')
            self.assertEqual(len(report['samples']), 1)
            self.assertEqual(report['samples'][0]['total_rss_bytes'], 12288)
            self.assertIn('ended_at', report)


class BackgroundTests(unittest.IsolatedAsyncioTestCase):
    async def test_background_events_have_separate_lanes_and_barrier_deadline(self):
        # Chỉ một bot, phase 0 cho refresh ở 2s và ping ở 3s; không đụng slot save.
        plan = small_plan(1)
        plan['bots'][0]['phase_seconds'] = 0
        schedule = Schedule(plan, duration=3.2, interval=1)
        labels = []
        class Peer:
            bot_id = 1
            measurement = {}
            async def request(self, kind, body):
                labels.append(kind)
                await asyncio.sleep(.02)
        async def save(index):
            labels.append('save')
            await asyncio.sleep(.02)
        async def read():
            labels.append('room.get')
            await asyncio.sleep(.02)
        await schedule.run_bot(Peer(), save, read, remaining_ms=20000)
        # Phase 0 save tại 2 và 3 sẽ cùng hạn với background; pending phải được báo,
        # không được tự gửi song song hoặc bỏ background mà vẫn nói đạt.
        result = schedule.summary()
        self.assertEqual(len(schedule.records), 6)
        self.assertEqual(result['status'], 'FAIL')
        self.assertTrue(any(row['code'] == 'PENDING' for row in schedule.records))
        schedule = Schedule(small_plan(1))
        with self.assertRaises(ValueError):
            # 905000ms trước khoảng delay release .1s không đủ 905s tại T0.
            await schedule.ready(905000)

class ReportGateTests(unittest.TestCase):
    def fixture(self, profile='mixed', bursts=False):
        """Fixture protocol/timing, không giả DB/runtime; riêng test điều kiện báo cáo."""
        from report import apply_schedule_report
        plan = make_plan(profile, 42)
        if bursts:
            plan['burst_save_offsets'] = [20]
        schedule = Schedule(plan)
        trace = []
        for bot in plan['bots']:
            for offset, phase, slot in schedule.timeline(bot['bot_id']):
                kind = {'steady': 'answer.save', 'burst-save': 'answer.save',
                        'read': 'room.get', 'ping': 'sys.ping'}[phase]
                identifier = f'{len(trace) + 1:032x}'
                trace.append({'bot_id': bot['bot_id'], 'group': bot['group'], 'phase': phase, 'slot': slot,
                    'type': kind, 'request_id': identifier, 'logical_id': identifier, 'operation_id': identifier,
                    'attempt': 1, 'sent': True, 'status': 'ACK', 'code': None,
                    'start_mono': offset, 'end_mono': offset + .001})
                schedule.records.append({'bot_id': bot['bot_id'], 'group': bot['group'], 'phase': phase,
                                         'slot': slot, 'status': 'DONE', 'lag_ms': 0, 'code': None})
        bots = [{'bot_id': bot['bot_id'], 'status': 'PASS', 'exam': {'start_sent_mono': -1,
                 'items_ready_mono': 0, 'items_payload_bytes': 30000}} for bot in plan['bots']]
        return schedule, {'status': 'PASS', 'trace': trace, 'bots': bots}, apply_schedule_report

    def test_one_slow_group_fails_even_when_aggregate_percentiles_pass(self):
        schedule, report, apply = self.fixture()
        for row in report['trace']:
            if row['bot_id'] == 31 and row['phase'] == 'steady':
                row['end_mono'] = row['start_mono'] + .4
        result = apply(report, schedule)
        self.assertEqual(result['steady']['latency_gate'], 'PASS')
        self.assertEqual(result['steady']['groups']['room_b']['latency_gate'], 'FAIL')
        self.assertEqual(result['status'], 'FAIL')

    def test_background_cannot_be_omitted_and_burst_never_counts_as_steady(self):
        schedule, report, apply = self.fixture('steady50', bursts=True)
        result = apply(report, schedule)
        self.assertEqual(result['status'], 'PASS')
        self.assertEqual(result['steady']['logical_operations'], 9000)
        self.assertEqual(len([row for row in result['trace'] if row['phase'] == 'burst-save']), 50)
        self.assertEqual(result['bursts'][0]['status'], 'PASS')
        schedule, report, apply = self.fixture('steady50')
        report['trace'] = [row for row in report['trace'] if row['phase'] != 'read']
        self.assertEqual(apply(report, schedule)['status'], 'FAIL')

    def test_login_profile_does_not_invent_missing_steady_saves(self):
        from report import apply_schedule_report
        plan = make_plan('login-burst', 42)
        schedule = Schedule(plan)
        self.assertEqual(schedule.slots(1), [])
        trace = [dict(bot_id=index + 1, type='auth.login', sent=True, status='ACK',
                      start_mono=1 + index * .001, end_mono=2 + index * .001)
                 for index in range(50)]
        result = apply_schedule_report({'status': 'PASS', 'trace': trace}, schedule)
        self.assertEqual(result['auth_burst']['status'], 'PASS')
        self.assertEqual(result['schedule']['status'], 'NOT_RUN')
        self.assertEqual(result['schedule']['expected'], 0)
        self.assertEqual(result['status'], 'PASS')

    def test_missing_new_write_commit_trace_blocks_measurement(self):
        metrics = MetricTests().metrics()
        for row in metrics:
            if row['stage'] not in ('node_dispatch', 'commit_done', 'node_response'):
                row['source'] = 'C'
        report = MetricTests().report()
        report['trace'][0].update(operation_id='c'*32, effect='APPLIED', replayed=False)
        without_commit = [row for row in metrics if row['stage'] != 'commit_done']
        self.assertEqual(enrich(report, without_commit, 0)['server_metrics']['status'], 'BLOCKED')
        self.assertEqual(enrich(report, metrics, 0)['server_metrics']['correlated_commits'], 1)
