#!/usr/bin/env python3
"""Xếp 21 Task S2 theo dependency và bàn giao; không đổi Priority hay bắt đầu sprint."""

import argparse
import fcntl
import getpass
import json
import sys
import uuid
import warnings

import import_sprint1 as shared
import import_sprint2 as importer
import rank_sprint1 as ranking
from prepare_backlog import PEOPLE

# Theo sprint-plan §3.5. Mỗi người chọn task đầu tiên của mình đã đủ đầu vào.
ORDER = (27, 29, 62, 32, 33, 28, 35, 30, 31, 34, 63,
         36, 64, 37, 38, 65, 39, 40, 41, 42, 43)


def run(jira, records, references, mode, state, import_path, rank_path):
    """Đối soát import trước; dùng lại thuật toán Rank/readback của Sprint 1."""
    shared.require(mode in ('plan', 'apply', 'check'), 'Mode Rank không hợp lệ.')
    # Kiểm nội dung và các đầu Blocks thật; không yêu cầu provider đã Done mới nhập/xếp.
    shared.run(jira, records, 'check', import_path, state, references=references)
    ranking.run(jira, records, mode, state, rank_path, order=ORDER)


def main():
    """Giữ journal S2 riêng; cùng khóa với importer để không ghi đồng thời."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('offline', 'plan', 'apply', 'check'))
    parser.add_argument('--cloud-id', type=uuid.UUID)
    parser.add_argument('--transport', choices=('urllib', 'curl'), default='urllib',
                        help='Dùng curl có sẵn nếu urllib liên tục timeout')
    args = parser.parse_args()
    records, references = importer.source()
    order = ranking.task_order(records, ORDER)
    if args.mode == 'offline':
        for position, sid in enumerate(order, 1):
            row = records[sid]
            print(f'{position:02}. {sid} | {PEOPLE[row["assignee_alias"]]} | {row["summary"]}')
        print('Jira mutations=0. Rank không thay trạng thái dependency hoặc Priority.')
        return
    shared.require(sys.stdin.isatty() and sys.stderr.isatty(), 'Chạy trong terminal tương tác.')
    email = input('Email Atlassian: ').strip()
    with warnings.catch_warnings():
        warnings.simplefilter('error', getpass.GetPassWarning)
        token = getpass.getpass('API token: ')
    shared.require(email and token, 'Email và token là bắt buộc.')
    path = importer.STATE / 'state.json'
    shared.require(path.is_file(), 'Thiếu journal S2. Chạy import_sprint2.py apply/check trước.')
    with (importer.STATE / 'import.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        state = json.loads(path.read_text())
        run(shared.Jira(email, token, args.cloud_id, transport=args.transport), records, references,
            args.mode, state, path, importer.STATE / 'rank-state.json')


if __name__ == '__main__':
    try:
        main()
    except RuntimeError as exc:
        sys.exit(str(exc))
    except (OSError, ValueError, KeyError, TypeError, getpass.GetPassWarning, EOFError, KeyboardInterrupt):
        sys.exit('Dừng do input/file/API hoặc bị gián đoạn. Chạy rank_sprint2.py plan để đối soát.')
