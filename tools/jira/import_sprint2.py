#!/usr/bin/env python3
"""Kiểm, nhập và đối soát 21 Task S2; dùng lại Epic/provider S1 đã có."""

import argparse
import fcntl
import getpass
import json
import sys
import uuid
import warnings

import import_sprint1 as shared
from prepare_backlog import PEOPLE, ROOT, load_epics, load_tickets, validate
from ticket_adf import adf

STATE = ROOT / '.local' / 'jira-sprint2'


def source():
    """Trả Task S2 được tạo và Epic/provider chỉ đọc; kiểm toàn bộ backlog trước."""
    tickets = load_tickets()
    validate(tickets)
    selected = {row['source_id']: {**row, 'kind': 'Task',
                'description': adf(row['description_markdown'])}
                for row in tickets if row['sprint_alias'] == 'S2'}
    epic_ids = {row['epic_source_id'] for row in selected.values()}
    provider_ids = {sid for row in selected.values() for sid in row['depends_on']
                    if sid not in selected}
    references = {row['source_id']: {**row, 'kind': 'Epic'}
                  for row in load_epics() if row['source_id'] in epic_ids}
    references.update({row['source_id']: {**row, 'kind': 'Task'}
                       for row in tickets if row['source_id'] in provider_ids})
    shared.require(len(selected) == 21 and len(epic_ids) == 4,
                   'Nguồn S2 phải có 21 Task và dùng lại 4 Epic.')
    return selected, references


def main():
    """Offline không kết nối; mode online chỉ ghi Jira khi chọn apply rõ ràng."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('offline', 'plan', 'apply', 'check'))
    parser.add_argument('--cloud-id', type=uuid.UUID, help='Cloud ID nếu token có scope')
    parser.add_argument('--transport', choices=('urllib', 'curl'), default='urllib',
                        help='Dùng curl có sẵn nếu urllib liên tục timeout')
    args = parser.parse_args()
    records, references = source()
    if args.mode == 'offline':
        edges = sum(len(row['depends_on']) for row in records.values())
        external = sum(sid in references for row in records.values() for sid in row['depends_on'])
        print(f'OFFLINE: {len(records)} Task S2, 0 Epic mới, {len(references)} tham chiếu đã có; '
              f'{edges} Blocks ({external} từ S1, {edges - external} nội bộ S2).')
        for sid, row in records.items():
            print(f'{sid} | {PEOPLE[row["assignee_alias"]]} | {row["summary"]}')
        print('ADF đã tạo từ nguồn đầy đủ; Jira mutations=0.')
        return
    shared.require(sys.stdin.isatty() and sys.stderr.isatty(), 'Chạy trong terminal tương tác.')
    email = input('Email Atlassian: ').strip()
    with warnings.catch_warnings():
        warnings.simplefilter('error', getpass.GetPassWarning)
        token = getpass.getpass('API token: ')
    shared.require(email and token, 'Email và token là bắt buộc.')
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = STATE / 'state.json'
    with (STATE / 'import.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        state = {'mapping': {}, 'pending': None}
        if path.exists():
            state = json.loads(path.read_text())
        shared.run(shared.Jira(email, token, args.cloud_id, transport=args.transport), records, args.mode, path, state,
                   references=references)


if __name__ == '__main__':
    try:
        main()
    except RuntimeError as exc:
        sys.exit(str(exc))
    except (OSError, ValueError, KeyError, TypeError, getpass.GetPassWarning, EOFError, KeyboardInterrupt):
        sys.exit('Dừng do input/file/API hoặc bị gián đoạn. Chạy import_sprint2.py plan để đối soát.')
