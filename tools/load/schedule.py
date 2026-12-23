"""Lịch tải C11 dùng chung; behavior chỉ cung cấp thao tác nghiệp vụ từng bot."""
import asyncio
from collections import Counter
import math
import random
import time

PROFILES = {
    'steady50': {'exam': 50},
    'steady49': {'exam': 49},
    'mixed': {'room_a': 30, 'room_b': 10, 'practice': 10},
    'login-burst': {'auth': 50},
}
STEADY_SECONDS = 900
SLOT_SECONDS = 5
DRAIN_SECONDS = 5
BARRIER_SECONDS = .1


def make_plan(profile, seed, dataset='S', *, bots=None, auth_load=False):
    """Sinh phase đúng một lần; nhóm khỏe và denominator cố định trước khi gửi."""
    if profile not in PROFILES or dataset not in ('S', 'M'):
        raise ValueError('invalid profile/dataset')
    groups = PROFILES[profile]
    if bots is not None:
        if profile != 'steady50' or type(bots) is not int or bots not in (5, 20, 50):
            raise ValueError('ramp requires steady50 and 5/20/50 bots')
        groups = {'exam': bots}
    if auth_load and profile != 'steady50':
        raise ValueError('auth load requires steady50')
    peers = []
    generator = random.Random(seed)
    for group, count in groups.items():
        for _ in range(count):
            peers.append({'bot_id': len(peers) + 1, 'group': group,
                          'phase_seconds': generator.random() * SLOT_SECONDS})
    saves = 180
    if profile == 'login-burst':
        saves = 0
    plan = {'profile': profile, 'seed': seed, 'dataset': dataset,
            'steady_seconds': STEADY_SECONDS, 'slot_seconds': SLOT_SECONDS,
            'drain_seconds': DRAIN_SECONDS, 'saves_per_bot': saves,
            'expected_saves': len(peers) * saves,
            'groups': {name: count * saves for name, count in groups.items()},
            'ramp_up': profile == 'steady50' and len(peers) != 50,
            'bots': peers}
    if auth_load:
        plan['auth_load'] = {'account_count': 10, 'timeout_seconds': 60,
                             'offsets': list(range(30, STEADY_SECONDS, 10))}
    return plan


def percentile(values):
    """Nearest-rank theo 04 §8; không có mẫu trả null, không biến lỗi thành 0 ms."""
    ordered = sorted(values)
    result = {}
    for name, fraction in [('p50', .5), ('p95', .95), ('p99', .99), ('max', 1)]:
        result[name] = None
        if ordered:
            result[name] = ordered[math.ceil(fraction * len(ordered)) - 1]
    return result


def add_save_bursts(plan):
    """Đặt trước 20 burst vào khoảng trống của lịch 10 s, giữ nguyên mọi slot gốc.

    Save/read/ping có phase cố định. Chọn khoảng trống lớn nhất trước run để
    không cố ý đè burst lên request của cùng bot; runtime vẫn báo mọi MISSED.
    """
    schedule = Schedule(plan)
    points = {0., 10.}
    for bot in plan['bots']:
        for offset, _, _ in schedule.timeline(bot['bot_id']):
            if offset < 10:
                points.add(offset)
    edges = sorted(points)
    left, right = max(zip(edges, edges[1:]), key=lambda pair: pair[1] - pair[0])
    phase = (left + right) / 2
    plan['burst_save_offsets'] = [20 + phase + index * 40 for index in range(20)]
    plan['burst_clearance_ms'] = (right - left) * 500


class Schedule:
    """Một lịch chung/run, một thao tác đang chạy/bot, không queue lại slot bị lỡ."""

    def __init__(self, plan, *, duration=None, interval=None):
        """Duration/interval rút ngắn chỉ dành test; report luôn đánh preview."""
        self.plan = plan
        self.duration = STEADY_SECONDS
        self.interval = SLOT_SECONDS
        if duration is not None:
            self.duration = duration
        if interval is not None:
            self.interval = interval
        if (not math.isfinite(self.duration) or not math.isfinite(self.interval)
                or self.duration <= 0 or self.interval <= 0):
            raise ValueError('invalid schedule')
        self.preview = (self.duration != STEADY_SECONDS or self.interval != SLOT_SECONDS
                        or plan.get('ramp_up', False))
        self.until_deadline = plan.get('scenario') == 'deadline'
        # LT-05 giữ bài 900 s; cửa sổ tải sau setup không phải LT-02 đủ 900 s.
        if self.until_deadline:
            self.preview = True
        self.barrier = asyncio.Barrier(len(plan['bots']))
        self.ready_count = 0
        self.deadlines = []
        self.t0 = None
        self.started = asyncio.Event()
        self.records = []
        self.bursts = []

    def slots(self, bot_id):
        """Lịch tuyệt đối; không phụ thuộc số ACK hay tốc độ server."""
        if self.plan['profile'] == 'login-burst':
            return []
        bot = self.plan['bots'][bot_id - 1]
        phase = bot['phase_seconds'] / SLOT_SECONDS * self.interval
        count = math.ceil(self.duration / self.interval)
        return [phase + index * self.interval for index in range(count)
                if phase + index * self.interval < self.duration]

    def timeline(self, bot_id):
        """Khai báo trước save/read/ping/burst; report dùng cùng lịch để phát hiện thiếu mẫu."""
        if self.plan['profile'] == 'login-burst':
            return []
        events = [(offset, 'steady', index) for index, offset in enumerate(self.slots(bot_id))]
        for label, period in [('read', 5), ('ping', 10)]:
            for index in range(math.ceil(self.duration / period)):
                shift = 2
                if label == 'ping':
                    shift = 3
                offset = (self.plan['bots'][bot_id - 1]['phase_seconds'] + shift) % period
                due = index * period + offset
                if due < self.duration:
                    events.append((due, label, index))
        for index, offset in enumerate(self.plan.get('burst_save_offsets', [])):
            if not 0 <= offset < self.duration:
                raise ValueError('burst outside measurement window')
            events.append((offset, 'burst-save', index))
        events.sort()
        return events

    async def ready(self, remaining_ms):
        """Behavior gọi sau sync/warmup; không gia hạn bài để làm cho ca tải hợp lệ."""
        required = (self.duration + DRAIN_SECONDS) * 1000
        reserved_drain = DRAIN_SECONDS
        if self.until_deadline:
            required = (DRAIN_SECONDS + 1) * 1000
            # LT-05 giữ tải ghi sát hạn; drain chờ request đã gửi diễn ra sau đó.
            reserved_drain = 0
        if remaining_ms < required:
            await self.barrier.abort()
            raise ValueError('insufficient remaining exam time')
        self.deadlines.append(time.monotonic() + remaining_ms / 1000)
        self.ready_count += 1
        if self.ready_count == self.barrier.parties:
            self.t0 = time.monotonic() + .1
            if self.until_deadline:
                self.duration = min(self.deadlines) - self.t0 - .1
            if min(self.deadlines) < self.t0 + self.duration + reserved_drain:
                await self.barrier.abort()
                raise ValueError('remaining time expired during setup barrier')
        await self.barrier.wait()
        self.started.set()

    async def run_bot(self, bot, save, read, *, remaining_ms):
        """Gọi callback save/read của T33; heartbeat dùng request API chung.

        Callback save nhận slot index, tự giữ revision/operation ID và kiểm ACK.
        read không được gọi request song song. Lỗi làm các slot tiếp theo bị lỡ,
        không tự replay mutation hoặc đoán revision sau UNKNOWN.
        """
        # Bước 1: Đợi các bot cùng sẵn sàng để mọi offset dùng chung mốc t0.
        await self.ready(remaining_ms)
        events = self.timeline(bot.bot_id)
        active = None
        failed = False
        group = self.plan['bots'][bot.bot_id - 1]['group']

        async def execute(label, index, row):
            """Nhãn trace có vòng đời đúng một callback, kể cả callback retry."""
            nonlocal failed
            bot.measurement = {'phase': label, 'group': group, 'slot': index}
            try:
                if label in ('steady', 'burst-save'):
                    await save(index)
                elif label == 'read':
                    await read()
                else:
                    await bot.request('sys.ping', {'nonce': f'{bot.bot_id:08x}{index:024x}'})
                row['status'] = 'DONE'
            except (Exception, asyncio.CancelledError) as error:
                row['status'] = 'ERROR'
                row['code'] = type(error).__name__
                failed = True
            finally:
                row['ended_mono'] = time.monotonic()
                bot.measurement = {}

        try:
            # Bước 2: Bám mốc tuyệt đối. Một lượt chậm không đẩy cả lịch về sau.
            for offset, label, index in events:
                due = self.t0 + offset
                await asyncio.sleep(max(0, due - time.monotonic()))
                now = time.monotonic()
                row = {'bot_id': bot.bot_id, 'group': group, 'phase': label,
                       'slot': index, 'scheduled_mono': due,
                       'lag_ms': max(0, now - due) * 1000, 'status': 'MISSED', 'code': None}
                self.records.append(row)
                # Hết cửa sổ của slot thì bỏ qua; không gửi dồn các slot cũ.
                if failed:
                    row['code'] = 'PREVIOUS_ERROR'
                elif now >= min(due + self.interval, self.t0 + self.duration):
                    row['code'] = 'SCHEDULER_LATE'
                elif active is not None and not active.done():
                    row['code'] = 'PENDING'
                else:
                    row['status'] = 'RUNNING'
                    active = asyncio.create_task(execute(label, index, row))
            # Bước 3: Hết cửa sổ phát lệnh thì chỉ đợi tác vụ đang chạy, trong hạn drain.
            await asyncio.sleep(max(0, self.t0 + self.duration - time.monotonic()))
            if active is not None:
                try:
                    await asyncio.wait_for(asyncio.shield(active), DRAIN_SECONDS)
                except asyncio.TimeoutError:
                    active.cancel()
                    await active
        finally:
            if active is not None and not active.done():
                active.cancel()
                await active

    async def burst(self, bots, action, label):
        """Một đợt riêng; action kiểm pending/revision trước gọi request.

        Chỉ gọi khi lịch steady không bị thay thế; submit dùng ca bài OPEN riêng.
        Thời điểm barrier đo từ lần write thật trong trace, không phải lúc tạo task.
        """
        if label not in ('burst-save', 'burst-submit', 'auth', 'reconnect'):
            raise ValueError('invalid burst label')
        gate = asyncio.Barrier(len(bots))
        row = {'phase': label, 'status': 'FAIL', 'barrier_skew_ms': None,
               'completion_ms': None, 'bot_ids': [bot.bot_id for bot in bots]}
        self.bursts.append(row)
        starts = [len(bot.trace) for bot in bots]
        async def execute(bot):
            """Không tự retry; behavior giữ quyền kiểm tra kết quả nghiệp vụ."""
            await gate.wait()
            if bot.inflight:
                raise RuntimeError('pending request at burst')
            bot.measurement = {'phase': label, 'group': bot.group, 'burst': len(self.bursts) - 1}
            try:
                await action(bot)
            finally:
                bot.measurement = {}
        outcomes = await asyncio.gather(*(execute(bot) for bot in bots), return_exceptions=True)
        records = []
        for bot, start in zip(bots, starts):
            records.extend(record for record in bot.trace[start:]
                           if record['bot_id'] == bot.bot_id and record.get('phase') == label)
        sent = [record for record in records if record['sent']]
        if sent:
            first = min(record['start_mono'] for record in sent)
            first_by_bot = [min(record['start_mono'] for record in sent if record['bot_id'] == bot.bot_id)
                            for bot in bots if any(record['bot_id'] == bot.bot_id for record in sent)]
            row['barrier_skew_ms'] = (max(first_by_bot) - first) * 1000
            row['completion_ms'] = (max(record['end_mono'] for record in sent) - first) * 1000
        if (len({record['bot_id'] for record in sent}) == len(bots) and all(record['status'] == 'ACK' for record in sent)
                and not any(isinstance(outcome, BaseException) for outcome in outcomes)
                and row['barrier_skew_ms'] <= BARRIER_SECONDS * 1000):
            row['status'] = 'PASS'
            if (label in ('burst-save', 'burst-submit') and self.plan['dataset'] == 'S'
                    and row['completion_ms'] > 2000):
                row['status'] = 'FAIL'
            if label == 'auth' and row['completion_ms'] > 60000:
                row['status'] = 'FAIL'
        return row

    def summary(self):
        """Số mẫu expected giữ nguyên ngay cả khi bot dừng sớm hoặc mất kết nối."""
        steady = [row for row in self.records if row['phase'] == 'steady']
        expected = sum(len(self.slots(bot['bot_id'])) for bot in self.plan['bots'])
        counts = Counter(row['status'] for row in steady)
        status = 'PASS'
        if len(steady) != expected or counts['DONE'] != expected:
            status = 'FAIL'
        background = [row for row in self.records if row['phase'] != 'steady']
        expected_background = Counter(label for bot in self.plan['bots']
                                      for _, label, _ in self.timeline(bot['bot_id']) if label != 'steady')
        if Counter(row['phase'] for row in background) != expected_background:
            status = 'FAIL'
        expected_bursts = len(self.plan.get('burst_save_offsets', [])) * len(self.plan['bots'])
        actual_bursts = [row for row in background if row['phase'] == 'burst-save']
        if len(actual_bursts) != expected_bursts:
            status = 'FAIL'
        if any(row['status'] != 'DONE' for row in background):
            status = 'FAIL'
        return {'status': status, 'preview': self.preview, 'expected': expected,
                'recorded': len(steady), 'outcomes': dict(counts),
                'missed_reasons': dict(Counter(row['code'] for row in self.records if row['status'] == 'MISSED')),
                'scheduling_lag_ms': percentile([row['lag_ms'] for row in steady]),
                'expected_background': dict(expected_background),
                'background': dict(Counter((row['phase'] + ':' + row['status']) for row in background))}
