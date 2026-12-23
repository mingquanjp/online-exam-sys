#!/usr/bin/env python3
"""Đối soát profile TCP từ report và SQLite test đã dừng."""
import argparse
from collections import Counter, defaultdict
from contextlib import closing
from decimal import Decimal, ROUND_HALF_UP
import hashlib
import json
from pathlib import Path
import sqlite3
import sys
from load_profile import CONFIG_FIELDS, db_id, validate_config, validate_groups


DIFFICULTIES = ('EASY', 'MEDIUM', 'HARD')
ANSWER_FIELDS = ('position', 'selected_option', 'revision', 'saved_at')
SUBMIT_FIELDS = ('state', 'finalized_at', 'finalize_reason')


def score_text(correct, total):
    """Tự tính thang 10, làm tròn half-up tới hai chữ số."""
    return str((Decimal(10 * correct) / total).quantize(Decimal('.01'), rounding=ROUND_HALF_UP))


def receipt_fingerprint(kind, receipt):
    """Dựng lại request lưu/nộp từ receipt và băm JSON canonical theo 03 §10.2."""
    body = {'attempt_id': receipt['attempt_id']}
    if kind == 'answer.save':
        body.update(position=receipt['position'], selected_option=receipt['selected_option'],
                    expected_revision=receipt['revision'] - 1)
    canonical = json.dumps({'body': body, 'type': kind}, sort_keys=True, separators=(',', ':'), ensure_ascii=False)
    return hashlib.sha256(canonical.encode('utf-8')).hexdigest()


def verify_group(db, exams, config, kind, acks_by_bot, require_complete):
    """Đối soát một nhóm theo cấu hình và các ACK thật; dùng chung cho thi và luyện."""
    topic = None
    if config['topic_id'] is not None:
        topic = db_id(config['topic_id'])
    counts = {name: config[f'{name.lower()}_count'] for name in DIFFICULTIES}
    total = sum(counts.values())
    failures, scores = [], []
    checked = {'attempts': 0, 'snapshot_items': 0, 'latest_save_acks': 0}
    expected_config = (topic, *(counts[name] for name in DIFFICULTIES), config['duration_seconds'])
    room_id = None
    room = None
    if kind == 'EXAM':
        host = exams[min(exams)]
        room_id = db_id(host['room_id'])
        room = db.execute('SELECT * FROM rooms WHERE id = ?', (room_id,)).fetchone()
        if room is None or room['state'] != 'ENDED' or room['owner_id'] != db_id(host['user_id']):
            failures.append({'code': 'ROOM'})
        if room is not None and tuple(room[key] for key in CONFIG_FIELDS) != expected_config:
            failures.append({'code': 'ROOM_CONFIG'})
        roster = {row[0] for row in db.execute('SELECT user_id FROM room_members WHERE room_id = ?', (room_id,))}
        attempts = {row[0] for row in db.execute('SELECT id FROM attempts WHERE room_id = ?', (room_id,))}
        if (roster != {db_id(exam['user_id']) for exam in exams.values()}
                or attempts != {db_id(exam['attempt_id']) for exam in exams.values()}):
            failures.append({'code': 'ROSTER'})
        if db.execute('SELECT 1 FROM user_activity WHERE room_id = ? LIMIT 1', (room_id,)).fetchone() is not None:
            failures.append({'code': 'ACTIVITY'})

    positions = set(range(1, total + 1))
    for bot_id, exam in exams.items():
        attempt_id = db_id(exam['attempt_id'])
        user_id = db_id(exam['user_id'])
        attempt = db.execute("""SELECT a.*, u.role FROM attempts a JOIN users u ON u.id = a.user_id
                                WHERE a.id = ?""", (attempt_id,)).fetchone()
        issue = {'bot_id': bot_id, 'attempt_id': attempt_id}
        reported_room = None
        if exam['room_id'] is not None:
            reported_room = db_id(exam['room_id'])
        if (attempt is None or attempt['user_id'] != user_id or attempt['kind'] != kind or attempt['role'] != 'USER'
                or attempt['room_id'] != room_id or reported_room != room_id):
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

        ledger = {}
        for row in db.execute("""SELECT operation_id, operation_type, receipt, payload_fingerprint FROM operations
                WHERE user_id = ? AND resource_id = ? AND operation_type IN ('answer.save', 'attempt.submit')""",
                              (user_id, attempt_id)):
            operation = row['operation_type']
            receipt = json.loads(row['receipt'])
            operation_id = row['operation_id']
            ledger[operation_id] = (operation, receipt)
            if receipt_fingerprint(operation, receipt) != row['payload_fingerprint']:
                failures.append({'code': 'OPERATION_FINGERPRINT', **issue,
                                 'operation_id': operation_id, 'operation_type': operation})
        answers = {row['position']: {key: row[key] for key in ANSWER_FIELDS}
                   for row in db.execute('SELECT * FROM answers WHERE attempt_id = ?', (attempt_id,))}
        latest = exam['latest_save_acks']
        acked = acks_by_bot[bot_id]
        # Đối chiếu trace để phát hiện report chọn nhầm ACK cũ cho cùng vị trí.
        latest_acked_revisions = {}
        for operation, _, operation_id in acked:
            if operation != 'answer.save':
                continue
            committed = ledger.get(operation_id)
            if committed is None or committed[0] != operation:
                failures.append({'code': 'SAVE_RECEIPT', **issue})
                continue
            receipt = committed[1]
            position = receipt['position']
            latest_acked_revisions[position] = max(
                latest_acked_revisions.get(position, 0), receipt['revision'])
        ack_positions = {ack['position'] for ack in latest}
        if (len(latest) != len(ack_positions) or ack_positions != answers.keys()
                or ack_positions != latest_acked_revisions.keys()
                or (require_complete and ack_positions != positions)):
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
            if (('answer.save', ack['request_id'], ack['operation_id']) not in acked
                    or latest_acked_revisions.get(position) != expected['revision']
                    or ledger.get(ack['operation_id']) != receipt or not same):
                failures.append({'code': 'ANSWER_ACK', **issue, 'position': position})
            checked['latest_save_acks'] += 1

        submitted = exam['submit_ack']
        final = {'attempt_id': str(attempt_id), **{key: attempt[key] for key in SUBMIT_FIELDS}}
        if exam.get('completion_mode') == 'deadline':
            if (submitted is not None or final['state'] != 'FINALIZED' or final['finalize_reason'] != 'TIME_EXPIRED'
                    or any(operation == 'attempt.submit' for operation, _ in ledger.values())
                    or any(operation == 'attempt.submit' for operation, _, _ in acked)):
                failures.append({'code': 'DEADLINE_FINALIZATION', **issue})
            # UTC có thể slew/jump; timing gate dùng hai mốc monotonic Node ở report.enrich.
            if room is not None and room['ended_at'] != attempt['finalized_at']:
                failures.append({'code': 'DEADLINE_ROOM', **issue})
        elif (submitted is None or final['state'] != 'FINALIZED' or final['finalize_reason'] != 'EARLY_SUBMIT'
                or any(submitted[key] != value for key, value in final.items())
                or ('attempt.submit', submitted['request_id'], submitted['operation_id']) not in acked
                or ledger.get(submitted['operation_id']) != ('attempt.submit', final)):
            failures.append({'code': 'SUBMIT_ACK', **issue})
        correct = sum(answers.get(item['position'], {}).get('selected_option') == item['correct_option_snapshot']
                      for item in items)
        score = {'correct_count': correct, 'total_count': total, 'score_text': score_text(correct, total)}
        if attempt['correct_count'] != correct or exam['published_score'] != score:
            failures.append({'code': 'SCORE', **issue})
        scores.append({**issue, **score})

    return {'room_id': room_id, 'checked': checked, 'scores': scores, 'failures': failures}


def verify(db, trace):
    """Đọc profile rồi đối soát từng nhóm ngay trong cùng snapshot SQLite."""
    # Bước 1: Xác nhận profile hoàn chỉnh và ánh xạ một bot với một người/bài.
    bots = trace['bots']
    count = len(bots)
    if (trace['status'] != 'PASS' or trace['acceptance']['full_exam'] != 'PASS'
            or not 1 <= count <= 50 or {bot['bot_id'] for bot in bots} != set(range(1, count + 1))
            or any(bot['status'] != 'PASS' for bot in bots)):
        raise ValueError('Report is not a completed profile')
    exams = {bot['bot_id']: bot['exam'] for bot in bots}
    if any(len({db_id(exam[key]) for exam in exams.values()}) != count for key in ('user_id', 'attempt_id')):
        raise ValueError('Profile repeats an attempt or a user')
    legacy = 'groups' not in trace
    if legacy:
        if count != 5:
            raise ValueError('Invalid Sprint 1 report')
        groups = [{'kind': 'EXAM', 'bots': 5, 'config': validate_config(trace['exam_config'])}]
    else:
        groups = validate_groups({'groups': trace['groups']}, count)
        run_id = trace['run_id']
        if (not isinstance(run_id, str) or len(run_id) != 32
                or any(char not in '0123456789abcdef' for char in run_id)):
            raise ValueError('Invalid run ID')

    failures = []
    if [row[0] for row in db.execute('PRAGMA integrity_check')] != ['ok']:
        failures.append({'code': 'INTEGRITY'})
    if db.execute('PRAGMA foreign_key_check').fetchone() is not None:
        failures.append({'code': 'FOREIGN_KEYS'})
    # Bước 2: Lập tập ACK từ trace để đối chiếu đúng nhóm với dữ liệu bền.
    acks_by_bot = defaultdict(set)
    for row in trace['trace']:
        if row['status'] == 'ACK':
            acks_by_bot[row['bot_id']].add((row['type'], row['request_id'], row['operation_id']))
    results = []
    start = 1
    # Bước 3: Đối soát từng nhóm theo cấu hình đề và dải bot đã đăng ký.
    for group_id, group in enumerate(groups, start=1):
        end = start + group['bots']
        members = {bot: exams[bot] for bot in range(start, end)}
        if not legacy and any(exam['group_id'] != group_id for exam in members.values()):
            raise ValueError('Profile report mixes groups')
        result = verify_group(db, members, group['config'], group['kind'], acks_by_bot, legacy)
        failures.extend({**issue, 'group_id': group_id} for issue in result['failures'])
        results.append({'group_id': group_id, 'kind': group['kind'], **result})
        start = end
    status = 'FAIL' if failures else 'PASS'
    if legacy:
        return {**{key: results[0][key] for key in ('room_id', 'checked', 'scores')},
                'status': status, 'failures': failures}
    return {'status': status, 'run_id': run_id, 'groups': results, 'failures': failures}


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
