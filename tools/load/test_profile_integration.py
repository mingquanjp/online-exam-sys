"""Kiểm runner/scheduler/trace trên server C→BP→Node→SQLite thật, DB seed tạm."""
import asyncio
from contextlib import closing
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from driver import EXAM_CONFIG, run, exam_behavior
from report import enrich, read_metrics
from schedule import Schedule, make_plan
from verify_exam import verify

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'tests'))
from launcher_test import wait_for


class ProfileIntegrationTests(unittest.TestCase):
    def test_scheduled_saves_and_cross_process_metrics(self):
        binary = ROOT / 'build/dev/bin/exam-server'
        with tempfile.TemporaryDirectory(prefix='exam-profile-') as temp:
            directory = Path(temp)
            with socket.socket() as probe:
                probe.bind(('127.0.0.1', 0))
                port = probe.getsockname()[1]
            config = directory / 'server.json'
            config.write_text(json.dumps({'bind_host': '127.0.0.1', 'port': port,
                'database_path': str(directory / 'test.sqlite3'), 'log_directory': str(directory / 'logs'),
                'node_executable': shutil.which('node'),
                'business_entry_path': str(ROOT / 'apps/business/dist/main.js')}))
            password = secrets.token_urlsafe(16)
            seeded = subprocess.run([str(binary), '--seed', 'S', '--config', str(config)],
                                    input=f'{secrets.token_urlsafe(16)}\n{password}\n', text=True,
                                    capture_output=True, timeout=45)
            self.assertEqual(seeded.returncode, 0, 'temporary seed failed')
            run_id = secrets.token_hex(16)
            child = subprocess.Popen([str(binary), '--config', str(config)],
                                     env={**os.environ, 'EXAM_LOAD_RUN_ID': run_id},
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            grouped_report = None
            deadline_report = None
            try:
                def ready():
                    """Probe listener test, không tạo hoặc sửa dữ liệu."""
                    try:
                        with socket.create_connection(('127.0.0.1', port), timeout=.1):
                            return True
                    except OSError:
                        return False
                wait_for(ready)
                for dataset, duration, interval, expected_saves, questions, scenario in [
                    ('S', 6, 1, 30, 30, None), ('M', 6, 1, 30, 100, None),
                    ('S', 6, 1, 0, 30, 'burst-submit'), ('S', 6, 1, None, 30, 'deadline')]:
                    with self.subTest(dataset=dataset, scenario=scenario):
                        auth_load = dataset == 'S' and scenario is None
                        plan = make_plan('steady50', 12, dataset, bots=5, auth_load=auth_load)
                        if scenario is not None:
                            plan['scenario'] = scenario
                        auth_accounts = None
                        if auth_load:
                            # Rút lịch qua API test; không mở cờ CLI giảm thời lượng nghiệm thu.
                            plan['auth_load']['offsets'] = [.5, 2.5, 4.5]
                            auth_accounts = [f'seed_user_{index:02d}' for index in range(6, 16)]
                        # Chỉ kiểm config M 100 câu trên seed S hợp lệ, không nghiệm thu max-text M.
                        schedule = Schedule(plan, duration=duration, interval=interval)
                        accounts = [f'seed_user_{index:02d}' for index in range(1, 6)]
                        groups = None
                        if auth_load:
                            groups = [{'kind': 'EXAM', 'bots': count, 'config': EXAM_CONFIG} for count in (2, 3)]
                        if scenario is not None:
                            config_case = EXAM_CONFIG
                            if scenario == 'deadline':
                                config_case = {**EXAM_CONFIG, 'duration_seconds': 60}
                            groups = [{'kind': 'EXAM', 'bots': 5, 'config': config_case}]
                        report = asyncio.run(run('127.0.0.1', port, accounts, password, schedule=schedule,
                                                 behavior=exam_behavior(schedule), run_id=run_id,
                                                 groups=groups, auth_accounts=auth_accounts))
                        self.assertEqual(report['status'], 'PASS', {
                            'bots': [{key: row[key] for key in ('bot_id', 'status', 'code')} for row in report['bots']],
                            'schedule': report['schedule'], 'steady': report.get('steady'),
                            'auth': report.get('auth_load'), 'auth_slots': report.get('auth_slots'),
                            'errors': [row for row in report['trace'] if row['status'] != 'ACK']})
                        if scenario == 'burst-submit':
                            self.assertEqual(report['bursts'][0]['status'], 'PASS')
                            self.assertEqual(report['schedule']['status'], 'NOT_RUN')
                        else:
                            lane = 'steady'
                            if scenario == 'deadline':
                                lane = 'deadline_load'
                                expected_saves = report['schedule']['expected']
                                self.assertEqual(report['deadline']['write_lock'], 'PASS')
                                self.assertFalse(any(row['type'] in ('attempt.submit', 'room.end') for row in report['trace']))
                            self.assertEqual(report[lane]['logical_operations'], expected_saves)
                            self.assertEqual(report[lane]['outcomes'], {'ACK': expected_saves})
                            self.assertTrue(report['schedule']['preview'])
                            self.assertEqual(report[lane]['latency_gate'], 'NOT_RUN')
                        for bot in report['bots']:
                            self.assertEqual(bot['exam']['questions'], questions)
                            self.assertGreater(bot['exam']['items_payload_bytes'], 0)
                        if auth_load:
                            grouped_report = report
                            self.assertEqual([bot['exam']['group_id'] for bot in report['bots']], [1, 1, 2, 2, 2])
                            self.assertEqual(len({bot['exam']['room_id'] for bot in report['bots']}), 2)
                            self.assertTrue(any(row.get('phase') == 'read' for row in report['trace']))
                            self.assertTrue(any(row.get('phase') == 'ping' for row in report['trace']))
                            self.assertEqual(report['auth_load']['status'], 'PASS', report.get('auth_slots'))
                            self.assertEqual(report['auth_load']['outcomes'], {'ACK': 3})
                            self.assertEqual(len(report['bots']), 5)
                            self.assertTrue(all(row['activity_none'] for row in report['auth_slots']))
                        if scenario is not None:
                            self.assertEqual(report['start_to_last_page']['status'], 'PASS')
                        if scenario == 'deadline':
                            deadline_report = report
            finally:
                child.send_signal(signal.SIGTERM)
                child.wait(timeout=15)
            self.assertEqual(child.returncode, 0)
            self.assertIsNotNone(grouped_report)
            self.assertIsNotNone(deadline_report)
            with closing(sqlite3.connect(f'{(directory / "test.sqlite3").as_uri()}?mode=ro', uri=True)) as db:
                db.row_factory = sqlite3.Row
                # Dừng server trước đối soát; nhóm auth không được tạo bài hoặc activity.
                for index in range(6, 16):
                    for table in ('attempts', 'user_activity'):
                        count = db.execute(f'''SELECT COUNT(*) FROM {table} a JOIN users u ON u.id = a.user_id
                            WHERE u.username_key = ?''', (f'seed_user_{index:02d}',)).fetchone()[0]
                        self.assertEqual(count, 0, (table, index))
                checked = verify(db, grouped_report)
                deadline_checked = verify(db, deadline_report)
            self.assertEqual(checked['status'], 'PASS', checked['failures'])
            self.assertEqual(deadline_checked['status'], 'PASS', deadline_checked['failures'])
            metrics, invalid = read_metrics(directory / 'logs', run_id)
            enriched = enrich(report, metrics, invalid)
            self.assertEqual(invalid, 0)
            # Logger có quyền drop: coverage thiếu phải BLOCKED, không giả PASS để đủ AC.
            stages = {row['stage'] for row in metrics}
            for stage in ['net_frame', 'bp_enqueue', 'bp_sent', 'node_dispatch', 'commit_done',
                          'node_response', 'bp_response', 'tcp_enqueue', 'auth_running']:
                self.assertIn(stage, stages)
            self.assertGreater(len([row for row in metrics if row['stage'] == 'commit_done']), 0)
            self.assertNotIn(password, json.dumps(enriched))
            measured_deadline = enrich(deadline_report, metrics, invalid)
            self.assertEqual(measured_deadline['deadline']['commit']['status'], 'PASS')
            self.assertEqual(enriched['acceptance']['AC-16'], 'NOT_RUN')
            if any(count != enriched['server_metrics']['expected_correlated_requests']
                   for count in enriched['server_metrics']['coverage'].values()):
                self.assertEqual(enriched['server_metrics']['status'], 'BLOCKED')
