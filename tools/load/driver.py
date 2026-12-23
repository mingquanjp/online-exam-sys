#!/usr/bin/env python3
"""Driver NET dùng chung: probe S1 và lịch tải S2; không thay client C sản phẩm."""
import argparse
import asyncio
from collections import Counter
import getpass
import hashlib
import json
import math
import platform
import re
import subprocess
from datetime import datetime, timezone
from pathlib import Path
import random
import secrets
import struct
import sys
import time

from load_profile import DEFAULT_CONFIG, validate_groups
from schedule import Schedule, PROFILES, make_plan, add_save_bursts
from report import read_manifest, summarize, apply_schedule_report

MAX_PAYLOAD = 65536
EXAM_BOTS = 5
SAVE_INTERVAL_SECONDS = .06
EXAM_CONFIG = DEFAULT_CONFIG
EXAM_CONFIG_M = {'topic_id': None, 'easy_count': 34, 'medium_count': 33,
                 'hard_count': 33, 'duration_seconds': 7200}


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
        self.group = 'probe'
        self.measurement = {}
        self.inflight = False
        self.expected_errors = {}
        self.response_payload_bytes = None
        self.event_frame_bytes = 0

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
                self.event_frame_bytes += 4 + length
                continue
            if (reply.get('kind') != 'response' or reply.get('request_id') != request_id
                    or reply.get('type') != kind or reply.get('operation_id') != operation_id
                    or type(reply.get('ok')) is not bool):
                raise ValueError('response correlation mismatch')
            self.response_payload_bytes = length
            return reply

    async def request(self, kind, body, operation_id=None, logical_id=None):
        """Gửi một lần; retry do behavior quyết định, giữ logical_id/op/body cũ.

        Trả response cho behavior, lỗi thì raise để dừng bot. Không tự gửi lại
        thao tác chưa rõ kết quả. Chỉ metadata được ghi, không body/token.
        """
        if self.inflight:
            raise RuntimeError('one request per bot')
        self.inflight = True
        self.response_payload_bytes = None
        # Bước 1: Lượt gửi có request_id riêng; logical_id gom số liệu của các lần thử cùng việc.
        request_id = secrets.token_hex(16)
        if logical_id is None:
            logical_id = request_id
        key = (kind, logical_id)
        self.attempts[key] += 1
        record = {'bot_id': self.bot_id, 'type': kind, 'request_id': request_id,
                  'operation_id': operation_id, 'logical_id': logical_id,
                  'attempt': self.attempts[key], 'start_mono': time.monotonic(),
                  'sent': False, 'status': 'ERROR', 'code': None,
                  'phase': 'setup', 'group': self.group, **self.measurement}
        self.trace.append(record)
        try:
            message = {'v': 1, 'kind': 'request', 'request_id': request_id,
                       'type': kind, 'operation_id': operation_id, 'body': body}
            payload = json.dumps(message, ensure_ascii=False).encode('utf-8')
            if not 2 <= len(payload) <= MAX_PAYLOAD:
                raise ValueError('invalid outgoing length')
            if self.writer is None or self.writer.is_closing():
                raise OSError('stream unavailable')
            # Bước 2: Ghi frame và dùng một timeout bao trọn drain lẫn lượt đọc.
            record['request_frame_bytes'] = 4 + len(payload)
            record['start_mono'] = time.monotonic()
            self.writer.write(struct.pack('!I', len(payload)) + payload)
            record['sent'] = True
            async def exchange():
                """Deadline bao gồm drain và event xen giữa response."""
                await self.writer.drain()
                return await self.read_response(request_id, kind, operation_id)
            reply = await asyncio.wait_for(exchange(), self.timeout)
            # Bước 3: Phân loại kết quả để báo cáo tách ACK, lỗi dự kiến và kết quả chưa rõ.
            record['response_payload_bytes'] = self.response_payload_bytes
            record['effect'] = reply.get('effect')
            record['replayed'] = reply.get('replayed', False)
            if reply['ok']:
                record['status'] = 'ACK'
            else:
                record['code'] = reply['error']['code']
                if (reply.get('effect') == 'NONE'
                        and record['code'] in self.expected_errors.get(kind, ())):
                    record['status'] = 'EXPECTED_REJECTION'
                    return reply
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
            self.inflight = False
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


async def wait_for_deadline(bot, attempt, position, revision, current):
    """Đợi timer thật rồi thử write mới; không gọi submit/end để thay timer.

    remaining_ms chỉ giúp chờ trên generator. Latency commit được đo riêng bằng
    hai mốc Node; vòng này kiểm trạng thái, quyền ghi và response qua TCP thật.
    """
    until = time.monotonic() + current['attempt']['remaining_ms'] / 1000 + 10
    while current['attempt']['state'] != 'FINALIZED':
        if time.monotonic() >= until:
            raise TimeoutError('deadline did not finalize')
        await asyncio.sleep(min(1, max(.01, current['attempt']['remaining_ms'] / 1000)))
        # Lịch chính vừa gửi heartbeat; không gửi ping 1 s/lần trái rate NET.
        current = (await bot.request('attempt.get', attempt))['body']
    if current['attempt']['writable'] or current['attempt']['finalize_reason'] != 'TIME_EXPIRED':
        raise ValueError('deadline did not lock attempt')
    bot.measurement = {'phase': 'deadline-rejection', 'group': bot.group}
    bot.expected_errors['answer.save'] = ('DEADLINE_EXCEEDED',)
    try:
        rejected = await bot.request('answer.save', {**attempt, 'position': position,
            'selected_option': 'A', 'expected_revision': revision}, operation_id=secrets.token_hex(16))
        if rejected['ok'] or rejected['error']['code'] != 'DEADLINE_EXCEEDED' or rejected['effect'] != 'NONE':
            raise ValueError('late save was not rejected')
    finally:
        del bot.expected_errors['answer.save']


def exam_behavior(schedule=None, *, config=None, host_id=1, group_barrier=None, practice=False, workload=None):
    """Chạy một nhóm theo NET. Scheduler có thể điều khiển save/read/ping qua workload."""
    if config is None:
        config = EXAM_CONFIG
        if schedule is not None and schedule.plan['dataset'] == 'M':
            config = EXAM_CONFIG_M
    room = None
    configuration_version = None
    start_sent = None
    submitters = {}
    assigned = set()
    total = config['easy_count'] + config['medium_count'] + config['hard_count']

    async def take_exam(bot, context):
        """Chỉ dùng NET. Trả metadata ACK mới nhất, không ghi nội dung đề hay đáp án đúng."""
        nonlocal room, configuration_version, start_sent
        scenario = None
        if schedule is not None:
            scenario = schedule.plan.get('scenario')
        barrier = group_barrier
        if barrier is None:
            barrier = context['barrier']
            expected = EXAM_BOTS
            if schedule is not None:
                expected = len(schedule.plan['bots'])
            if barrier.parties != expected:
                raise RuntimeError('exam requires all configured bots')
        host = not practice and bot.bot_id == host_id
        if practice:
            started = await bot.request('practice.start', {'config': config}, operation_id=secrets.token_hex(16))
            if started['body']['attempt']['kind'] != 'PRACTICE':
                raise ValueError('practice did not start')
        else:
            if host:
                created = await bot.request('room.create', {'name': f'Load test {host_id}', 'config': config},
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
                start_sent = next(row['start_mono'] for row in reversed(bot.trace)
                                  if row['bot_id'] == bot.bot_id and row['type'] == 'room.start')
                if started['body']['state'] != 'RUNNING':
                    raise ValueError('room did not start')
            await barrier.wait()

        state = (await bot.request('state.get', {}))['body']
        activity = state['activity']
        attempt_id = activity['attempt_id']
        expected_activity = 'PRACTICE' if practice else 'ROOM'
        room_id = None if practice else room['room_id']
        if (activity['kind'] != expected_activity or activity['room_id'] != room_id
                or (practice and attempt_id != started['body']['attempt']['attempt_id'])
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

        items_ready = time.monotonic()
        bot.measurement['phase'] = 'warmup'
        latest = {}
        async def save(position):
            """Một lựa chọn mới dùng revision mới nhất, replay giữ nguyên op/body."""
            previous = latest.get(position)
            options = 'ABCD'
            if previous is not None:
                options = options.replace(previous['body']['selected_option'], '')
            revision = 0 if previous is None else previous['body']['revision']
            choice = context['random'].choice(options)
            body = {**attempt, 'position': position, 'selected_option': choice, 'expected_revision': revision}
            operation = secrets.token_hex(16)
            ack = await bot.request('answer.save', body, operation_id=operation, logical_id=operation)
            if (ack['effect'] != 'APPLIED' or ack['replayed'] or ack['body']['revision'] != revision + 1
                    or any(ack['body'][key] != body[key] for key in ('attempt_id', 'position', 'selected_option'))):
                raise ValueError('save ACK does not match selection')
            latest[position] = ack
            return ack, body, operation

        if schedule is not None and scenario != 'burst-submit':
            async def save_slot(index):
                """Đổi lựa chọn theo slot, dùng revision đã nhận ACK."""
                await save(positions[index % len(positions)])

            async def refresh_view():
                """Đọc trạng thái của phòng hoặc bài luyện tập hiện tại."""
                if practice:
                    await bot.request('attempt.get', attempt)
                else:
                    await bot.request('room.get', room)

            sent_at = time.monotonic()
            current = (await bot.request('attempt.get', attempt))['body']['attempt']
            await schedule.run_bot(bot, save_slot, refresh_view, remaining_ms=current['remaining_ms'] -
                                   (time.monotonic() - sent_at) * 1000)
            await context['barrier'].wait()
            if schedule.summary()['status'] != 'PASS':
                raise RuntimeError('workload incomplete; no submit while outcome uncertain')
        elif workload is None:
            for position in [*positions, positions[0]]:
                # Chừa hơn 50 ms để reactor hồi một token mỗi lượt, kể cả khi ACK về ngay.
                await asyncio.sleep(SAVE_INTERVAL_SECONDS)
                ack, body, operation = await save(position)
            if host:
                await asyncio.sleep(SAVE_INTERVAL_SECONDS)
                replay = await bot.request('answer.save', body, operation_id=operation, logical_id=operation)
                if not replay['replayed'] or replay['effect'] != 'APPLIED' or replay['body'] != ack['body']:
                    raise ValueError('save replay differs from original ACK')
        else:
            await workload(bot, context, attempt, positions, save)

        bot.measurement = {'phase': 'submit', 'group': bot.group}
        if scenario == 'deadline':
            bot.measurement['phase'] = 'deadline-wait'
        synced = (await bot.request('attempt.get', attempt))['body']
        latest_acks = [latest[position] for position in sorted(latest)]
        expected = [{key: ack['body'][key] for key in ('position', 'selected_option', 'revision', 'saved_at')}
                    for ack in latest_acks]
        if synced['attempt']['attempt_id'] != attempt_id or synced['answers'] != expected:
            raise ValueError('latest save ACKs differ from attempt state')
        submitted = None

        async def submit():
            """Dùng chung nộp thường/burst; ACK phải là lần chốt đầu tiên của đúng bài."""
            nonlocal submitted
            submitted = await bot.request('attempt.submit', attempt, operation_id=secrets.token_hex(16))
            if (submitted['effect'] != 'APPLIED' or submitted['replayed']
                    or set(submitted['body']) != {'attempt_id', 'state', 'finalized_at', 'finalize_reason'}
                    or submitted['body']['attempt_id'] != attempt_id or submitted['body']['state'] != 'FINALIZED'
                    or submitted['body']['finalize_reason'] != 'EARLY_SUBMIT'):
                raise ValueError('invalid submit ACK')

        if scenario == 'deadline':
            position = positions[0]
            previous = latest.get(position)
            revision = 0
            if previous is not None:
                revision = previous['body']['revision']
            await wait_for_deadline(bot, attempt, position, revision, synced)
        elif scenario == 'burst-submit':
            submitters[bot.bot_id] = submit
            await barrier.wait()
            if host:
                peers = [peer for peer in context['bots'] if peer.bot_id in submitters]
                async def submit_peer(peer):
                    """Các bot khác đang ở barrier, không có request chạy song song trên cùng TCP."""
                    await submitters[peer.bot_id]()
                burst = await schedule.burst(peers, submit_peer, 'burst-submit')
                if burst['status'] != 'PASS':
                    await barrier.abort()
                    raise ValueError('submit burst failed')
            await barrier.wait()
        else:
            await submit()
        if not practice and scenario != 'deadline':
            await barrier.wait()
            if host:
                ended = await bot.request('room.end', room, operation_id=secrets.token_hex(16))
                if ended['body']['state'] != 'ENDED':
                    raise ValueError('room did not end')
            await barrier.wait()
        if scenario == 'deadline':
            room_view = (await bot.request('room.get', room))['body']['room']
            if room_view['state'] != 'ENDED':
                raise ValueError('deadline room not ended')
        published = (await bot.request('result.get', attempt))['body']['result']
        if published['attempt_id'] != attempt_id or published['room_id'] != room_id:
            raise ValueError('wrong published result')
        submit_ack = None
        if submitted is not None:
            submit_ack = {**submitted['body'],
                          **{key: submitted[key] for key in ('request_id', 'operation_id')}}
        return {'room_id': room_id, **attempt, 'user_id': state['user']['user_id'], 'questions': total, 'config': config,
                'start_sent_mono': start_sent, 'items_ready_mono': items_ready,
                'completion_mode': scenario or 'submit',
                'items_payload_bytes': sum(row.get('response_payload_bytes', 0) for row in bot.trace
                                           if row['bot_id'] == bot.bot_id and row['type'] == 'attempt.items'
                                           and row['status'] == 'ACK'),
                'snapshot_sha256': hashlib.sha256(json.dumps(snapshot, sort_keys=True).encode()).hexdigest(),
                'published_score': {key: published['score'][key]
                                    for key in ('correct_count', 'total_count', 'score_text')},
                'latest_save_acks': [
                    {**{key: ack[key] for key in ('request_id', 'operation_id')},
                     **{key: ack['body'][key] for key in ('position', 'selected_option', 'revision', 'saved_at')}}
                    for ack in latest_acks],
                'submit_ack': submit_ack}

    return take_exam


def profile_behavior(groups, workload=None, schedule=None):
    """Ghép bot theo thứ tự tài khoản, mỗi phòng có barrier riêng."""
    routes = []
    for group_id, group in enumerate(groups, start=1):
        count = group['bots']
        barrier = asyncio.Barrier(count)
        take_exam = exam_behavior(schedule, config=group['config'], host_id=len(routes) + 1,
                                  group_barrier=barrier, practice=group['kind'] == 'PRACTICE',
                                  workload=workload)
        routes.extend([(group_id, take_exam, barrier)] * count)

    async def take_group(bot, context):
        """Dừng trước khi tạo phòng nếu thiếu tài khoản đã auth."""
        if context['barrier'].parties != len(routes):
            raise ValueError('Profile login incomplete')
        group_id, take_exam, barrier = routes[bot.bot_id - 1]
        try:
            evidence = await take_exam(bot, {**context, 'group_id': group_id})
        except (Exception, asyncio.CancelledError):
            # Một bot rời ca thì các bot cùng phòng thoát chờ để runner thu dọn.
            await barrier.abort()
            raise
        return {**evidence, 'group_id': group_id}

    return take_group


async def auth_during_steady(host, port, accounts, password, timeout, trace, schedule, records):
    """Login trên TCP riêng theo T0, không giữ slot hay đổi phiên của nhóm thi.

    Mỗi lượt sở hữu và đóng Bot của nó. Các lượt không chờ ACK lượt trước để
    tránh giảm tải khi hash chậm; cùng username cách 100 s, timeout login 60 s.
    """
    await schedule.started.wait()
    tasks = []
    plan = schedule.plan['auth_load']

    async def login(index, row):
        """Chỉ xác thực và đọc state; không join/create hoặc tự retry login."""
        account_index = index % len(accounts)
        bot = Bot(len(schedule.plan['bots']) + account_index + 1, host, port, timeout, trace)
        bot.group = 'auth_only'
        bot.measurement = {'phase': 'auth-connect', 'slot': index}
        try:
            await bot.connect()
            now = time.monotonic()
            if now >= schedule.t0 + schedule.duration:
                row.update(status='MISSED', code='STEADY_ENDED')
                return
            row['login_lag_ms'] = max(0, now - row['scheduled_mono']) * 1000
            bot.timeout = plan['timeout_seconds']
            bot.measurement = {'phase': 'auth-load', 'slot': index}
            await bot.request('auth.login', {'username': accounts[account_index], 'password': password})
            bot.timeout = timeout
            bot.measurement = {'phase': 'auth-check', 'slot': index}
            state = (await bot.request('state.get', {}))['body']
            if (state['activity'] != {'kind': 'NONE', 'room_id': None, 'attempt_id': None}
                    or state['user']['role'] != 'USER'):
                raise ValueError('auth-only account must be an idle USER')
            row.update(status='DONE', user_id=state['user']['user_id'], activity_none=True)
        except (Exception, asyncio.CancelledError) as error:
            row.update(status='ERROR', code=type(error).__name__)
        finally:
            row['ended_mono'] = time.monotonic()
            await bot.close()

    try:
        for index, offset in enumerate(plan['offsets']):
            due = schedule.t0 + offset
            await asyncio.sleep(max(0, due - time.monotonic()))
            now = time.monotonic()
            row = {'slot': index, 'scheduled_mono': due, 'lag_ms': max(0, now - due) * 1000,
                   'status': 'MISSED', 'code': None}
            records.append(row)
            # Không phát bù cả đợt nếu generator bị trễ khỏi slot hoặc hết steady.
            next_due = schedule.t0 + schedule.duration
            if index + 1 < len(plan['offsets']):
                next_due = schedule.t0 + plan['offsets'][index + 1]
            if now >= next_due:
                row['code'] = 'SCHEDULER_LATE'
            else:
                row['status'] = 'RUNNING'
                tasks.append(asyncio.create_task(login(index, row)))
        await asyncio.gather(*tasks)
    finally:
        for task in tasks:
            if not task.done():
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def run(host, port, accounts, password, timeout=5, seed=1, behavior=login_probe,
              schedule=None, run_id=None, groups=None, workload=None, behavior_timeout=None,
              require_user=False, auth_accounts=None):
    """Runner dùng chung: login mọi bot, chạy behavior rồi cùng cleanup.

    Behavior nhận Bot và context seed/random/barrier. Chỉ dùng tài khoản test;
    caller giữ mật khẩu, report không giữ credential hoặc raw exception.
    """
    if run_id is None:
        run_id = secrets.token_hex(16)
    if not re.fullmatch('[0-9a-f]{32}', run_id):
        raise ValueError('invalid run ID')
    if schedule is not None and len(accounts) != len(schedule.plan['bots']):
        raise ValueError('account/profile count mismatch')
    auth_plan = None
    if schedule is not None:
        auth_plan = schedule.plan.get('auth_load')
    if auth_plan is not None:
        if (auth_accounts is None or len(auth_accounts) != auth_plan['account_count']
                or any(not isinstance(name, str) or not re.fullmatch('[a-zA-Z0-9_]{3,32}', name)
                       for name in [*accounts, *auth_accounts])
                or len({name.lower() for name in [*accounts, *auth_accounts]}) != len(accounts) + len(auth_accounts)):
            raise ValueError('auth accounts must be distinct from exam accounts')
    elif auth_accounts is not None:
        raise ValueError('auth accounts require auth load plan')
    if groups is not None:
        validate_groups({'groups': groups}, len(accounts))
        if schedule is not None and schedule.plan.get('scenario') is not None:
            if len(groups) != 1 or groups[0]['kind'] != 'EXAM':
                raise ValueError('scenario requires one exam room')
        behavior = profile_behavior(groups, workload, schedule)
        require_user = True
    trace = []
    bots = [Bot(index + 1, host, port, timeout, trace) for index in range(len(accounts))]
    states = [{'bot_id': bot.bot_id, 'connected': False, 'authenticated': False,
               'status': 'FAIL', 'code': None} for bot in bots]
    start = time.monotonic()
    started_at = datetime.now(timezone.utc).isoformat()
    login_gate = None
    auth_task = None
    auth_records = []
    login_burst = schedule is not None and schedule.plan['profile'] == 'login-burst'
    if login_burst:
        login_gate = asyncio.Barrier(len(bots))

    async def prepare(bot, username, state):
        """Kết nối/login; bắt lỗi từng bot để vẫn có report cho cả nhóm."""
        group = 'probe'
        if schedule is not None:
            group = schedule.plan['bots'][bot.bot_id - 1]['group']
        bot.group = group
        if schedule is not None:
            bot.expected_errors = schedule.plan.get('expected_rejections', {}).get(group, {})
        bot.measurement = {'phase': 'setup', 'group': group}
        try:
            await bot.connect()
            state['connected'] = True
            if login_gate is not None:
                await login_gate.wait()
            bot.measurement = {'phase': 'auth', 'group': group}
            # Setup 50 người cũng đi qua hash queue; timeout lệnh thường 5 s không đủ.
            bot.timeout = 60
            login = await bot.request('auth.login', {'username': username, 'password': password})
            if not login['ok']:
                raise RuntimeError('authentication not applied')
            if require_user and login['body']['user']['role'] != 'USER':
                raise ValueError('Exam requires a USER account')
            state['authenticated'] = True
        except Exception as error:
            state['code'] = type(error).__name__
            if login_gate is not None:
                await login_gate.abort()
        finally:
            bot.timeout = timeout
            bot.measurement = {'phase': 'setup', 'group': group}

    async def execute(bot, state):
        """Không chạy behavior nếu auth lỗi; group barrier được runner cấp."""
        if not state['authenticated']:
            return
        try:
            context = {'seed': seed, 'random': random.Random(seed + bot.bot_id),
                       'barrier': barrier, 'run_id': run_id, 'schedule': schedule, 'bots': tuple(bots)}
            workload_timeout = timeout * 4
            if schedule is not None:
                workload_timeout += schedule.duration + 180
            if behavior_timeout is not None:
                workload_timeout = behavior_timeout
            evidence = await asyncio.wait_for(behavior(bot, context), workload_timeout)
            if evidence is not None:
                state['exam'] = evidence
            state['status'] = 'PASS'
        except Exception as error:
            state['code'] = type(error).__name__
            await barrier.abort()
            if schedule is not None:
                await schedule.barrier.abort()

    try:
        await asyncio.gather(*(prepare(bot, account, state)
                               for bot, account, state in zip(bots, accounts, states)))
        # Chỉ những bot auth thành công tham gia barrier, tránh chờ peer đã lỗi.
        barrier = asyncio.Barrier(max(1, sum(state['authenticated'] for state in states)))
        if schedule is None or all(state['authenticated'] for state in states):
            if auth_plan is not None:
                auth_task = asyncio.create_task(auth_during_steady(
                    host, port, auth_accounts, password, timeout, trace, schedule, auth_records))
            await asyncio.gather(*(execute(bot, state) for bot, state in zip(bots, states)))
            if (auth_task is not None and schedule.t0 is not None
                    and all(state['status'] == 'PASS' for state in states)):
                await auth_task
    finally:
        if auth_task is not None:
            if not auth_task.done():
                auth_task.cancel()
            await asyncio.gather(auth_task, return_exceptions=True)
        await asyncio.gather(*(bot.close() for bot in bots))
    for bot, state in zip(bots, states):
        state['event_frame_bytes'] = bot.event_frame_bytes
    summary = summarize(trace)
    status = 'PASS'
    if (any(state['status'] != 'PASS' for state in states)
            or any(row['status'] not in ('ACK', 'EXPECTED_REJECTION') for row in trace)
            or any(outcome not in ('ACK', 'EXPECTED_REJECTION') for outcome in summary['outcomes'])):
        status = 'FAIL'
    report = {'run_id': run_id, 'started_at': started_at, 'status': status, 'scope': 'small NET login probe; no exam/LAN/50-user acceptance',
            'seed': seed, 'host': host, 'port': port, 'start_mono': start,
            'elapsed_ms': (time.monotonic() - start) * 1000,
            'bots': states, 'summary': summary, 'trace': trace,
            'by_type': {kind: summarize([row for row in trace if row['type'] == kind])
                        for kind in sorted({row['type'] for row in trace})},
            'acceptance': {'AC-15': 'NOT_RUN', 'AC-16': 'NOT_RUN',
                           'full_exam': 'NOT_RUN', 'database_oracle': 'NOT_RUN'}}
    if auth_plan is not None:
        report['auth_slots'] = auth_records
    report['measurements'] = {}
    labels = {(row.get('group'), row.get('phase'), row['type']) for row in trace}
    for group, phase, kind in sorted(labels):
        report['measurements'][f'{group}/{phase}/{kind}'] = summarize([
            row for row in trace if (row.get('group'), row.get('phase'), row['type']) == (group, phase, kind)])
    if groups is not None:
        report.update(scope='NET exam/practice profile; no LAN/50-user acceptance', groups=groups)
        report['acceptance']['full_exam'] = status
    return apply_schedule_report(report, schedule)


def generator_build():
    """Git là metadata tùy chọn: chạy từ ZIP/máy thiếu git vẫn phải giữ report thực."""
    result = {'generator_commit': None, 'generator_working_tree_dirty': None}
    root = Path(__file__).resolve().parents[2]
    try:
        revision = subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=root,
                                  capture_output=True, text=True, check=False)
        dirty = subprocess.run(['git', 'status', '--porcelain'], cwd=root,
                               capture_output=True, text=True, check=False)
        if revision.returncode == 0:
            result['generator_commit'] = revision.stdout.strip()
        if dirty.returncode == 0:
            result['generator_working_tree_dirty'] = bool(dirty.stdout.strip())
    except OSError:
        # Không in stderr/exception hoặc bỏ kết quả workload vì thiếu metadata build.
        pass
    return result


def main():
    """CLI không nhận mật khẩu qua argv; tài khoản test đọc từ file JSON."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--host')
    parser.add_argument('--port', type=int)
    parser.add_argument('--accounts', type=Path)
    parser.add_argument('--timeout', type=float, default=5)
    parser.add_argument('--seed', type=int, default=1)
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--exam', action='store_true', help='Run the Sprint 1 exam scenario with five test USERs')
    parser.add_argument('--profile', help='Tên profile scheduler hoặc đường dẫn JSON nhóm')
    parser.add_argument('--manifest', type=Path, help='Sanitized server build/config/machine metadata JSON')
    parser.add_argument('--dataset', choices=['S', 'M'], default='S')
    parser.add_argument('--run-id', help='32 lowercase hex shared with EXAM_LOAD_RUN_ID on server')
    parser.add_argument('--plan-only', action='store_true')
    parser.add_argument('--burst-save', action='store_true', help='20 extra save bursts inside steady window')
    parser.add_argument('--scenario', choices=['burst-submit', 'deadline'],
                        help='Separate OPEN submit or 900-second timer case; requires steady50/S')
    parser.add_argument('--bots', type=int, choices=[5, 20, 50], help='Ramp-up size for steady50; duration unchanged')
    parser.add_argument('--auth-accounts', type=Path, help='10 distinct auth-only USERs for login during steady')
    args = parser.parse_args()
    try:
        if (args.exam and args.profile is not None) or (args.burst_save and args.profile is None):
            raise ValueError('use --exam legacy or --profile, not both')
        if args.profile != 'steady50' and (args.bots is not None or args.auth_accounts is not None):
            raise ValueError('ramp/auth require steady50 profile')
        if args.scenario is not None and (args.profile != 'steady50' or args.dataset != 'S'
                                          or args.burst_save or args.auth_accounts is not None):
            raise ValueError('scenario requires steady50/S without burst-save or auth load')
        manifest = None
        if args.manifest is not None:
            manifest = read_manifest(args.manifest)
        plan = None
        schedule = None
        if args.profile in PROFILES:
            plan = make_plan(args.profile, args.seed, args.dataset, bots=args.bots,
                             auth_load=args.auth_accounts is not None)
            if args.scenario is not None:
                plan['scenario'] = args.scenario
                plan['exam_duration_seconds'] = 1200
                plan['expected_saves'] = 0
                plan['groups'] = {'exam': 0}
                plan['saves_per_bot'] = 0
                if args.scenario == 'deadline':
                    plan['exam_duration_seconds'] = 900
                    plan['expected_saves'] = None
                    plan['groups'] = {'exam': None}
                    plan['saves_per_bot'] = None
            if args.burst_save:
                if args.profile == 'login-burst':
                    raise ValueError('save burst requires exam profile')
                add_save_bursts(plan)
            schedule = Schedule(plan)
        if args.burst_save and schedule is None:
            raise ValueError('named scheduler profile required for burst')
        if args.plan_only:
            if plan is None:
                raise ValueError('profile required')
            args.output.parent.mkdir(parents=True, exist_ok=True)
            args.output.write_text(json.dumps({'status': 'NOT_RUN', 'plan': plan}, indent=2) + '\n')
            print(json.dumps({'status': 'NOT_RUN', 'expected_saves': plan['expected_saves'], 'groups': plan['groups']}))
            return 0
        if args.accounts is None or args.host is None or args.port is None:
            raise ValueError('host/port/accounts required')
        accounts = json.loads(args.accounts.read_text())
        if (not isinstance(accounts, list) or not 1 <= len(accounts) <= 50
                or any(not isinstance(name, str) or not name for name in accounts)
                or len(set(accounts)) != len(accounts)
                or (args.exam and args.profile is None and len(accounts) != EXAM_BOTS)
                or (plan is not None and len(accounts) != len(plan['bots']))
                or not 1 <= args.port <= 65535
                or not math.isfinite(args.timeout) or not 0 < args.timeout <= 60):
            raise ValueError('invalid arguments')
        if args.profile == 'mixed':
            args.output.parent.mkdir(parents=True, exist_ok=True)
            args.output.write_text(json.dumps({'status': 'BLOCKED', 'plan': plan,
                'reason': 'Mixed NET run requires the practice.start provider (T30).'}, indent=2) + '\n')
            print('BLOCKED: mixed requires practice.start (T30).', file=sys.stderr)
            return 1
        auth_accounts = None
        if args.auth_accounts is not None:
            auth_accounts = json.loads(args.auth_accounts.read_text())
            if not isinstance(auth_accounts, list):
                raise ValueError('invalid auth account list')
        groups = None
        behavior = login_probe
        if args.profile in ('steady50', 'steady49'):
            config = EXAM_CONFIG_M if args.dataset == 'M' else EXAM_CONFIG
            if args.scenario == 'deadline':
                config = {**config, 'duration_seconds': 900}
            groups = [{'kind': 'EXAM', 'bots': len(accounts), 'config': config}]
        elif args.profile is not None and schedule is None:
            groups = validate_groups(json.loads(Path(args.profile).read_text(encoding='utf-8')), len(accounts))
        elif args.exam:
            behavior = exam_behavior()
        password = getpass.getpass('Test USER password: ')
        report = asyncio.run(run(args.host, args.port, accounts, password, args.timeout, args.seed,
                                behavior=behavior, schedule=schedule, run_id=args.run_id,
                                groups=groups, require_user=args.exam, auth_accounts=auth_accounts))
        if args.exam and args.profile is None:
            report['scope'] = 'five-user NET exam loopback/scenario; no LAN/50-user or DB oracle acceptance'
            report['exam_config'] = EXAM_CONFIG
            report['acceptance']['full_exam'] = report['status']
        report['environment'] = {'python': sys.version.split()[0], 'platform': platform.platform(),
                                 'generator_machine': platform.machine(), 'topology': 'operator must record LAN/loopback'}
        report['environment'].update(generator_build())
        report['server_manifest'] = manifest
        metadata_status = 'NOT_RECORDED'
        if manifest is not None:
            metadata_status = 'RECORDED'
        report['server_evidence'] = {'build_config_versions': metadata_status, 'resources': 'NOT_RUN',
                                     'database_oracle': 'NOT_RUN', 'LAN': 'NOT_RUN'}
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
