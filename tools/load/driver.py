#!/usr/bin/env python3
"""Driver NET nhỏ SCRUM-31; không thay client C hoặc nghiệm thu tải 50 người."""
import argparse
import asyncio
from collections import Counter
import getpass
import hashlib
import json
import math
from pathlib import Path
import random
import secrets
import struct
import sys
import time

MAX_PAYLOAD = 65536
EXAM_BOTS = 5
SAVE_INTERVAL_SECONDS = .06
EXAM_CONFIG = {'topic_id': None, 'easy_count': 10, 'medium_count': 10,
               'hard_count': 10, 'duration_seconds': 1200}


class Bot:
    """Một TCP/bot, một request đang chờ; runner sở hữu và đóng stream."""

    def __init__(self, bot_id, host, port, timeout, trace):
        """Giữ metadata; không lưu credential trong trace."""
        self.bot_id = bot_id
        self.host = host
        self.port = port
        self.timeout = timeout
        self.trace = trace
        self.writer = None
        self.reader = None
        self.attempts = Counter()

    async def connect(self):
        """Mở TCP hữu hạn và hoàn tất hello trước khi đăng nhập."""
        self.reader, self.writer = await asyncio.wait_for(
            asyncio.open_connection(self.host, self.port), self.timeout)
        await self.request('sys.hello', {'client_name': 'load-driver', 'client_version': '1'})

    async def read_response(self, request_id, kind, operation_id):
        """Bỏ qua event khi chờ response; caller đặt deadline cho toàn vòng đọc."""
        while True:
            length = struct.unpack('!I', await self.reader.readexactly(4))[0]
            if length < 2 or length > MAX_PAYLOAD:
                raise ValueError('invalid frame length')
            reply = json.loads(await self.reader.readexactly(length))
            if reply.get('v') != 1:
                raise ValueError('invalid version')
            if reply.get('kind') == 'event':
                continue
            if (reply.get('kind') != 'response' or reply.get('request_id') != request_id
                    or reply.get('type') != kind or reply.get('operation_id') != operation_id
                    or type(reply.get('ok')) is not bool):
                raise ValueError('response correlation mismatch')
            return reply

    async def request(self, kind, body, operation_id=None, logical_id=None):
        """Gửi một lần; retry do behavior quyết định, giữ logical_id/op/body cũ.

        Trả response cho behavior, lỗi thì raise để dừng bot. Không tự gửi lại
        thao tác chưa rõ kết quả. Chỉ metadata được ghi, không body/token.
        """
        request_id = secrets.token_hex(16)
        if logical_id is None:
            logical_id = request_id
        key = (kind, logical_id)
        self.attempts[key] += 1
        record = {'bot_id': self.bot_id, 'type': kind, 'request_id': request_id,
                  'operation_id': operation_id, 'logical_id': logical_id,
                  'attempt': self.attempts[key], 'start_mono': time.monotonic(),
                  'sent': False, 'status': 'ERROR', 'code': None}
        self.trace.append(record)
        try:
            message = {'v': 1, 'kind': 'request', 'request_id': request_id,
                       'type': kind, 'operation_id': operation_id, 'body': body}
            payload = json.dumps(message, ensure_ascii=False).encode('utf-8')
            if not 2 <= len(payload) <= MAX_PAYLOAD:
                raise ValueError('invalid outgoing length')
            if self.writer is None or self.writer.is_closing():
                raise OSError('stream unavailable')
            self.writer.write(struct.pack('!I', len(payload)) + payload)
            record['sent'] = True
            async def exchange():
                """Deadline bao gồm drain và event xen giữa response."""
                await self.writer.drain()
                return await self.read_response(request_id, kind, operation_id)
            reply = await asyncio.wait_for(exchange(), self.timeout)
            if reply['ok']:
                record['status'] = 'ACK'
            else:
                record['code'] = reply['error']['code']
                if reply.get('effect') == 'UNKNOWN':
                    record['status'] = 'UNKNOWN'
                raise RuntimeError('request rejected')
            return reply
        except (asyncio.TimeoutError, asyncio.CancelledError, OSError, asyncio.IncompleteReadError) as error:
            record['code'] = type(error).__name__
            if record['sent']:
                record['status'] = 'UNKNOWN'
            if self.writer is not None:
                self.writer.close()
            raise
        except (ValueError, KeyError, TypeError, AttributeError) as error:
            record['code'] = 'INVALID_RESPONSE_OR_INPUT'
            # Không dùng tiếp stream khi response sai hoặc không thể correlate.
            if record['sent']:
                record['status'] = 'UNKNOWN'
            if self.writer is not None:
                self.writer.close()
            raise ValueError('invalid exchange') from error
        finally:
            record['end_mono'] = time.monotonic()
            record['rtt_ms'] = (record['end_mono'] - record['start_mono']) * 1000

    async def close(self):
        """Đóng stream kể cả bot thất bại; không để cleanup che kết quả run."""
        if self.writer is not None:
            self.writer.close()
            try:
                await asyncio.wait_for(self.writer.wait_closed(), self.timeout)
            except (OSError, asyncio.TimeoutError):
                pass


async def login_probe(bot, context):
    """Behavior tối thiểu; heartbeat dài hạn thuộc behavior có thời lượng dài."""
    await bot.request('state.get', {})
    await bot.request('sys.ping', {'nonce': secrets.token_hex(16)})


def exam_behavior():
    """Tạo một phòng test chung; bot 1 là chủ và vẫn dự thi cùng bốn bot còn lại."""
    room = None
    configuration_version = None
    assigned = set()
    total = sum(EXAM_CONFIG[key] for key in ('easy_count', 'medium_count', 'hard_count'))

    async def take_exam(bot, context):
        """Chỉ dùng NET. Trả metadata ACK mới nhất, không ghi nội dung đề hay lựa chọn."""
        nonlocal room, configuration_version
        barrier = context['barrier']
        if barrier.parties != EXAM_BOTS:
            raise RuntimeError('exam requires five authenticated bots')
        host = bot.bot_id == 1
        if host:
            created = await bot.request('room.create', {'name': 'SCRUM-32 TCP', 'config': EXAM_CONFIG},
                                        operation_id=secrets.token_hex(16))
            room = {'room_id': created['body']['room_id']}
            configuration_version = created['body']['config_version']
        await barrier.wait()
        if not host:
            await bot.request('room.join', room, operation_id=secrets.token_hex(16))
        await barrier.wait()
        if host:
            started = await bot.request('room.start', {**room, 'expected_config_version': configuration_version},
                                        operation_id=secrets.token_hex(16))
            if started['body']['state'] != 'RUNNING':
                raise ValueError('room did not start')
        await barrier.wait()

        state = (await bot.request('state.get', {}))['body']
        activity = state['activity']
        attempt_id = activity['attempt_id']
        if (activity['kind'] != 'ROOM' or activity['room_id'] != room['room_id']
                or not isinstance(attempt_id, str) or attempt_id in assigned):
            raise ValueError('wrong or duplicate attempt')
        assigned.add(attempt_id)
        attempt = {'attempt_id': attempt_id}
        initial = (await bot.request('attempt.get', attempt))['body']
        if (initial['attempt']['attempt_id'] != attempt_id or initial['attempt']['total_count'] != total
                or not initial['attempt']['writable'] or initial['answers']):
            raise ValueError('unexpected initial attempt')

        positions = []
        snapshot = []
        while len(positions) < total:
            page = (await bot.request('attempt.items', {**attempt, 'after_position': len(positions)}))['body']
            items = page['items']
            if (page['attempt_id'] != attempt_id or not 1 <= len(items) <= 5
                    or any(set(item) != {'position', 'topic_name', 'difficulty', 'prompt', 'options'} for item in items)):
                raise ValueError('invalid question page')
            batch = [item['position'] for item in items]
            if batch != list(range(len(positions) + 1, len(positions) + len(batch) + 1)):
                raise ValueError('question positions do not advance')
            positions.extend(batch)
            snapshot.extend(items)
            if len(positions) > total or page['has_more'] != (len(positions) < total):
                raise ValueError('wrong question total')
            expected_cursor = positions[-1] if page['has_more'] else None
            if page['next_after_position'] != expected_cursor:
                raise ValueError('wrong page cursor')

        latest = {}
        for position in [*positions, positions[0]]:
            previous = latest.get(position)
            options = 'ABCD'
            if previous is not None:
                options = options.replace(previous['body']['selected_option'], '')
            revision = 0 if previous is None else previous['body']['revision']
            choice = context['random'].choice(options)
            body = {**attempt, 'position': position, 'selected_option': choice, 'expected_revision': revision}
            operation = secrets.token_hex(16)
            # Chừa hơn 50 ms để reactor hồi một token mỗi lượt, kể cả khi ACK về ngay.
            await asyncio.sleep(SAVE_INTERVAL_SECONDS)
            ack = await bot.request('answer.save', body, operation_id=operation, logical_id=operation)
            if (ack['effect'] != 'APPLIED' or ack['replayed'] or ack['body']['revision'] != revision + 1
                    or any(ack['body'][key] != body[key] for key in ('attempt_id', 'position', 'selected_option'))):
                raise ValueError('save ACK does not match selection')
            latest[position] = ack
            if host and revision == 1:
                # Chủ động gửi lại cùng op/body để kiểm replay thật; không biến một lần ghi thành hai.
                await asyncio.sleep(SAVE_INTERVAL_SECONDS)
                replay = await bot.request('answer.save', body, operation_id=operation, logical_id=operation)
                if not replay['replayed'] or replay['effect'] != 'APPLIED' or replay['body'] != ack['body']:
                    raise ValueError('save replay differs from original ACK')

        synced = (await bot.request('attempt.get', attempt))['body']
        expected = [{key: ack['body'][key] for key in ('position', 'selected_option', 'revision', 'saved_at')}
                    for ack in latest.values()]
        if synced['attempt']['attempt_id'] != attempt_id or synced['answers'] != expected:
            raise ValueError('latest save ACKs differ from attempt state')
        submitted = await bot.request('attempt.submit', attempt, operation_id=secrets.token_hex(16))
        if (submitted['effect'] != 'APPLIED' or submitted['replayed']
                or set(submitted['body']) != {'attempt_id', 'state', 'finalized_at', 'finalize_reason'}
                or submitted['body']['attempt_id'] != attempt_id or submitted['body']['state'] != 'FINALIZED'
                or submitted['body']['finalize_reason'] != 'EARLY_SUBMIT'):
            raise ValueError('invalid submit ACK')
        await barrier.wait()
        if host:
            ended = await bot.request('room.end', room, operation_id=secrets.token_hex(16))
            if ended['body']['state'] != 'ENDED':
                raise ValueError('room did not end')
        await barrier.wait()
        published = (await bot.request('result.get', attempt))['body']['result']
        if published['attempt_id'] != attempt_id or published['room_id'] != room['room_id']:
            raise ValueError('wrong published result')
        return {**room, **attempt, 'user_id': state['user']['user_id'], 'questions': total,
                'snapshot_sha256': hashlib.sha256(json.dumps(snapshot, sort_keys=True).encode()).hexdigest(),
                'published_score': {key: published['score'][key]
                                    for key in ('correct_count', 'total_count', 'score_text')},
                'latest_save_acks': [
                    {**{key: ack[key] for key in ('request_id', 'operation_id')},
                     **{key: ack['body'][key] for key in ('position', 'selected_option', 'revision', 'saved_at')}}
                    for ack in latest.values()],
                'submit_ack': {**submitted['body'],
                               **{key: submitted[key] for key in ('request_id', 'operation_id')}}}

    return take_exam


def summarize(trace):
    """Đếm logical riêng attempts; percentile nearest-rank trên ACK thành công."""
    groups = {}
    for record in trace:
        key = (record['bot_id'], record['type'], record['logical_id'])
        groups.setdefault(key, []).append(record)
    latencies = []
    outcomes = Counter()
    for records in groups.values():
        last = records[-1]
        outcomes[last['status']] += 1
        if last['status'] == 'ACK':
            latencies.append((last['end_mono'] - records[0]['start_mono']) * 1000)
    latencies.sort()
    percentiles = {}
    for name, fraction in [('p50', .5), ('p95', .95), ('p99', .99), ('max', 1)]:
        percentiles[name] = None
        if latencies:
            percentiles[name] = latencies[math.ceil(fraction * len(latencies)) - 1]
    return {'logical_operations': len(groups),
            'network_attempts': sum(row['sent'] for row in trace),
            'retries': sum(row['sent'] and row['attempt'] > 1 for row in trace),
            'outcomes': dict(outcomes),
            'errors': dict(Counter(row['code'] for row in trace if row['code'])),
            'logical_latency_ms': percentiles}


async def run(host, port, accounts, password, timeout=5, seed=1, behavior=login_probe):
    """Runner dùng chung: login mọi bot, chạy behavior rồi cùng cleanup.

    Behavior nhận Bot và context seed/random/barrier. Chỉ dùng tài khoản test;
    caller giữ mật khẩu, report không giữ credential hoặc raw exception.
    """
    trace = []
    bots = [Bot(index + 1, host, port, timeout, trace) for index in range(len(accounts))]
    states = [{'bot_id': bot.bot_id, 'connected': False, 'authenticated': False,
               'status': 'FAIL', 'code': None} for bot in bots]
    start = time.monotonic()

    async def prepare(bot, username, state):
        """Kết nối/login; bắt lỗi từng bot để vẫn có report cho cả nhóm."""
        try:
            await bot.connect()
            state['connected'] = True
            await bot.request('auth.login', {'username': username, 'password': password})
            state['authenticated'] = True
        except Exception as error:
            state['code'] = type(error).__name__

    async def execute(bot, state):
        """Không chạy behavior nếu auth lỗi; group barrier được runner cấp."""
        if not state['authenticated']:
            return
        try:
            context = {'seed': seed, 'random': random.Random(seed + bot.bot_id),
                       'barrier': barrier}
            evidence = await asyncio.wait_for(behavior(bot, context), timeout * 4)
            if evidence is not None:
                state['exam'] = evidence
            state['status'] = 'PASS'
        except Exception as error:
            state['code'] = type(error).__name__

    try:
        await asyncio.gather(*(prepare(bot, account, state)
                               for bot, account, state in zip(bots, accounts, states)))
        # Chỉ những bot auth thành công tham gia barrier, tránh chờ peer đã lỗi.
        barrier = asyncio.Barrier(max(1, sum(state['authenticated'] for state in states)))
        await asyncio.gather(*(execute(bot, state) for bot, state in zip(bots, states)))
    finally:
        await asyncio.gather(*(bot.close() for bot in bots))
    summary = summarize(trace)
    status = 'PASS'
    if (any(state['status'] != 'PASS' for state in states)
            or any(outcome != 'ACK' for outcome in summary['outcomes'])):
        status = 'FAIL'
    return {'status': status, 'scope': 'small NET login probe; no exam/LAN/50-user acceptance',
            'seed': seed, 'host': host, 'port': port, 'start_mono': start,
            'elapsed_ms': (time.monotonic() - start) * 1000,
            'bots': states, 'summary': summary, 'trace': trace,
            'by_type': {kind: summarize([row for row in trace if row['type'] == kind])
                        for kind in sorted({row['type'] for row in trace})},
            'acceptance': {'AC-15': 'NOT_RUN', 'AC-16': 'NOT_RUN',
                           'full_exam': 'NOT_RUN', 'database_oracle': 'NOT_RUN'}}


def main():
    """CLI không nhận mật khẩu qua argv; tài khoản test đọc từ file JSON."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--host', required=True)
    parser.add_argument('--port', required=True, type=int)
    parser.add_argument('--accounts', required=True, type=Path)
    parser.add_argument('--timeout', type=float, default=5)
    parser.add_argument('--seed', type=int, default=1)
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--exam', action='store_true', help='Run the Sprint 1 exam scenario with five test USERs')
    args = parser.parse_args()
    try:
        accounts = json.loads(args.accounts.read_text())
        if (not isinstance(accounts, list) or not 1 <= len(accounts) <= 50
                or any(not isinstance(name, str) or not name for name in accounts)
                or len(set(accounts)) != len(accounts)
                or (args.exam and len(accounts) != EXAM_BOTS)
                or not 1 <= args.port <= 65535
                or not math.isfinite(args.timeout) or not 0 < args.timeout <= 60):
            raise ValueError('invalid arguments')
        password = getpass.getpass('Test USER password: ')
        behavior = exam_behavior() if args.exam else login_probe
        report = asyncio.run(run(args.host, args.port, accounts, password, args.timeout, args.seed, behavior=behavior))
        if args.exam:
            report['scope'] = 'five-user NET exam loopback/scenario; no LAN/50-user or DB oracle acceptance'
            report['exam_config'] = EXAM_CONFIG
            report['acceptance']['full_exam'] = report['status']
        report['environment'] = {'python': sys.version.split()[0], 'platform': sys.platform}
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, indent=2) + '\n')
        print(json.dumps({'status': report['status'], 'summary': report['summary']}))
        if report['status'] != 'PASS':
            return 1
        return 0
    except (OSError, ValueError, EOFError):
        print('Invalid input or output unavailable; no run accepted.', file=sys.stderr)
        return 2


if __name__ == '__main__':
    sys.exit(main())
