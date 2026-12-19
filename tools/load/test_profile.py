"""Fixture SQLite theo schema thật cho các nhóm lớn, không đo tải mạng."""
from contextlib import closing
import asyncio
import hashlib
import json
from pathlib import Path
import sqlite3
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

from driver import profile_behavior
from load_profile import validate_groups
from verify_exam import receipt_fingerprint, verify

ROOT = Path(__file__).resolve().parents[2]
MIGRATIONS = ROOT / 'db/migrations'
CONFIG = {'topic_id': '1', 'easy_count': 1, 'medium_count': 0, 'hard_count': 0, 'duration_seconds': 60}


def completed_profile(db, groups):
    """Tạo một câu đã trả lời cho mỗi bài; report chỉ có metadata công khai."""
    for file in ('user-room-storage.sql', 'exam-storage.sql'):
        db.executescript((MIGRATIONS / file).read_text(encoding='utf-8'))
    db.execute('PRAGMA foreign_keys = ON')
    db.execute("INSERT INTO topics (id, name, name_key, created_at, updated_at) VALUES (1, 'TCP', 'TCP', 0, 0)")
    count = sum(group['bots'] for group in groups)
    db.executemany('INSERT INTO users (id, username_key, display_name, password_hash, created_at) VALUES (?, ?, ?, ?, 0)',
                   [(n, f'bot_{n}', f'Bot {n}', 'fixture') for n in range(1, count + 1)])
    db.execute("""INSERT INTO questions (id, topic_id, difficulty, prompt, option_a, option_b,
                    option_c, option_d, correct_option, updated_by, updated_at)
                  VALUES (1, 1, 'EASY', 'Fixture', '1', '2', '3', '4', 'A', 1, 0)""")
    snapshot = [{'position': 1, 'topic_name': 'TCP', 'difficulty': 'EASY',
                 'prompt': 'Fixture', 'options': dict(zip('ABCD', '1234'))}]
    digest = hashlib.sha256(json.dumps(snapshot, sort_keys=True).encode()).hexdigest()
    report = {'status': 'PASS', 'acceptance': {'full_exam': 'PASS'}, 'groups': groups,
              'run_id': 'b' * 32, 'bots': [], 'trace': []}
    start = 1
    for group_id, group in enumerate(groups, start=1):
        end = start + group['bots']
        room = None
        if group['kind'] == 'EXAM':
            room = group_id
            db.execute("""INSERT INTO rooms (id, owner_id, name, topic_id, easy_count, medium_count, hard_count,
                          duration_seconds, state, created_at, waiting_expires_at, started_at, deadline_at, ended_at)
                          VALUES (?, ?, 'Fixture', 1, 1, 0, 0, 60, 'ENDED', 0, 1800000, 100, 60100, 300)""",
                       (room, start))
        for bot_id in range(start, end):
            if room is not None:
                db.execute('INSERT INTO room_members VALUES (?, ?, 0)', (room, bot_id))
            db.execute("""INSERT INTO attempts (id, user_id, room_id, kind, state, topic_id, easy_count, medium_count,
                          hard_count, duration_seconds, total_count, started_at, deadline_at,
                          finalized_at, finalize_reason, correct_count)
                          VALUES (?, ?, ?, ?, 'FINALIZED', 1, 1, 0, 0, 60, 1, 100, 60100, 300, 'EARLY_SUBMIT', 1)""",
                       (bot_id, bot_id, room, group['kind']))
            db.execute("""INSERT INTO attempt_items VALUES (?, 1, 1, 1, 1, 'TCP', 'EASY', 'Fixture', '1', '2', '3', '4', 'A')""",
                       (bot_id,))
            db.execute("INSERT INTO answers VALUES (?, 1, 'A', 1, 200)", (bot_id,))
            answer = dict(attempt_id=str(bot_id), position=1, selected_option='A', revision=1, saved_at=200)
            submit = dict(attempt_id=str(bot_id), state='FINALIZED', finalized_at=300, finalize_reason='EARLY_SUBMIT')
            events = []
            for index, (method, body) in enumerate((('answer.save', answer), ('attempt.submit', submit)), start=1):
                operation = f'{index:032x}'
                request = f'{bot_id * 2 + index:032x}'
                db.execute('INSERT INTO operations VALUES (?, ?, ?, ?, ?, ?, 300)',
                           (bot_id, operation, method, bot_id, receipt_fingerprint(method, body), json.dumps(body)))
                report['trace'].append({'status': 'ACK', 'bot_id': bot_id, 'type': method,
                                        'operation_id': operation, 'request_id': request})
                events.append({**body, 'operation_id': operation, 'request_id': request})
            exam = {'attempt_id': str(bot_id), 'user_id': str(bot_id), 'room_id': None,
                    'group_id': group_id, 'questions': 1, 'snapshot_sha256': digest,
                    'published_score': {'correct_count': 1, 'total_count': 1, 'score_text': '10.00'},
                    'latest_save_acks': events[:1], 'submit_ack': events[1]}
            if room is not None:
                exam['room_id'] = str(room)
            report['bots'].append({'bot_id': bot_id, 'status': 'PASS', 'exam': exam})
        start = end
    return report


class ProfileTests(unittest.TestCase):
    def test_save_fingerprint_matches_protocol_vector(self):
        """Đối chiếu receipt revision 1 với vector request expected_revision 0."""
        path = ROOT / 'tests/fixtures/validation/canonical-vectors.json'
        vector = next(row for row in json.loads(path.read_text(encoding='utf-8')) if row['type'] == 'answer.save')
        receipt = {'attempt_id': '101', 'position': 1, 'selected_option': 'B', 'revision': 1, 'saved_at': 200}
        self.assertEqual(receipt_fingerprint('answer.save', receipt), vector['sha256'])

    def test_verifier_rejects_wrong_save_and_submit_fingerprints(self):
        """Chỉ đổi fingerprint trong ledger; giữ nguyên receipt, đáp án và điểm."""
        for operation in ('answer.save', 'attempt.submit'):
            with self.subTest(operation=operation), closing(sqlite3.connect(':memory:')) as db:
                db.row_factory = sqlite3.Row
                trace = completed_profile(db, [{'kind': 'EXAM', 'bots': 1, 'config': CONFIG}])
                self.assertEqual(verify(db, trace)['status'], 'PASS')
                db.execute('UPDATE operations SET payload_fingerprint = ? WHERE operation_type = ?',
                           ('f' * 64, operation))
                result = verify(db, trace)
                self.assertEqual(result['status'], 'FAIL')
                self.assertEqual([(issue['code'], issue['operation_type']) for issue in result['failures']],
                                 [('OPERATION_FINGERPRINT', operation)])

    def test_verifier_checks_50_49_and_mixed_groups(self):
        """Kiểm đủ mọi bài và phát hiện lỗi trong nhóm cuối, kể cả lượt luyện."""
        for sizes in ((50,), (49,), (30, 10, 10)):
            with self.subTest(sizes=sizes), closing(sqlite3.connect(':memory:')) as db:
                db.row_factory = sqlite3.Row
                groups = [{'kind': 'EXAM', 'bots': size, 'config': CONFIG} for size in sizes]
                if len(sizes) > 1:
                    groups[-1]['kind'] = 'PRACTICE'
                trace = completed_profile(db, groups)
                result = verify(db, trace)
                self.assertEqual(result['status'], 'PASS', result['failures'])
                self.assertEqual(result['run_id'], trace['run_id'])
                self.assertEqual([group['checked']['attempts'] for group in result['groups']], list(sizes))
                db.execute('UPDATE attempts SET correct_count = 0 WHERE id = ?', (sum(sizes),))
                result = verify(db, trace)
                self.assertEqual(result['status'], 'FAIL')
                self.assertEqual(result['failures'][0]['group_id'], len(sizes))
                self.assertEqual(result['failures'][0]['code'], 'SCORE')

    def test_profile_rejects_wrong_counts_and_config(self):
        """Sai kiểu, kích cỡ hoặc cấu hình bị chặn trước khi mở TCP."""
        group = {'kind': 'EXAM', 'bots': 50, 'config': CONFIG}
        self.assertEqual(validate_groups({'groups': [group]}, 50), [group])
        for invalid in ({**group, 'bots': 49}, {**group, 'kind': 'UNKNOWN'},
                        {**group, 'config': {**CONFIG, 'easy_count': True}},
                        {**group, 'config': {**CONFIG, 'easy_count': 101}}):
            with self.assertRaises(ValueError):
                validate_groups({'groups': [invalid]}, 50)


class BehaviorProfileTests(unittest.IsolatedAsyncioTestCase):
    async def test_profile_routes_50_49_and_mixed_bots(self):
        """Fixture kiểm phân nhóm; ca TCP thật kiểm behavior với hai phòng nhỏ."""
        for sizes in ((50,), (49,), (30, 10, 10)):
            with self.subTest(sizes=sizes), patch('driver.exam_behavior') as factory:
                groups = [{'kind': 'EXAM', 'bots': size, 'config': CONFIG} for size in sizes]
                if len(sizes) > 1:
                    groups[-1]['kind'] = 'PRACTICE'
                async def group_fixture(bot, context):
                    return {'attempt_id': str(bot.bot_id)}
                factory.return_value = group_fixture
                count = sum(sizes)
                behavior = profile_behavior(groups)
                context = {'barrier': asyncio.Barrier(count)}
                report = await asyncio.gather(*(behavior(SimpleNamespace(bot_id=n), context)
                                                for n in range(1, count + 1)))
                self.assertEqual([row['group_id'] for row in report],
                                 [group for group, size in enumerate(sizes, 1) for _ in range(size)])
                self.assertEqual([call.kwargs['group_barrier'].parties for call in factory.call_args_list], list(sizes))
                self.assertEqual(factory.call_args.kwargs['practice'], len(sizes) > 1)

    async def test_practice_uses_individual_attempt_contract(self):
        """Kiểm đường gọi practice theo contract, chuẩn bị cho khi T30 lên main."""
        attempt = {'attempt_id': '1', 'kind': 'PRACTICE', 'room_id': None,
                   'total_count': 1, 'writable': True}
        finalized = {'attempt_id': '1', 'state': 'FINALIZED', 'finalized_at': 300, 'finalize_reason': 'EARLY_SUBMIT'}
        item = {'position': 1, 'topic_name': 'TCP', 'difficulty': 'EASY',
                'prompt': 'Fixture', 'options': dict(zip('ABCD', '1234'))}
        published = {'attempt_id': '1', 'room_id': None,
                     'score': {'correct_count': 0, 'total_count': 1, 'score_text': '0.00'}}
        request = AsyncMock(side_effect=[
            {'body': {'attempt': attempt}},
            {'body': {'user': {'user_id': '1'}, 'activity': {'kind': 'PRACTICE', 'attempt_id': '1', 'room_id': None}}},
            {'body': {'attempt': attempt, 'answers': []}},
            {'body': {'attempt_id': '1', 'items': [item], 'has_more': False, 'next_after_position': None}},
            {'body': {'attempt': attempt, 'answers': []}},
            {'body': finalized, 'effect': 'APPLIED', 'replayed': False,
             'request_id': 'a' * 32, 'operation_id': 'b' * 32},
            {'body': {'result': published}},
        ])
        behavior = profile_behavior([{'kind': 'PRACTICE', 'bots': 1, 'config': CONFIG}], workload=AsyncMock())
        bot = SimpleNamespace(bot_id=1, request=request, measurement={}, group='practice', trace=[])
        report = await behavior(bot, {'barrier': asyncio.Barrier(1)})
        self.assertEqual(request.await_args_list[0].args, ('practice.start', {'config': CONFIG}))
        self.assertEqual([call.args[0] for call in request.await_args_list],
                         ['practice.start', 'state.get', 'attempt.get', 'attempt.items',
                          'attempt.get', 'attempt.submit', 'result.get'])
        self.assertIsNone(report['room_id'])
        self.assertEqual(report['published_score'], published['score'])
