#!/usr/bin/env python3
"""Ghép report driver với log bounded và mẫu Linux cùng run ID; không đọc SQLite/key."""
import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path
import re
import sys

from schedule import percentile

STAGES = ('net_frame', 'bp_enqueue', 'bp_sent', 'node_dispatch', 'commit_done',
          'node_response', 'bp_response', 'tcp_enqueue')
PEAKS = ('bp_tx_bytes', 'tcp_tx_bytes', 'node_input_bytes', 'node_output_bytes',
         'auth_waiting', 'auth_running', 'event_loop_lag_us', 'log_dropped')
TIMER_STAGES = ('deadline_commit',)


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
    percentiles = percentile(latencies)
    return {'logical_operations': len(groups),
            'network_attempts': sum(row['sent'] for row in trace),
            'retries': sum(row['sent'] and row['attempt'] > 1 for row in trace),
            'outcomes': dict(outcomes),
            'errors': dict(Counter(row['code'] for row in trace if row['code'])),
            'logical_latency_ms': percentiles,
            'attempt_rtt_ms': percentile([(row['end_mono'] - row['start_mono']) * 1000
                                         for row in trace if row['status'] == 'ACK'])}


def apply_schedule_report(report, schedule):
    """Kiểm count/latency/burst theo plan đã chốt; không tự đánh PASS toàn LT."""
    if schedule is None:
        return report
    trace = report['trace']
    login_burst = schedule.plan['profile'] == 'login-burst'
    report['plan'] = schedule.plan
    scenario = schedule.plan.get('scenario')
    # LT-04 đo cùng clock generator, gồm cả setup sau start và toàn bộ trang cuối.
    exams = [bot.get('exam', {}) for bot in report.get('bots', [])]
    start = {'status': 'FAIL', 'bots': len(exams), 'completion_ms': None,
             'payload_bytes': [exam.get('items_payload_bytes', 0) for exam in exams]}
    if exams and all(exam.get('start_sent_mono') is not None and exam.get('items_ready_mono') is not None
                     for exam in exams):
        first = min(exam['start_sent_mono'] for exam in exams)
        elapsed = (max(exam['items_ready_mono'] for exam in exams) - first) * 1000
        start.update(completion_ms=elapsed)
        if (len(exams) == len(schedule.plan['bots']) and all(bot['status'] == 'PASS' for bot in report['bots'])
                and all(exam['start_sent_mono'] == first for exam in exams) and 0 <= elapsed <= 2000):
            start['status'] = 'PASS'
    report['start_to_last_page'] = start
    if (schedule.plan['dataset'] == 'S' and (scenario is not None or schedule.plan.get('burst_save_offsets'))
            and start['status'] != 'PASS'):
        report['status'] = 'FAIL'
    if scenario == 'burst-submit':
        report['bursts'] = list(schedule.bursts)
        report['schedule'] = {'status': 'NOT_RUN', 'reason': 'fresh OPEN submit case, no steady window'}
        if len(report['bursts']) != 1 or report['bursts'][0]['status'] != 'PASS':
            report['status'] = 'FAIL'
        return report
    report['schedule'] = schedule.summary()
    report['slots'] = schedule.records
    report['bursts'] = list(schedule.bursts)
    if any(row['status'] != 'PASS' for row in report['bursts']):
        report['status'] = 'FAIL'
    if not login_burst and report['schedule']['status'] != 'PASS':
        report['status'] = 'FAIL'
    if 'auth_load' in schedule.plan:
        logins = [row for row in trace if row.get('phase') == 'auth-load' and row['type'] == 'auth.login']
        slots = report.get('auth_slots', [])
        expected = len(schedule.plan['auth_load']['offsets'])
        auth = {'status': 'FAIL', 'expected': expected, 'recorded_slots': len(slots),
                **summarize(logins),
                'slot_outcomes': dict(Counter(row['status'] for row in slots)),
                'scheduling_lag_ms': percentile([row['lag_ms'] for row in slots]),
                'login_send_lag_ms': percentile([row['login_lag_ms'] for row in slots if 'login_lag_ms' in row])}
        if (len(slots) == expected and all(row['status'] == 'DONE' and row.get('activity_none') for row in slots)
                and auth['logical_operations'] == expected and auth['outcomes'].get('ACK', 0) == expected):
            auth['status'] = 'PASS'
        if auth['status'] != 'PASS':
            report['status'] = 'FAIL'
        report['auth_load'] = auth
    if login_burst:
        report['schedule']['status'] = 'NOT_RUN'
        logins = [row for row in trace if row['type'] == 'auth.login' and row['sent']]
        report['auth_burst'] = {'status': 'FAIL', 'n': len(logins)}
        if logins:
            skew = (max(row['start_mono'] for row in logins) - min(row['start_mono'] for row in logins)) * 1000
            completion = (max(row['end_mono'] for row in logins) - min(row['start_mono'] for row in logins)) * 1000
            report['auth_burst'].update(barrier_skew_ms=skew, completion_ms=completion)
            if (len(logins) == len(schedule.plan['bots']) and all(row['status'] == 'ACK' for row in logins)
                    and skew <= 100 and completion <= 60000):
                report['auth_burst']['status'] = 'PASS'
        if report['auth_burst']['status'] != 'PASS':
            report['status'] = 'FAIL'
    report['scope'] = 'NET harness run; LT/data oracle/LAN acceptance separate'
    if not login_burst:
        steady = [row for row in trace if row.get('phase') == 'steady' and row['type'] == 'answer.save']
        steady_summary = summarize(steady)
        count_ok = (steady_summary['logical_operations'] == report['schedule']['expected']
                    and steady_summary['outcomes'].get('ACK', 0) == report['schedule']['expected'])
        report['steady'] = {'status': 'FAIL', **steady_summary}
        background = [row for row in schedule.records if row['phase'] in ('read', 'ping')]
        acknowledged_slots = {(row['bot_id'], row.get('phase'), row.get('slot'))
                              for row in trace if row['status'] == 'ACK'}
        for slot in background:
            if (slot['bot_id'], slot['phase'], slot['slot']) not in acknowledged_slots:
                count_ok = False
        if count_ok and report['schedule']['status'] == 'PASS':
            report['steady']['status'] = 'PASS'
        if report['steady']['status'] != 'PASS':
            report['status'] = 'FAIL'
        report['steady']['latency_gate'] = 'NOT_RUN'
        if not schedule.preview and schedule.plan['dataset'] == 'S' and count_ok:
            latency = steady_summary['logical_latency_ms']
            report['steady']['latency_gate'] = 'FAIL'
            if latency['p95'] <= 250 and latency['p99'] <= 1000:
                report['steady']['latency_gate'] = 'PASS'
            else:
                report['status'] = 'FAIL'
        report['steady']['groups'] = {}
        for group in schedule.plan['groups']:
            rows = [row for row in steady if row.get('group') == group]
            group_report = summarize(rows)
            expected = sum(len(schedule.slots(bot['bot_id'])) for bot in schedule.plan['bots']
                           if bot['group'] == group)
            group_report.update(expected=expected, status='PASS', latency_gate='NOT_RUN')
            if (group_report['logical_operations'] != expected
                    or group_report['outcomes'].get('ACK', 0) != expected):
                group_report['status'] = 'FAIL'
            elif not schedule.preview and schedule.plan['dataset'] == 'S':
                latency = group_report['logical_latency_ms']
                group_report['latency_gate'] = 'PASS'
                if latency['p95'] > 250 or latency['p99'] > 1000:
                    group_report['latency_gate'] = 'FAIL'
                    group_report['status'] = 'FAIL'
            if group_report['status'] != 'PASS':
                report['status'] = 'FAIL'
            report['steady']['groups'][group] = group_report
        for index, _ in enumerate(schedule.plan.get('burst_save_offsets', [])):
            records = [row for row in trace if row.get('phase') == 'burst-save' and row.get('slot') == index]
            sent = [row for row in records if row['sent']]
            burst = {'phase': 'burst-save', 'round': index, 'status': 'FAIL'}
            if sent:
                first = min(row['start_mono'] for row in sent)
                firsts = [min(row['start_mono'] for row in sent if row['bot_id'] == bot['bot_id'])
                          for bot in schedule.plan['bots'] if any(row['bot_id'] == bot['bot_id'] for row in sent)]
                burst['barrier_skew_ms'] = (max(firsts) - first) * 1000
                burst['completion_ms'] = (max(row['end_mono'] for row in sent) - first) * 1000
                if (len(firsts) == len(schedule.plan['bots']) and all(row['status'] == 'ACK' for row in sent)
                        and burst['barrier_skew_ms'] <= 100):
                    burst['status'] = 'PASS'
                    if schedule.plan['dataset'] == 'S' and burst['completion_ms'] > 2000:
                        burst['status'] = 'FAIL'
            report['bursts'].append(burst)
            if burst['status'] != 'PASS':
                report['status'] = 'FAIL'
    if scenario == 'deadline':
        report['deadline_load'] = report.pop('steady')
        report['deadline_load']['window_seconds'] = schedule.duration
        report['deadline_load']['scope'] = 'load after setup; not LT-02 900-second steady acceptance'
        rejected = [row for row in trace if row.get('phase') == 'deadline-rejection'
                    and row['type'] == 'answer.save']
        valid_rejections = (len(rejected) == len(schedule.plan['bots'])
            and {row['bot_id'] for row in rejected} == {bot['bot_id'] for bot in schedule.plan['bots']}
            and all(row['status'] == 'EXPECTED_REJECTION' and row['code'] == 'DEADLINE_EXCEEDED'
                    and row.get('effect') == 'NONE' for row in rejected))
        unexpected_end = any(row['type'] in ('attempt.submit', 'room.end') and row['sent'] for row in trace)
        report['deadline'] = {'write_lock': 'FAIL', 'rejections': len(rejected),
                              'commit': {'status': 'NOT_RUN'}, 'duration_seconds': None}
        if exams:
            report['deadline']['duration_seconds'] = exams[0].get('config', {}).get('duration_seconds')
        if valid_rejections and not unexpected_end:
            report['deadline']['write_lock'] = 'PASS'
        else:
            report['status'] = 'FAIL'
    return report


def read_manifest(path):
    """Metadata môi trường do người chạy ghi; chỉ nhận allowlist, không đọc .env/config riêng."""
    row = json.loads(path.read_text())
    fields = {'server_commit', 'node_version', 'sqlite_version', 'server_machine',
              'topology', 'server_config_sha256', 'config_artifact'}
    if not isinstance(row, dict) or set(row) != fields:
        raise ValueError('manifest fields')
    for key in fields:
        if not isinstance(row[key], str) or not 1 <= len(row[key]) <= 1000:
            raise ValueError('manifest type')
    if (not re.fullmatch('[0-9a-f]{40}', row['server_commit'])
            or not re.fullmatch('[0-9a-f]{64}', row['server_config_sha256'])
            or row['topology'] not in ('LAN', 'loopback')
            or any(not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', row[key])
                   for key in ('node_version', 'sqlite_version'))):
        raise ValueError('manifest metadata')
    return row


def read_metrics(directory, run_id):
    """Chỉ đọc exam.log[.1..4], lọc run ID; không mang record/log tự do vào report."""
    result = []
    invalid = 0
    for name in ['exam.log.4', 'exam.log.3', 'exam.log.2', 'exam.log.1', 'exam.log']:
        path = directory / name
        if not path.exists():
            continue
        with path.open() as stream:
            for line in stream:
                try:
                    row = json.loads(line)
                    if row.get('event') != 'load_metric' or row.get('run_id') != run_id:
                        continue
                    allowed = {'timestamp', 'severity', 'event', 'source', 'run_id', 'stage',
                               'mono_us', 'value', 'connection_id', 'generation', 'request_id', 'operation_id'}
                    if (set(row) - allowed or row.get('stage') not in STAGES + PEAKS + TIMER_STAGES
                            or row.get('source') not in ('C', 'Node')
                            or any(type(row.get(key)) is not int or row[key] < 0 for key in ('mono_us', 'value'))):
                        raise ValueError('invalid measurement')
                    result.append({key: row[key] for key in allowed - {'timestamp', 'severity', 'event'} if key in row})
                except (ValueError, TypeError, AttributeError):
                    invalid += 1
    return result, invalid


def enrich(report, metrics, invalid, resources=None):
    """Không hiệu chỉnh clock giả: duration chỉ tính giữa hai mốc cùng source/process."""
    run_id = report['run_id']
    by_request = defaultdict(dict)
    peaks = defaultdict(int)
    for row in metrics:
        if row['run_id'] != run_id:
            raise ValueError('metrics run ID mismatch')
        if row['stage'] in PEAKS:
            key = row['source'] + ':' + row['stage']
            peaks[key] = max(peaks[key], row['value'])
        if 'request_id' in row:
            key = (row['source'], row.get('connection_id'), row.get('generation'), row['request_id'])
            by_request[key][row['stage']] = row['mono_us']
    intervals = defaultdict(list)
    for (source, _, _, _), stages in by_request.items():
        pairs = [('net_frame', 'bp_enqueue'), ('bp_enqueue', 'bp_sent'),
                 ('node_dispatch', 'commit_done'), ('node_dispatch', 'node_response'),
                 ('bp_response', 'tcp_enqueue')]
        for first, last in pairs:
            if first in stages and last in stages:
                delta = stages[last] - stages[first]
                if delta < 0:
                    invalid += 1
                else:
                    intervals[f'{source}:{first}->{last}'].append(delta / 1000)
    trace_ids = {row['request_id'] for row in report['trace']
                 if row['sent'] and row['status'] == 'ACK' and row['type'] not in ('sys.hello', 'sys.ping')}
    coverage = {}
    for stage in STAGES:
        if stage == 'commit_done':
            continue
        source = 'C'
        if stage.startswith('node_'):
            source = 'Node'
        observed = {row.get('request_id') for row in metrics
                    if row['stage'] == stage and row['source'] == source}
        coverage[stage] = len(observed & trace_ids)
    commit_ids = {row['request_id'] for row in report['trace'] if row['sent'] and row['status'] == 'ACK'
                  and row.get('operation_id') is not None and row.get('effect') == 'APPLIED'
                  and not row.get('replayed', False)}
    commit_coverage = len(commit_ids & {row.get('request_id') for row in metrics
                                      if row['source'] == 'Node' and row['stage'] == 'commit_done'})
    telemetry_status = 'PASS'
    if (invalid or commit_coverage != len(commit_ids) or not trace_ids or any(count != len(trace_ids) for count in coverage.values())
            or any(value for key, value in peaks.items() if key.endswith(':log_dropped'))):
        telemetry_status = 'BLOCKED'
    report['server_metrics'] = {'status': telemetry_status, 'invalid_records': invalid,
        'expected_correlated_requests': len(trace_ids), 'coverage': coverage,
        'expected_commits': len(commit_ids), 'correlated_commits': commit_coverage, 'peaks': dict(peaks),
        'intervals_ms': {key: {'n': len(values), **percentile(values)} for key, values in intervals.items()},
        'records': metrics, 'tcp_peak_scope': 'largest per-connection TX buffer; not sum of all peers'}
    if report.get('plan', {}).get('scenario') == 'deadline':
        # Một phòng/run; cả hai giá trị do Node clockNow ghi sau COMMIT thành công.
        commits = [row for row in metrics if row['stage'] == 'deadline_commit' and row['source'] == 'Node']
        measured = {'status': 'BLOCKED', 'records': len(commits), 'latency_ms': None}
        if len(commits) == 1:
            row = commits[0]
            latency = (row['mono_us'] - row['value']) / 1000
            measured.update(deadline_mono_us=row['value'], finalize_commit_mono_us=row['mono_us'],
                            latency_ms=latency, status='FAIL')
            if 0 <= latency <= 1000:
                measured['status'] = 'PASS'
        report['deadline']['commit'] = measured
        if measured['status'] != 'PASS':
            report['server_metrics']['status'] = 'BLOCKED'
    report['resources'] = {'status': 'NOT_RUN'}
    if resources is not None:
        if resources.get('run_id') != run_id:
            raise ValueError('resource run ID mismatch')
        report['resources'] = resources
    # Chỉ ghép bằng chứng. LT/data oracle còn do consumer đối chiếu trước nghiệm thu.
    return report


def main():
    """Report gốc giữ nguyên; ghi file ghép khác để tránh mất evidence ban đầu."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--report', type=Path, required=True)
    parser.add_argument('--logs', type=Path, required=True)
    parser.add_argument('--resources', type=Path)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    try:
        if args.report.resolve() == args.output.resolve():
            raise ValueError('output must differ from input')
        report = json.loads(args.report.read_text())
        metrics, invalid = read_metrics(args.logs, report['run_id'])
        resources = None
        if args.resources is not None:
            resources = json.loads(args.resources.read_text())
        report = enrich(report, metrics, invalid, resources)
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, indent=2) + '\n')
        print(json.dumps({'server_metrics': report['server_metrics']['status'],
                          'resources': report['resources']['status']}))
        if (report['server_metrics']['status'] != 'PASS'
                or report.get('deadline', {}).get('commit', {}).get('status', 'PASS') != 'PASS'
                or (resources is not None and report['resources']['status'] != 'PASS')):
            return 1
        return 0
    except (OSError, ValueError, KeyError, TypeError):
        print('Cannot correlate test measurements; no acceptance recorded.', file=sys.stderr)
        return 2


if __name__ == '__main__':
    sys.exit(main())
