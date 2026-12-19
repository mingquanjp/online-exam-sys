#!/usr/bin/env python3
"""Đối soát ca SCRUM-52 từ report 5 bot và SQLite test đã dừng."""
import argparse
from collections import Counter
from contextlib import closing
from decimal import Decimal, ROUND_HALF_UP
import hashlib
import json
from pathlib import Path
import sqlite3
import sys


CONFIG_FIELDS = ('topic_id', 'easy_count', 'medium_count', 'hard_count', 'duration_seconds')
DIFFICULTIES = ('EASY', 'MEDIUM', 'HARD')
ANSWER_FIELDS = ('position', 'selected_option', 'revision', 'saved_at')
SUBMIT_FIELDS = ('state', 'finalized_at', 'finalize_reason')


def db_id(value):
    """Đọc ID int64 dạng chuỗi của giao thức, không nhận số float hoặc ID làm tròn."""
    if not isinstance(value, str) or not value.isascii() or not value.isdecimal() or len(value) > 19:
        raise ValueError('Invalid ID')
    number = int(value)
    if not 0 < number <= 2**63 - 1 or str(number) != value:
        raise ValueError('Invalid ID')
    return number


def score_text(correct, total):
    """Tự tính thang 10, làm tròn half-up tới hai chữ số."""
    return str((Decimal(10 * correct) / total).quantize(Decimal('.01'), rounding=ROUND_HALF_UP))


def verify(db, trace):
    """Đọc một snapshot SQLite và trả lỗi theo ID/vị trí, không đính kèm dữ liệu thi."""
    bots = trace['bots']
    if (trace['status'] != 'PASS' or trace['acceptance']['full_exam'] != 'PASS' or len(bots) != 5
            or {bot['bot_id'] for bot in bots} != set(range(1, 6))
            or any(bot['status'] != 'PASS' for bot in bots)):
        raise ValueError('Report is not a completed five-bot exam')

    exams = {bot['bot_id']: bot['exam'] for bot in bots}
    room_id = db_id(exams[1]['room_id'])
    attempt_ids = {db_id(exam['attempt_id']) for exam in exams.values()}
    users = {db_id(exam['user_id']) for exam in exams.values()}
    if len(attempt_ids) != 5 or len(users) != 5 or any(db_id(exam['room_id']) != room_id for exam in exams.values()):
        raise ValueError('Report mixes rooms, attempts or users')
    config = trace['exam_config']
    topic = None
    if config['topic_id'] is not None:
        topic = db_id(config['topic_id'])
    counts = {name: config[f'{name.lower()}_count'] for name in DIFFICULTIES}
    total = sum(counts.values())
    if not 1 <= total <= 100:
        raise ValueError('Invalid question count')

    failures, scores = [], []
    checked = {'attempts': 0, 'snapshot_items': 0, 'latest_save_acks': 0}

    if [row[0] for row in db.execute('PRAGMA integrity_check')] != ['ok']:
        failures.append({'code': 'INTEGRITY'})
    if db.execute('PRAGMA foreign_key_check').fetchone() is not None:
        failures.append({'code': 'FOREIGN_KEYS'})
    room = db.execute('SELECT * FROM rooms WHERE id = ?', (room_id,)).fetchone()
    if room is None or room['state'] != 'ENDED' or room['owner_id'] != db_id(exams[1]['user_id']):
        failures.append({'code': 'ROOM'})
    expected_config = (topic, *(counts[name] for name in DIFFICULTIES), config['duration_seconds'])
    if room is not None and tuple(room[key] for key in CONFIG_FIELDS) != expected_config:
        failures.append({'code': 'ROOM_CONFIG'})
    roster = {row[0] for row in db.execute('SELECT user_id FROM room_members WHERE room_id = ?', (room_id,))}
    attempts = {row['id']: row for row in db.execute('SELECT * FROM attempts WHERE room_id = ?', (room_id,))}
    if roster != users or attempts.keys() != attempt_ids:
        failures.append({'code': 'ROSTER'})
    if db.execute('SELECT 1 FROM user_activity WHERE room_id = ? LIMIT 1', (room_id,)).fetchone() is not None:
        failures.append({'code': 'ACTIVITY'})

    acked = {(row['bot_id'], row['type'], row['request_id'], row['operation_id'])
             for row in trace['trace'] if row['status'] == 'ACK'}
    positions = set(range(1, total + 1))
    for bot_id, exam in exams.items():
        attempt_id = db_id(exam['attempt_id'])
        user_id = db_id(exam['user_id'])
        attempt = attempts.get(attempt_id)
        issue = {'bot_id': bot_id, 'attempt_id': attempt_id}
        if attempt is None or attempt['user_id'] != user_id or attempt['kind'] != 'EXAM':
            failures.append({'code': 'ATTEMPT_OWNER', **issue})
            continue
        checked['attempts'] += 1
        if (attempt['total_count'] != total or exam['questions'] != total
                or tuple(attempt[key] for key in CONFIG_FIELDS) != expected_config
                or (room is not None and (attempt['started_at'], attempt['deadline_at']) !=
                    (room['started_at'], room['deadline_at']))):
            failures.append({'code': 'ATTEMPT_CONFIG', **issue})
        if db.execute('SELECT 1 FROM user_activity WHERE user_id = ?', (user_id,)).fetchone() is not None:
            failures.append({'code': 'ACTIVITY', **issue})

        items = list(db.execute('SELECT * FROM attempt_items WHERE attempt_id = ? ORDER BY position', (attempt_id,)))
        checked['snapshot_items'] += len(items)
        if ({item['position'] for item in items} != positions
                or len({item['source_question_id'] for item in items}) != total
                or dict(Counter(item['difficulty'] for item in items)) != {k: v for k, v in counts.items() if v}
                or (topic is not None and any(item['topic_id'] != topic for item in items))):
            failures.append({'code': 'SNAPSHOT_SHAPE', **issue})
        public_items = [{'position': item['position'], 'topic_name': item['topic_name_snapshot'],
                         'difficulty': item['difficulty'], 'prompt': item['prompt_snapshot'],
                         'options': {choice: item[f'option_{choice.lower()}_snapshot'] for choice in 'ABCD'}}
                        for item in items]
        # Cùng dạng JSON chuẩn hóa với driver, chỉ so digest của phần client nhìn thấy.
        digest = hashlib.sha256(json.dumps(public_items, sort_keys=True).encode()).hexdigest()
        if digest != exam['snapshot_sha256']:
            failures.append({'code': 'SNAPSHOT_CONTENT', **issue})
        # Kho có thể đã sửa. Chỉ đối chiếu nội dung với đúng version vẫn còn trong kho.
        different = db.execute("""
            SELECT i.position FROM attempt_items i JOIN questions q ON q.id = i.source_question_id
            WHERE i.attempt_id = ? AND (i.source_version > q.version OR (i.source_version = q.version AND
                (i.topic_id <> q.topic_id OR i.difficulty <> q.difficulty OR i.prompt_snapshot <> q.prompt
                OR i.option_a_snapshot <> q.option_a OR i.option_b_snapshot <> q.option_b
                OR i.option_c_snapshot <> q.option_c OR i.option_d_snapshot <> q.option_d
                OR i.correct_option_snapshot <> q.correct_option)))
            """, (attempt_id,))
        for row in different:
            failures.append({'code': 'SNAPSHOT_SOURCE', **issue, 'position': row[0]})

        ledger = {row['operation_id']: (row['operation_type'], json.loads(row['receipt']))
                  for row in db.execute("""SELECT operation_id, operation_type, receipt FROM operations
                    WHERE user_id = ? AND resource_id = ? AND operation_type IN ('answer.save', 'attempt.submit')""",
                                        (user_id, attempt_id))}
        answers = {row['position']: {key: row[key] for key in ANSWER_FIELDS}
                   for row in db.execute('SELECT * FROM answers WHERE attempt_id = ?', (attempt_id,))}
        latest = exam['latest_save_acks']
        # Đối chiếu trace để phát hiện report chọn nhầm ACK cũ cho cùng vị trí.
        latest_acked_revisions = {}
        for ack_bot, operation, _, operation_id in acked:
            if ack_bot != bot_id or operation != 'answer.save':
                continue
            committed = ledger.get(operation_id)
            if committed is None or committed[0] != operation:
                failures.append({'code': 'SAVE_RECEIPT', **issue})
                continue
            receipt = committed[1]
            position = receipt['position']
            latest_acked_revisions[position] = max(
                latest_acked_revisions.get(position, 0), receipt['revision'])
        if len(latest) != total or {ack['position'] for ack in latest} != positions or answers.keys() != positions:
            failures.append({'code': 'ANSWER_COUNT', **issue})
        for ack in latest:
            position = ack['position']
            if type(position) is not int or position not in positions:
                raise ValueError('Invalid ACK position')
            expected = {key: ack[key] for key in ANSWER_FIELDS}
            receipt = ('answer.save', {'attempt_id': str(attempt_id), **expected})
            answer = answers.get(position)
            same = answer == expected
            # Revision mới hơn hợp lệ nếu có receipt đã commit khớp giá trị hiện tại của đúng bài/chủ.
            if answer is not None and answer['revision'] > expected['revision']:
                same = ('answer.save', {'attempt_id': str(attempt_id), **answer}) in ledger.values()
            if ((bot_id, 'answer.save', ack['request_id'], ack['operation_id']) not in acked
                    or latest_acked_revisions.get(position) != expected['revision']
                    or ledger.get(ack['operation_id']) != receipt or not same):
                failures.append({'code': 'ANSWER_ACK', **issue, 'position': position})
            checked['latest_save_acks'] += 1

        submitted = exam['submit_ack']
        final = {'attempt_id': str(attempt_id), **{key: attempt[key] for key in SUBMIT_FIELDS}}
        if (final['state'] != 'FINALIZED' or final['finalize_reason'] != 'EARLY_SUBMIT'
                or any(submitted[key] != value for key, value in final.items())
                or (bot_id, 'attempt.submit', submitted['request_id'], submitted['operation_id']) not in acked
                or ledger.get(submitted['operation_id']) != ('attempt.submit', final)):
            failures.append({'code': 'SUBMIT_ACK', **issue})
        correct = sum(answers.get(item['position'], {}).get('selected_option') == item['correct_option_snapshot']
                      for item in items)
        score = {'correct_count': correct, 'total_count': total, 'score_text': score_text(correct, total)}
        if attempt['correct_count'] != correct or exam['published_score'] != score:
            failures.append({'code': 'SCORE', **issue})
        scores.append({**issue, **score})

    return {'status': 'FAIL' if failures else 'PASS', 'room_id': room_id, 'checked': checked,
            'scores': scores, 'failures': failures}


def main():
    """Mở DB bằng URI mode=ro. In JSON đã lọc và trả 0 khi toàn bộ đối soát đạt."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--db', required=True, type=Path)
    parser.add_argument('--trace', required=True, type=Path)
    args = parser.parse_args()
    try:
        trace = json.loads(args.trace.read_text(encoding='utf-8'))
        with closing(sqlite3.connect(args.db.resolve().as_uri() + '?mode=ro', uri=True)) as db:
            db.row_factory = sqlite3.Row
            db.execute('BEGIN')
            report = verify(db, trace)
    except (OSError, sqlite3.Error, KeyError, TypeError, ValueError, OverflowError):
        print(json.dumps({'status': 'FAIL', 'failures': [{'code': 'INVALID_INPUT_OR_DATABASE'}]}))
        return 2
    print(json.dumps(report, indent=2))
    return int(report['status'] != 'PASS')


if __name__ == '__main__':
    sys.exit(main())
