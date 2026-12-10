#!/usr/bin/env python3
"""Driver NET nhỏ SCRUM-31; không thay client C hoặc nghiệm thu tải 50 người."""
import argparse
import asyncio
from collections import Counter
import getpass
import json
import math
from pathlib import Path
import random
import secrets
import struct
import sys
import time

MAX_PAYLOAD = 65536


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
            await asyncio.wait_for(behavior(bot, context), timeout * 4)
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
    args = parser.parse_args()
    try:
        accounts = json.loads(args.accounts.read_text())
        if (not isinstance(accounts, list) or not 1 <= len(accounts) <= 50
                or any(not isinstance(name, str) or not name for name in accounts)
                or len(set(accounts)) != len(accounts)
                or not 1 <= args.port <= 65535
                or not math.isfinite(args.timeout) or not 0 < args.timeout <= 60):
            raise ValueError('invalid arguments')
        password = getpass.getpass('Test USER password: ')
        report = asyncio.run(run(args.host, args.port, accounts, password, args.timeout, args.seed))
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
