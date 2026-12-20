#!/usr/bin/env python3
"""Lấy mẫu Linux tại máy server; chỉ đọc /proc, disk test, không chạy SSH/seed."""
import argparse
from datetime import datetime, timezone
import asyncio
import json
import os
from pathlib import Path
import re
import shutil
import sys
import time


def linux_sample(pids, interface, device, database, proc=Path('/proc')):
    """CPU ticks/RSS/IO từng process, NIC/disk toàn host; không đọc cmdline/environ."""
    sample = {'mono': time.monotonic(), 'processes': {}}
    ticks = os.sysconf('SC_CLK_TCK')
    page = os.sysconf('SC_PAGE_SIZE')
    for label, pid in pids.items():
        process = proc / str(pid)
        fields = (process / 'stat').read_text().rsplit(')', 1)[1].split()
        io = dict(line.split(':', 1) for line in (process / 'io').read_text().splitlines())
        sample['processes'][label] = {
            'pid': pid, 'start_ticks': int(fields[19]),
            'cpu_seconds': (int(fields[11]) + int(fields[12])) / ticks,
            'rss_bytes': int(fields[21]) * page,
            'read_bytes': int(io['read_bytes']), 'write_bytes': int(io['write_bytes'])}
    interfaces = {}
    for line in (proc / 'net/dev').read_text().splitlines()[2:]:
        name, values = line.split(':', 1)
        values = values.split()
        interfaces[name.strip()] = {'rx_bytes': int(values[0]), 'tx_bytes': int(values[8])}
    sample['nic'] = interfaces[interface]
    disks = {}
    for line in (proc / 'diskstats').read_text().splitlines():
        fields = line.split()
        disks[fields[2]] = {'read_sectors': int(fields[5]), 'write_sectors': int(fields[9]),
                            'busy_ms': int(fields[12])}
    sample['disk'] = disks[device]
    sample['disk_free_bytes'] = shutil.disk_usage(database.parent).free
    sample['database_bytes'] = database.stat().st_size
    sample['wal_bytes'] = 0
    wal = Path(str(database) + '-wal')
    if wal.exists():
        sample['wal_bytes'] = wal.stat().st_size
    return sample


async def collect(pids, interface, device, database, seconds, run_id, output):
    """Lấy mẫu mỗi giây; giữ mẫu đã có khi lỗi/hủy, caller phải await trước dừng server."""
    report = {'run_id': run_id, 'platform': sys.platform, 'status': 'PASS', 'samples': [], 'missed_samples': 0,
              'started_at': datetime.now(timezone.utc).isoformat(),
              'cpu_unit': 'percent of one logical CPU; may exceed 100',
              'nic_scope': 'host interface', 'disk_scope': 'host block device; sector=512 bytes'}
    t0 = time.monotonic()
    previous = None
    try:
        for index in range(int(seconds) + 1):
            await asyncio.sleep(max(0, t0 + index - time.monotonic()))
            if time.monotonic() >= t0 + index + 1:
                report['missed_samples'] += 1
                report['status'] = 'FAIL'
                continue
            sample = await asyncio.to_thread(linux_sample, pids, interface, device, database)
            sample['lag_ms'] = max(0, sample['mono'] - (t0 + index)) * 1000
            if previous is not None:
                elapsed = sample['mono'] - previous['mono']
                for label, process in sample['processes'].items():
                    old = previous['processes'][label]
                    if old['start_ticks'] != process['start_ticks']:
                        raise ValueError('process replaced')
                    process['cpu_percent'] = (process['cpu_seconds'] - old['cpu_seconds']) / elapsed * 100
            sample['total_rss_bytes'] = sum(row['rss_bytes'] for row in sample['processes'].values())
            report['samples'].append(sample)
            previous = sample
    except asyncio.CancelledError:
        report['status'] = 'FAIL'
        report['error'] = 'CANCELLED'
        raise
    except (OSError, ValueError, KeyError, IndexError) as error:
        report['status'] = 'FAIL'
        report['error'] = type(error).__name__
    finally:
        # Hủy task vẫn lưu các mẫu hoàn tất; không nuốt cancellation hoặc giả đủ cửa sổ đo.
        report['ended_at'] = datetime.now(timezone.utc).isoformat()
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(report, indent=2) + '\n')
    return report


def main():
    """Chạy trên server Linux bằng đúng user sở hữu hai process test."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--server-pid', type=int, required=True)
    parser.add_argument('--business-pid', type=int, required=True)
    parser.add_argument('--interface', required=True)
    parser.add_argument('--disk-device', required=True)
    parser.add_argument('--database', type=Path, required=True)
    parser.add_argument('--seconds', type=int, required=True)
    parser.add_argument('--run-id', required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    if (sys.platform != 'linux' or not re.fullmatch('[0-9a-f]{32}', args.run_id)
            or min(args.server_pid, args.business_pid, args.seconds) <= 0
            or args.seconds > 7200 or args.server_pid == args.business_pid):
        parser.error('Linux, two distinct process IDs, duration 1..7200 and hex run ID required')
    report = asyncio.run(collect({'C': args.server_pid, 'Node': args.business_pid}, args.interface,
                                args.disk_device, args.database, args.seconds, args.run_id, args.output))
    print(json.dumps({'status': report['status'], 'samples': len(report['samples'])}))
    if report['status'] != 'PASS':
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
