#!/usr/bin/env python3
"""Xem metadata JSONL client/server; chỉ đọc, không sửa log hay kết luận nghiệm thu."""
import argparse
from datetime import datetime, timezone
import json
import re
import sys

# Bound theo logger server (1 KiB gồm LF); dùng readline có giới hạn cả với raw stderr.
LINE_BYTES = 1024
SHORT_ID_LENGTH = 8
COMMANDS = frozenset('''sys.hello sys.ping auth.register auth.login auth.logout auth.resume
state.get operation.get catalog.list room.list room.get room.create room.configure room.join
room.leave room.cancel room.start room.end room.results history.list practice.start
answer.save attempt.get attempt.items attempt.submit result.get result.items
admin.topic.list admin.topic.create admin.topic.update admin.question.list
admin.question.create admin.question.update unknown'''.split())
EVENTS = {
    'process_started': ('PROCESS', 'Tiến trình đã khởi động'),
    'process_stopped': ('PROCESS', 'Tiến trình đã dừng'),
    'transport_opened': ('TCP', 'Đã mở kết nối TCP'),
    'transport_closed': ('TCP', 'Đã đóng kết nối TCP'),
    'business_error': ('PROCESS', 'Nghiệp vụ báo lỗi; log chưa có nguyên nhân cụ thể'),
    'queue_pressure': ('QUEUE', 'Hàng đợi có áp lực'),
    'request_received': ('RECEIVE', 'Đã nhận frame yêu cầu'),
    'request_finished': ('RESULT', 'Đã có kết quả từ nghiệp vụ'),
    'response_queued': ('QUEUED', 'Đã đưa phản hồi vào queue gửi'),
    'request_queued': ('QUEUED', 'Đã đưa yêu cầu vào queue gửi'),
    'response_received': ('RECEIVE', 'Đã nhận frame phản hồi'),
}
REASONS = {
    'connection_changed': {
        'START': 'Bắt đầu kết nối', 'CONNECTED': 'Đã kết nối máy chủ',
        'RETRY': 'Đã lên lịch thử kết nối lại', 'NETWORK_ERROR': 'Lỗi kết nối mạng',
        'TIMEOUT': 'Hết thời gian chờ kết nối/yêu cầu', 'STOPPED': 'Kết nối đã dừng',
        'SERVER_CHANGED': 'Server instance đã thay đổi',
    },
    'auth_changed': {
        'PROCESS_START': 'Tiến trình client đã khởi động', 'LOGIN': 'Đã chuyển sang trạng thái đăng nhập',
        'LOGOUT': 'Đã chuyển sang trạng thái đăng xuất', 'RESUME': 'Đã khôi phục phiên đăng nhập',
        'EXPIRED': 'Phiên đăng nhập đã hết hạn', 'REPLACED': 'Phiên không còn hợp lệ hoặc đã bị thay thế',
        'SERVER_CHANGED': 'Server đã đổi; cần xác thực lại',
    },
}
KEYS = frozenset('''timestamp severity source event connection_id generation request_id operation_id
queue_bytes type ok error_code socket_generation reason username'''.split())


def unique_object(pairs):
    """@brief Từ chối key trùng vì json.loads mặc định làm mất thông tin này.

    @param pairs Các cặp key/value do parser chuẩn cấp.
    @return Object mới; ném ValueError nếu key trùng.
    """
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('duplicate key')
        result[key] = value
    return result


def parse_record(raw):
    """@brief Kiểm metadata runtime theo schema logger; không xuất raw input khi lỗi.

    @param raw Một dòng bytes có bound do iter_lines cấp.
    @return Object hợp lệ hoặc None; không nhận body/message/exception/metric tải.
    """
    try:
        row = json.loads(raw, object_pairs_hook=unique_object)
        if not isinstance(row, dict) or not set(row) <= KEYS:
            return None
        if not {'timestamp', 'severity', 'source', 'event'} <= row.keys():
            return None
        if row['source'] not in ('C', 'Node', 'ClientC') or row['severity'] not in ('INFO', 'WARN', 'ERROR'):
            return None
        if row['event'] not in EVENTS and row['event'] not in REASONS:
            return None
        if not isinstance(row['timestamp'], str) or not re.fullmatch(
                r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z', row['timestamp']):
            return None
        datetime.fromisoformat(row['timestamp'].replace('Z', '+00:00'))
        for key in ('request_id', 'operation_id'):
            if key in row and (not isinstance(row[key], str) or not re.fullmatch(r'[0-9a-f]{32}', row[key])):
                return None
        for key in ('connection_id', 'socket_generation'):
            if key in row and (not isinstance(row[key], str) or not re.fullmatch(r'0|[1-9][0-9]{0,19}', row[key])):
                return None
        if ('connection_id' in row) != ('generation' in row):
            return None
        for key, maximum in (('generation', 4294967295), ('queue_bytes', 8388608)):
            if key in row and (type(row[key]) is not int or not 0 <= row[key] <= maximum):
                return None
        if 'generation' in row and row['generation'] == 0:
            return None
        if 'username' in row and (row['source'] != 'C' or 'connection_id' not in row
                                  or not isinstance(row['username'], str)
                                  or not re.fullmatch(r'[a-z0-9_]{3,32}', row['username'])):
            return None
        if 'type' in row and row['type'] not in COMMANDS:
            return None
        if 'ok' in row and type(row['ok']) is not bool:
            return None
        if 'error_code' in row and (not isinstance(row['error_code'], str) or not re.fullmatch(
                r'[A-Z][A-Z0-9_]{0,63}', row['error_code'])):
            return None
        if row['event'] in REASONS:
            if row.get('reason') not in REASONS[row['event']]:
                return None
        elif 'reason' in row:
            return None
        return row
    except (ValueError, TypeError, UnicodeError, RecursionError):
        return None


def iter_lines(stream):
    """@brief Đọc từng dòng có bound; dòng quá dài bị drain, không giữ raw vô hạn.

    @param stream Stream binary borrowed từ file hoặc stdin.
    @return Iterator dòng bytes hoặc None khi oversize; EOF không tạo sự kiện giả.
    """
    while True:
        raw = stream.readline(LINE_BYTES + 1)
        if not raw:
            return
        if len(raw) > LINE_BYTES:
            while raw and not raw.endswith(b'\n'):
                raw = stream.readline(LINE_BYTES + 1)
            yield None
        else:
            yield raw


def visible(row, args):
    """@brief Lọc chính xác metadata trước khi rút gọn ID, không suy request còn pending.

    @param row Record đã kiểm.
    @param args Tùy chọn CLI do argparse cấp.
    @return True nếu cần hiển thị.
    """
    for option, field in (('request_id', 'request_id'), ('type', 'type'), ('source', 'source'),
                          ('level', 'severity'), ('socket_generation', 'socket_generation')):
        value = getattr(args, option)
        if value is not None and row.get(field) != value:
            return False
    if args.connection is not None:
        connection = row.get('connection_id', '')
        if '/' in args.connection:
            connection += '/' + str(row.get('generation', ''))
        if connection != args.connection:
            return False
    # Ẩn ping bình thường; giữ mọi WARN/ERROR hoặc phản hồi ok:false.
    failure = row['severity'] in ('WARN', 'ERROR') or row.get('ok') is False
    # Bộ lọc người dùng vẫn áp dụng; chỉ bỏ rút gọn demo đối với lỗi/cảnh báo.
    if args.mode == 'demo' and not failure:
        if row.get('type') == 'sys.ping' and not args.show_heartbeat:
            return False
        if row['event'] in ('request_queued', 'request_received'):
            return False
        if row['event'] == 'response_queued' and row.get('type') not in ('sys.hello', 'sys.ping'):
            return False
    return True


def format_record(row, args):
    """@brief Định dạng một record độc lập, không ghép clock hai máy hoặc tự gán OK.

    @param row Record đã kiểm, không bị sửa.
    @param args Tùy chọn giờ và ID.
    @return Dòng text, chỉ chứa metadata đã kiểm và mô tả cố định.
    """
    stamp = datetime.fromisoformat(row['timestamp'].replace('Z', '+00:00'))
    if args.timezone == 'local':
        stamp = stamp.astimezone()
    else:
        stamp = stamp.astimezone(timezone.utc)
    event = row['event']
    if event in REASONS:
        label = 'TCP'
        if event == 'auth_changed':
            label = 'SESSION'
        description = REASONS[event][row['reason']]
    else:
        label, description = EVENTS[event]
    fields = [stamp.isoformat(timespec='milliseconds'), row['severity'].ljust(5), row['source'].ljust(7),
              '[' + label + ']', description]
    if 'type' in row:
        fields.append('type=' + row['type'])
    if 'ok' in row:
        result = 'OK'
        if not row['ok']:
            result = 'FAIL'
        fields.append('result=' + result)
    if 'error_code' in row:
        fields.append('code=' + row['error_code'])
    if 'connection_id' in row:
        fields.append('conn=' + row['connection_id'] + '/' + str(row['generation']))
    if 'username' in row:
        fields.append('user=' + row['username'])
    if 'socket_generation' in row:
        fields.append('socket=' + row['socket_generation'])
    for key, label in (('request_id', 'req'), ('operation_id', 'op')):
        if key in row:
            value = row[key]
            if not args.full_ids:
                value = value[:SHORT_ID_LENGTH] + '…'
            fields.append(label + '=' + value)
    return '  '.join(fields)


def parser():
    """@brief Khai báo CLI chỉ đọc file/stdin, dùng tail -F sẵn có cho follow/rotation.

    @return ArgumentParser chuẩn, không thêm dependency hoặc sửa config ứng dụng.
    """
    result = argparse.ArgumentParser(description=__doc__)
    result.add_argument('file', nargs='?', default='-', help='JSONL để xem lại; - đọc stdin (mặc định)')
    result.add_argument('--mode', choices=('demo', 'detail'), default='demo')
    result.add_argument('--show-heartbeat', action='store_true', help='Hiện ping thành công trong demo')
    result.add_argument('--full-ids', action='store_true', help='Hiện ID đầy đủ; bộ lọc luôn so đầy đủ')
    result.add_argument('--timezone', choices=('local', 'utc'), default='local')
    result.add_argument('--request-id', help='ID NET đầy đủ, so khớp chính xác')
    result.add_argument('--connection', help='Connection ID server hoặc ID/generation')
    result.add_argument('--socket-generation', help='Generation client, khác identity server')
    result.add_argument('--type', choices=sorted(COMMANDS))
    result.add_argument('--source', choices=('C', 'Node', 'ClientC'))
    result.add_argument('--level', choices=('INFO', 'WARN', 'ERROR'), help='Lọc mức chính xác')
    return result


def main(argv=None):
    """@brief Đọc và in line-buffered; skip input lạ mà không đưa raw/secret ra stderr.

    @param argv Danh sách tùy chọn hoặc None để argparse dùng sys.argv.
    @return Mã thoát 0 khi đọc xong/dừng pipe, 1 khi lỗi file/input.
    """
    args = parser().parse_args(argv)
    stream = sys.stdin.buffer
    owned = args.file != '-'
    skipped = 0
    try:
        if owned:
            stream = open(args.file, 'rb')
        for raw in iter_lines(stream):
            row = None
            if raw is not None:
                row = parse_record(raw)
            if row is None:
                skipped += 1
            elif visible(row, args):
                print(format_record(row, args), flush=True)
        if skipped:
            print(f'log-view: bỏ {skipped} dòng ngoài schema/runtime hoặc quá dài; xem nguồn gốc riêng.', file=sys.stderr)
        return 0
    except (BrokenPipeError, KeyboardInterrupt):
        return 0
    except OSError:
        print('log-view: không đọc được input.', file=sys.stderr)
        return 1
    finally:
        if owned and stream is not sys.stdin.buffer:
            stream.close()


if __name__ == '__main__':
    sys.exit(main())
