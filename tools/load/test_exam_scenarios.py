"""Regression cho cổng nghiệm thu LT-03/04/05; fixture không thay run 50 người."""
import asyncio
from contextlib import closing
from copy import deepcopy
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

from driver import wait_for_deadline
from report import apply_schedule_report, enrich
from schedule import Schedule, make_plan, add_save_bursts
from test_profile import CONFIG, completed_profile
from verify_exam import verify


class ScenarioTests(unittest.TestCase):
    def test_bursts_keep_all_slots_and_choose_phase_before_runtime(self):
        plan = make_plan('steady50', 42)
        before = Schedule(plan)
        original = {bot['bot_id']: before.timeline(bot['bot_id']) for bot in plan['bots']}
        add_save_bursts(plan)
        self.assertEqual(len(plan['burst_save_offsets']), 20)
        self.assertEqual(plan['expected_saves'], 9000)
        after = Schedule(plan)
        for bot_id, events in original.items():
            self.assertEqual([row for row in after.timeline(bot_id) if row[1] != 'burst-save'], events)
            for offset, _, _ in events:
                self.assertTrue(all(abs(offset - burst) * 1000 >= plan['burst_clearance_ms'] - .001
                                    for burst in plan['burst_save_offsets']))
        repeated = make_plan('steady50', 42)
        add_save_bursts(repeated)
        self.assertEqual(plan, repeated)

    def burst_report(self):
        """Chỉ mô phỏng kết quả đo, không gọi là ACK từ sản phẩm."""
        plan = make_plan('steady50', 42, bots=5)
        plan['scenario'] = 'burst-submit'
        schedule = Schedule(plan)
        schedule.bursts = [{'phase': 'burst-submit', 'status': 'PASS'}]
        report = {'status': 'PASS', 'trace': [], 'bots': [
            {'bot_id': n, 'status': 'PASS', 'exam': {'start_sent_mono': 10,
             'items_ready_mono': 11, 'items_payload_bytes': 30720}}
            for n in range(1, 6)]}
        return schedule, report

    def test_start_needs_last_page_and_all_bots_not_just_start_ack(self):
        for fault in ('missing_page', 'late_page', 'failed_bot', 'different_start'):
            schedule, report = self.burst_report()
            last = report['bots'][-1]
            if fault == 'missing_page':
                del last['exam']['items_ready_mono']
            elif fault == 'late_page':
                last['exam']['items_ready_mono'] = 12.001
            elif fault == 'different_start':
                last['exam']['start_sent_mono'] = 10.01
            else:
                last['status'] = 'FAIL'
            result = apply_schedule_report(report, schedule)
            self.assertEqual(result['status'], 'FAIL', fault)
            self.assertEqual(result['start_to_last_page']['status'], 'FAIL', fault)
        schedule, report = self.burst_report()
        result = apply_schedule_report(report, schedule)
        self.assertEqual(result['status'], 'PASS')
        self.assertEqual(result['start_to_last_page']['completion_ms'], 1000)
        self.assertEqual(result['schedule']['status'], 'NOT_RUN')
        self.assertNotIn('steady', result)

    def test_submit_missing_or_failed_burst_is_not_pass(self):
        for bursts in ([], [{'status': 'FAIL'}], [{'status': 'PASS'}, {'status': 'PASS'}]):
            schedule, report = self.burst_report()
            schedule.bursts = bursts
            self.assertEqual(apply_schedule_report(report, schedule)['status'], 'FAIL')

    def test_deadline_missing_late_duplicate_or_wrong_source_metrics_not_pass(self):
        report = {'run_id': 'a' * 32, 'trace': [], 'plan': {'scenario': 'deadline'},
                  'deadline': {'write_lock': 'PASS'}}
        valid = {'run_id': 'a' * 32, 'source': 'Node', 'stage': 'deadline_commit',
                 'value': 900000000, 'mono_us': 900010000}
        for rows, expected in (([], 'BLOCKED'), ([valid, valid], 'BLOCKED'),
                               ([{**valid, 'source': 'C'}], 'BLOCKED'),
                               ([{**valid, 'mono_us': valid['value'] - 1}], 'FAIL'),
                               ([{**valid, 'mono_us': valid['value'] + 1000001}], 'FAIL'),
                               ([valid], 'PASS')):
            result = enrich(deepcopy(report), rows, 0)
            self.assertEqual(result['deadline']['commit']['status'], expected)
        result = enrich(deepcopy(report), [valid], 0)
        self.assertEqual(result['deadline']['commit']['latency_ms'], 10)
        self.assertEqual(result['server_metrics']['status'], 'BLOCKED', 'timer không thay trace request')

    def test_deadline_oracle_requires_timer_reason_and_no_submit_receipt(self):
        with closing(sqlite3.connect(':memory:')) as db:
            db.row_factory = sqlite3.Row
            report = completed_profile(db, [{'kind': 'EXAM', 'bots': 5, 'config': CONFIG}])
            db.execute("DELETE FROM operations WHERE operation_type = 'attempt.submit'")
            db.execute("UPDATE attempts SET finalize_reason = 'TIME_EXPIRED', finalized_at = deadline_at")
            db.execute('UPDATE rooms SET ended_at = deadline_at')
            report['trace'] = [row for row in report['trace'] if row['type'] != 'attempt.submit']
            for row in report['bots']:
                row['exam'].update(completion_mode='deadline', submit_ack=None)
            self.assertEqual(verify(db, report)['status'], 'PASS')
            # UTC lùi 25 ms không chứng minh timer chạy sớm; chỉ monotonic mới xét hạn.
            db.execute('UPDATE attempts SET finalized_at = deadline_at - 25')
            db.execute('UPDATE rooms SET ended_at = deadline_at - 25')
            self.assertEqual(verify(db, report)['status'], 'PASS')
            db.execute('UPDATE attempts SET finalized_at = finalized_at + 1 WHERE id = 5')
            self.assertIn('DEADLINE_ROOM', [row['code'] for row in verify(db, report)['failures']])
            db.execute('UPDATE attempts SET finalized_at = finalized_at - 1 WHERE id = 5')
            db.execute("UPDATE attempts SET finalize_reason = 'HOST_END' WHERE id = 5")
            self.assertIn('DEADLINE_FINALIZATION', [row['code'] for row in verify(db, report)['failures']])

    def test_cli_plans_and_rejects_incompatible_modes_before_connect(self):
        driver = Path(__file__).with_name('driver.py')
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / 'plan.json'
            for scenario, duration in [('burst-submit', 1200), ('deadline', 900)]:
                command = [sys.executable, str(driver), '--profile', 'steady50', '--scenario', scenario,
                           '--plan-only', '--output', str(output)]
                result = subprocess.run(command, capture_output=True, text=True, timeout=5)
                self.assertEqual(result.returncode, 0, result.stderr)
                plan = json.loads(output.read_text())
                self.assertEqual(plan['status'], 'NOT_RUN')
                self.assertEqual(plan['plan']['exam_duration_seconds'], duration)
                for invalid in (['--burst-save'], ['--dataset', 'M']):
                    result = subprocess.run(command + invalid, capture_output=True, text=True, timeout=5)
                    self.assertEqual(result.returncode, 2)


class DeadlineScheduleTests(unittest.IsolatedAsyncioTestCase):
    async def test_wait_does_not_add_ping_faster_than_net_rate(self):
        current = {'attempt': {'state': 'OPEN', 'remaining_ms': 1}}
        finalized = {'attempt': {'state': 'FINALIZED', 'remaining_ms': 0,
                                'writable': False, 'finalize_reason': 'TIME_EXPIRED'}}
        rejected = {'ok': False, 'effect': 'NONE', 'error': {'code': 'DEADLINE_EXCEEDED'}}
        bot = SimpleNamespace(request=AsyncMock(side_effect=[{'body': finalized}, rejected]),
                              group='exam', measurement={}, expected_errors={})
        with patch('driver.asyncio.sleep', new_callable=AsyncMock):
            await wait_for_deadline(bot, {'attempt_id': '1'}, 1, 5, current)
        self.assertEqual([call.args[0] for call in bot.request.await_args_list],
                         ['attempt.get', 'answer.save'])

    async def test_expired_write_must_be_none_and_cannot_be_called_a_submit(self):
        current = {'attempt': {'state': 'FINALIZED', 'remaining_ms': 0,
                              'writable': False, 'finalize_reason': 'TIME_EXPIRED'}}
        for applied in (False, True):
            reply = {'ok': False, 'effect': 'NONE', 'error': {'code': 'DEADLINE_EXCEEDED'}}
            if applied:
                reply = {'ok': True, 'effect': 'APPLIED'}
            bot = SimpleNamespace(request=AsyncMock(return_value=reply), group='exam',
                                  measurement={}, expected_errors={})
            if applied:
                with self.assertRaises(ValueError):
                    await wait_for_deadline(bot, {'attempt_id': '1'}, 1, 5, current)
            else:
                await wait_for_deadline(bot, {'attempt_id': '1'}, 1, 5, current)
            self.assertEqual(bot.request.await_args.args[0], 'answer.save')
            self.assertEqual(bot.request.await_args.args[1]['expected_revision'], 5)
            self.assertEqual(bot.expected_errors, {})
        bot = SimpleNamespace(request=AsyncMock())
        current['attempt']['finalize_reason'] = 'EARLY_SUBMIT'
        with self.assertRaises(ValueError):
            await wait_for_deadline(bot, {'attempt_id': '1'}, 1, 5, current)
        bot.request.assert_not_called()

    async def test_remaining_window_does_not_extend_deadline_or_claim_full_steady(self):
        plan = make_plan('steady50', 42, bots=5)
        plan['scenario'] = 'deadline'
        schedule = Schedule(plan)
        await asyncio.gather(*(schedule.ready(20000) for _ in range(5)))
        self.assertTrue(19 < schedule.duration < 20)
        self.assertTrue(schedule.preview)
        self.assertLessEqual(schedule.t0 + schedule.duration, min(schedule.deadlines))
        # Không bỏ trống cả một chu kỳ save 5 s ngay trước phép đo timer.
        last_due = max(schedule.t0 + offset for bot in plan['bots'] for offset in schedule.slots(bot['bot_id']))
        self.assertLess(min(schedule.deadlines) - last_due, 5)
