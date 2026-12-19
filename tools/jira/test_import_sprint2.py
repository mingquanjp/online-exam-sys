"""Kiểm import S2 trên Jira giả: nội dung, reference S1 và khôi phục sau mất ACK."""

import contextlib
import copy
import io
import json
import socket
import ssl
import urllib.error
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import import_sprint1 as shared
import import_sprint2 as importer
import rank_sprint2 as ranking
from prepare_backlog import load_tickets


class FakeJira:
    """Lưu issue/link/rank trong RAM; không mở kết nối mạng."""

    def __init__(self):
        self.issues = {}
        self.mapping = {}
        self.writes = []
        self.failure = None
        self.allow_epic_create = False
        self.next_id = 200
        for number, (sid, row) in enumerate(shared.source().items(), 5):
            self.mapping[sid] = f'SCRUM-{number}'
        for sid, row in shared.source().items():
            fields = shared.payload(sid, row, {'Epic': '1', 'Task': '2'}, self.mapping)
            fields['issuetype']['name'] = row['kind']
            # S1 đã có người assign và có chỉnh mô tả, status, sprint bằng tay.
            fields.update(description={'type': 'doc', 'version': 1, 'content': []},
                          assignee={'accountId': 'assigned-manually'}, status={'name': 'Done'},
                          sprint=1, priority={'name': 'Medium'}, issuelinks=[])
            key = self.mapping[sid]
            self.issues[key] = {'key': key, 'id': key.split('-')[1], 'fields': fields}
        self.order = list(self.issues)
        self.initial = copy.deepcopy(self.issues)

    def search(self):
        return copy.deepcopy(list(self.issues.values()))

    def issue(self, key):
        return copy.deepcopy(self.issues[key])

    def get(self, path, **query):
        if path.endswith('/serverInfo'):
            return {'baseUrl': shared.SITE}
        if path.endswith('/project/SCRUM'):
            return {'key': 'SCRUM'}
        if path.endswith('/mypermissions'):
            return {'permissions': {p: {'havePermission': True}
                                    for p in query['permissions'].split(',')}}
        if path.endswith('/issueLinkType'):
            return {'issueLinkTypes': [{'id': '10', 'outward': 'blocks', 'inward': 'is blocked by'}]}
        if path.endswith('/configuration'):
            return {'type': 'simple', 'ranking': {'rankCustomFieldId': 10019}}
        if path.endswith('/search/jql'):
            keys = query['jql'].split('(')[1].split(')')[0].split(',')
            assert 'ORDER BY cf[10019] ASC' in query['jql']
            assert len(query['reconcileIssues']) == 21
            return {'issues': [{'key': k} for k in self.order if k in keys], 'isLast': True}
        raise AssertionError(path)

    def pages(self, path, field, **query):
        if path.endswith('/issuetypes'):
            return [{'id': '1', 'name': 'Epic'}, {'id': '2', 'name': 'Task'}]
        if path.endswith('/issuetypes/1') and self.allow_epic_create:
            return [{'fieldId': name, 'required': True} for name in
                    ('project', 'issuetype', 'summary', 'description', 'labels')]
        if path.endswith('/issuetypes/2'):
            return [{'fieldId': name, 'required': True} for name in
                    ('project', 'issuetype', 'summary', 'description', 'labels', 'parent')]
        if path.endswith('/board/1/issue'):
            keys = query['jql'].split('(')[1].split(')')[0].split(',')
            return [{'key': key} for key in self.order if key in keys]
        raise AssertionError(path)

    def post(self, path, body):
        if self.failure == 'rejected':
            self.failure = None
            raise shared.RejectedWrite('Rejected fake write')
        if self.failure == 'before-write':
            self.failure = None
            raise RuntimeError('Timeout before write')
        if path == shared.API + '/issue':
            kind = 'Task'
            expected = {'project', 'issuetype', 'summary', 'description', 'labels', 'parent'}
            if body['fields']['issuetype'] == {'id': '1'}:
                assert self.allow_epic_create
                kind = 'Epic'
                expected.remove('parent')
            else:
                assert body['fields']['issuetype'] == {'id': '2'}
            assert set(body['fields']) == expected
            key = f'SCRUM-{self.next_id}'
            self.next_id += 1
            fields = copy.deepcopy(body['fields'])
            fields['issuetype']['name'] = kind
            fields['issuelinks'] = []
            self.issues[key] = {'key': key, 'id': key.split('-')[1], 'fields': fields}
            self.order.append(key)
            result = {'key': key}
        elif path == shared.API + '/issueLink':
            provider = body['inwardIssue']['key']
            consumer = body['outwardIssue']['key']
            self.issues[provider]['fields']['issuelinks'].append({
                'type': {'id': '10'}, 'outwardIssue': {'key': consumer}})
            self.issues[consumer]['fields']['issuelinks'].append({
                'type': {'id': '10'}, 'inwardIssue': {'key': provider}})
            result = None
        else:
            raise AssertionError(path)
        self.writes.append((path, copy.deepcopy(body)))
        if self.failure == path:
            self.failure = None
            raise RuntimeError('Lost response after write')
        return result

    def rank(self, body):
        assert body['rankCustomFieldId'] == 10019
        key, anchor = body['issues'][0], body['rankBeforeIssue']
        self.order.remove(key)
        self.order.insert(self.order.index(anchor), key)
        self.writes.append(('rank', copy.deepcopy(body)))
        if self.failure == 'rank':
            self.failure = None
            raise RuntimeError('Lost rank response')


class ImportFixture(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.records, cls.references = importer.source()

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / 'state.json'
        self.rank_path = Path(self.temp.name) / 'rank-state.json'
        self.state = {'mapping': {}, 'pending': None}
        self.jira = FakeJira()
        self.output = contextlib.redirect_stdout(io.StringIO())
        self.output.__enter__()
        self.addCleanup(self.output.__exit__, None, None, None)

    def execute(self, mode):
        shared.run(self.jira, self.records, mode, self.path, self.state, references=self.references)


class ImportTests(ImportFixture):
    def test_sources_keep_full_adf_metadata_and_dependency_counts(self):
        self.assertEqual(len(self.records), 21)
        self.assertEqual(len(self.references), 18)
        self.assertEqual(sum(row['kind'] == 'Epic' for row in self.references.values()), 4)
        edges = [(p, sid) for sid, row in self.records.items() for p in row['depends_on']]
        self.assertEqual(len(edges), 47)
        self.assertEqual(sum(p in self.references for p, c in edges), 16)
        source = {r['source_id']: r for r in load_tickets()}
        for sid, row in self.records.items():
            self.assertEqual(row['description_markdown'], source[sid]['description_markdown'])
            self.assertIn('table', json.dumps(row['description']))
            fields = shared.payload(sid, row, {'Task': '2'}, {row['epic_source_id']: 'SCRUM-5'})
            self.assertIn('exam-s2-candidate', fields['labels'])
            self.assertNotIn('exam-s1-candidate', fields['labels'])
            self.assertEqual(set(fields), {'project', 'issuetype', 'summary', 'description', 'parent', 'labels'})

    def test_plan_and_check_read_only(self):
        before = copy.deepcopy(self.state)
        self.execute('plan')
        self.assertEqual(self.state, before)
        self.assertFalse(self.path.exists())
        with self.assertRaisesRegex(RuntimeError, 'Chưa đủ issue'):
            self.execute('check')
        self.assertFalse(self.jira.writes)

    def test_apply_creates_only_21_tasks_47_links_and_preserves_s1(self):
        self.execute('apply')
        self.execute('check')
        key = self.state['mapping']['EXAM-T27']
        manual = {'assignee': {'accountId': 'assigned-after-import'},
                  'status': {'name': 'In Progress'}, 'sprint': 2}
        self.jira.issues[key]['fields'].update(copy.deepcopy(manual))
        self.execute('apply')
        for field, value in manual.items():
            self.assertEqual(self.jira.issues[key]['fields'][field], value)
        creates = [body for path, body in self.jira.writes if path.endswith('/issue')]
        links = [body for path, body in self.jira.writes if path.endswith('/issueLink')]
        self.assertEqual(len(creates), 21)
        self.assertEqual(len(links), 47)
        for key, old in self.jira.initial.items():
            actual = copy.deepcopy(self.jira.issues[key])
            actual['fields']['issuelinks'] = old['fields']['issuelinks']
            self.assertEqual(actual, old)
        for sid, row in self.records.items():
            issue = self.jira.issue(self.state['mapping'][sid])
            shared.verify(issue, shared.payload(sid, row, {'Task': '2'}, self.state['mapping']))
            for provider in row['depends_on']:
                self.assertTrue(shared.has_link(self.jira.issue(self.state['mapping'][provider]), issue['key'], '10'))
        self.assertIsNone(json.loads(self.path.read_text())['pending'])

    def test_missing_reference_duplicate_and_identity_conflicts_stop_before_write(self):
        for kind in ('missing-epic', 'missing-provider', 'duplicate', 'wrong-type', 'wrong-project', 'extra-source'):
            with self.subTest(kind=kind):
                self.jira = FakeJira()
                sid = 'EXAM-E01'
                if kind != 'missing-epic':
                    sid = 'EXAM-T11'
                key = self.jira.mapping[sid]
                issue = self.jira.issues[key]
                if kind.startswith('missing'):
                    del self.jira.issues[key]
                elif kind == 'duplicate':
                    self.jira.issues['SCRUM-999'] = copy.deepcopy(issue)
                    self.jira.issues['SCRUM-999']['key'] = 'SCRUM-999'
                elif kind == 'wrong-type':
                    issue['fields']['issuetype']['name'] = 'Bug'
                elif kind == 'wrong-project':
                    issue['fields']['project']['key'] = 'OTHER'
                else:
                    issue['fields']['labels'].append('exam-t01')
                with self.assertRaises(RuntimeError):
                    self.execute('apply')
                self.assertFalse(self.jira.writes)

    def test_manual_s2_content_parent_or_owner_change_is_never_overwritten(self):
        self.execute('apply')
        key = self.state['mapping']['EXAM-T65']
        baseline = copy.deepcopy(self.jira.issues[key]['fields'])
        changes = {
            'summary': 'Manual edit',
            'description': {'type': 'doc', 'version': 1, 'content': []},
            'parent': {'key': 'SCRUM-999'},
            'labels': [label for label in baseline['labels'] if label != 'exam-owner-a'],
        }
        for field, value in changes.items():
            with self.subTest(field=field):
                self.jira.issues[key]['fields'] = copy.deepcopy(baseline)
                self.jira.issues[key]['fields'][field] = value
                writes = len(self.jira.writes)
                with self.assertRaises(RuntimeError):
                    self.execute('apply')
                self.assertEqual(len(self.jira.writes), writes)

    def test_reversed_block_stops_before_any_new_write(self):
        self.execute('apply')
        provider = self.state['mapping']['EXAM-T11']
        consumer = self.state['mapping']['EXAM-T27']
        link = next(link for link in self.jira.issues[provider]['fields']['issuelinks']
                    if link.get('outwardIssue', {}).get('key') == consumer)
        link['inwardIssue'] = link.pop('outwardIssue')
        writes = len(self.jira.writes)
        with self.assertRaisesRegex(RuntimeError, 'đảo chiều'):
            self.execute('apply')
        self.assertEqual(len(self.jira.writes), writes)

    def test_accepted_create_or_link_timeout_reconciles_after_process_restart(self):
        for endpoint in (shared.API + '/issue', shared.API + '/issueLink'):
            with self.subTest(endpoint=endpoint):
                self.jira = FakeJira()
                self.state = {'mapping': {}, 'pending': None}
                self.jira.failure = endpoint
                with self.assertRaisesRegex(RuntimeError, 'Lost response'):
                    self.execute('apply')
                self.state = json.loads(self.path.read_text())
                self.assertIsNotNone(self.state['pending'])
                self.execute('plan')
                self.execute('apply')
                self.execute('check')
                self.assertEqual(len(self.jira.writes), 68)

    def test_unresolved_timeout_does_not_retry_create(self):
        self.jira.failure = 'before-write'
        with self.assertRaisesRegex(RuntimeError, 'Timeout'):
            self.execute('apply')
        self.state = json.loads(self.path.read_text())
        for mode in ('plan', 'apply', 'check'):
            with self.assertRaisesRegex(RuntimeError, 'chưa rõ kết quả'):
                self.execute(mode)
        self.assertFalse(self.jira.writes)

    def test_explicit_rejection_clears_pending(self):
        self.jira.failure = 'rejected'
        with self.assertRaises(shared.RejectedWrite):
            self.execute('apply')
        self.assertIsNone(json.loads(self.path.read_text())['pending'])
        self.execute('apply')
        self.execute('check')

    def test_wrong_site_or_permissions_stop_before_write(self):
        original = self.jira.get
        for suffix, response in (
            ('/serverInfo', {'baseUrl': 'https://other.example.invalid'}),
            ('/mypermissions', {'permissions': {}}),
        ):
            with self.subTest(suffix=suffix):
                def get(path, **query):
                    if path.endswith(suffix):
                        return response
                    return original(path, **query)
                with patch.object(self.jira, 'get', side_effect=get):
                    with self.assertRaises(RuntimeError):
                        self.execute('apply')
                self.assertFalse(self.jira.writes)

    def test_s1_import_still_creates_epics_tasks_and_internal_links(self):
        self.jira.issues.clear()
        self.jira.order.clear()
        self.jira.allow_epic_create = True
        records = shared.source()
        shared.run(self.jira, records, 'plan', self.path, self.state)
        self.assertFalse(self.jira.writes)
        shared.run(self.jira, records, 'apply', self.path, self.state)
        shared.run(self.jira, records, 'check', self.path, self.state)
        shared.run(self.jira, records, 'apply', self.path, self.state)
        self.assertEqual(len(self.state['mapping']), 48)
        self.assertEqual(sum(path.endswith('/issueLink') for path, body in self.jira.writes), 54)
        self.assertEqual(len(self.jira.writes), 102)

    def test_transport_diagnostic_reports_stage_without_secrets_or_retry(self):
        client = shared.Jira('email@example.invalid', 'private-token')
        sensitive = 'private-token private-response'
        cases = (
            (urllib.error.URLError(socket.gaierror(-2, sensitive)), 'gaierror, errno=-2'),
            (urllib.error.URLError(ssl.SSLError(1, sensitive)), 'SSLError, errno=1'),
            (TimeoutError(sensitive), 'TimeoutError'),
        )
        for error, expected in cases:
            with self.subTest(error=type(error).__name__):
                with patch.object(client.opener, 'open', side_effect=error) as opened:
                    with self.assertRaises(RuntimeError) as caught:
                        client.post(shared.API + '/issue', {'fields': {}})
                    message = str(caught.exception)
                    self.assertIn('POST /rest/api/3/issue', message)
                    self.assertIn(expected, message)
                    self.assertNotIn('private-token', message)
                    self.assertNotIn('private-response', message)
                    self.assertEqual(opened.call_count, 1)

    def test_get_timeout_retries_at_most_twice_then_returns_response(self):
        client = shared.Jira('email@example.invalid', 'private-token')
        with patch.object(client.opener, 'open') as opened, patch.object(shared.time, 'sleep') as sleep:
            response = opened.return_value.__enter__.return_value
            response.status = 200
            response.read.return_value = b'{"key":"SCRUM"}'
            opened.side_effect = [socket.timeout('private-response'),
                                  urllib.error.URLError(socket.timeout('private-response')),
                                  opened.return_value]
            with contextlib.redirect_stderr(io.StringIO()) as errors:
                result = client.get(shared.API + '/project/SCRUM', unused='private-query')
            self.assertEqual(result, {'key': 'SCRUM'})
            self.assertEqual(opened.call_count, 3)
            self.assertEqual(sleep.call_count, 2)
            self.assertIn('thử lại 2/2', errors.getvalue())
            self.assertNotIn('private-query', errors.getvalue())
            self.assertNotIn('private-response', errors.getvalue())

    def test_persistent_get_timeout_stops_and_put_is_not_retried(self):
        client = shared.Jira('email@example.invalid', 'private-token')
        with patch.object(client.opener, 'open', side_effect=socket.timeout('private-response')) as opened:
            with patch.object(shared.time, 'sleep') as sleep, contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(RuntimeError):
                    client.get(shared.API + '/serverInfo')
                self.assertEqual(opened.call_count, 3)
                self.assertEqual(sleep.call_count, 2)
                opened.reset_mock()
                sleep.reset_mock()
                with self.assertRaises(RuntimeError):
                    client.rank({'issues': ['SCRUM-53'], 'rankBeforeIssue': 'SCRUM-54'})
                self.assertEqual(opened.call_count, 1)
                sleep.assert_not_called()

    def test_invalid_json_diagnostic_omits_body_and_query(self):
        client = shared.Jira('email@example.invalid', 'private-token')
        with patch.object(client.opener, 'open') as opened:
            response = opened.return_value.__enter__.return_value
            response.status = 200
            response.read.return_value = b'<html>private-response</html>'
            with self.assertRaises(RuntimeError) as caught:
                client.get(shared.API + '/search/jql', jql='private-query')
            message = str(caught.exception)
            self.assertIn('GET /rest/api/3/search/jql (JSONDecodeError)', message)
            self.assertNotIn('private-query', message)
            self.assertNotIn('private-response', message)
            self.assertNotIn('private-token', message)

    def test_s2_cli_forwards_curl_flag_in_plan_mode(self):
        for module in (importer, ranking):
            with self.subTest(module=module.__name__):
                self.path.write_text(json.dumps({'mapping': {}, 'pending': None}))
                with patch.object(importer, 'STATE', Path(self.temp.name)), \
                        patch('sys.argv', ['script', 'plan', '--transport', 'curl']), \
                        patch.object(shared.sys.stdin, 'isatty', return_value=True), \
                        patch.object(shared.sys.stderr, 'isatty', return_value=True), \
                        patch('builtins.input', return_value='test@example.invalid'), \
                        patch.object(shared.getpass, 'getpass', return_value='fake-token'), \
                        patch.object(shared, 'Jira') as client:
                    if module is importer:
                        with patch.object(shared, 'run') as run:
                            module.main()
                            self.assertEqual(run.call_args.args[2], 'plan')
                    else:
                        with patch.object(ranking, 'run') as run:
                            module.main()
                            self.assertEqual(run.call_args.args[3], 'plan')
                    client.assert_called_once_with('test@example.invalid', 'fake-token', None,
                                                   transport='curl')

    def test_offline_commands_do_not_construct_network_client(self):
        for module in (importer, ranking):
            with self.subTest(module=module.__name__):
                with patch('sys.argv', ['script', 'offline']), patch.object(shared, 'Jira') as client:
                    module.main()
                    client.assert_not_called()


class CurlTransportTests(unittest.TestCase):
    def setUp(self):
        self.which = patch.object(shared.shutil, 'which', return_value='/usr/bin/curl')
        self.which.start()
        self.addCleanup(self.which.stop)
        self.client = shared.Jira('test@example.invalid', 'private-token', transport='curl')

    def result(self, raw=b'{"ok":true}\n200', code=0):
        return shared.subprocess.CompletedProcess([], code, stdout=raw, stderr=b'private-error')

    def test_curl_stdin_config_preserves_unicode_body_and_hides_credentials(self):
        body = {'name': 'Đề "TCP" \\ UDP\nDòng hai', 'nested': {'value': '\t'}}
        with patch.object(shared.subprocess, 'run', return_value=self.result(b'{"key":"SCRUM-999"}\n201')) as run:
            self.assertEqual(self.client.post(shared.API + '/issue', body), {'key': 'SCRUM-999'})
        args, kwargs = run.call_args
        self.assertEqual(args[0], ['/usr/bin/curl', '--disable', '--config', '-'])
        self.assertNotIn('private-token', repr(args))
        self.assertNotIn(self.client.auth, repr(args))
        self.assertNotIn('shell', kwargs)
        config = kwargs['input'].decode('utf-8')
        options = []
        for line in config.splitlines():
            key, separator, value = line.partition(' = ')
            if separator:
                options.append((key, json.loads(value)))
        fields = dict(options)
        self.assertEqual(json.loads(fields['data-binary']), body)
        self.assertEqual(fields['user'], 'test@example.invalid:private-token')
        self.assertIn('basic', config.splitlines())
        self.assertNotIn(('header', 'Authorization: ' + self.client.auth), options)
        self.assertEqual(fields['proto'], '=https')
        self.assertEqual(fields['max-time'], '30')
        self.assertEqual(fields['write-out'], '\n%{http_code}')
        self.assertNotIn('location', config)
        self.assertNotIn('insecure', config)
        self.assertNotIn('retry =', config)

    def test_curl_read_and_empty_rank_response(self):
        with patch.object(shared.subprocess, 'run', side_effect=[self.result(), self.result(b'\n204')]):
            self.assertEqual(self.client.get(shared.API + '/serverInfo'), {'ok': True})
            self.assertIsNone(self.client.rank({'issues': ['SCRUM-53'], 'rankBeforeIssue': 'SCRUM-54'}))

    def test_ambiguous_post_keeps_pending_and_does_not_retry(self):
        for result in (self.result(b'', 28), self.result(b'{"error":"private-response"}\n500')):
            with self.subTest(code=result.returncode), tempfile.TemporaryDirectory() as tmp:
                state = {'mapping': {}, 'pending': None}
                path = Path(tmp) / 'state.json'
                with patch.object(shared.subprocess, 'run', return_value=result) as run:
                    with self.assertRaises(RuntimeError) as caught:
                        shared.write(self.client, shared.API + '/issueLink', {}, path, state,
                                     {'kind': 'link', 'edge': ['EXAM-T21', 'EXAM-T34']})
                    self.assertEqual(run.call_count, 1)
                    self.assertNotIn('private-response', str(caught.exception))
                    self.assertNotIn('private-error', str(caught.exception))
                self.assertEqual(json.loads(path.read_text())['pending']['kind'], 'link')

    def test_explicit_http_rejection_clears_pending(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = {'mapping': {}, 'pending': None}
            path = Path(tmp) / 'state.json'
            with patch.object(shared.subprocess, 'run', return_value=self.result(b'private-response\n403')) as run:
                with self.assertRaises(shared.RejectedWrite):
                    shared.write(self.client, shared.API + '/issue', {}, path, state,
                                 {'kind': 'create', 'sid': 'EXAM-T27'})
                self.assertEqual(run.call_count, 1)
            self.assertIsNone(json.loads(path.read_text())['pending'])

    def test_only_get_timeout_retries_and_subprocess_timeout_is_bounded(self):
        with patch.object(shared.subprocess, 'run', side_effect=[self.result(b'', 28), self.result()]) as run:
            with patch.object(shared.time, 'sleep'), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(self.client.get(shared.API + '/serverInfo'), {'ok': True})
                self.assertEqual(run.call_count, 2)
        error = shared.subprocess.TimeoutExpired(['curl'], 35, output=b'private-response')
        with patch.object(shared.subprocess, 'run', side_effect=error) as run:
            with self.assertRaises(RuntimeError) as caught:
                self.client.rank({'issues': ['SCRUM-53'], 'rankBeforeIssue': 'SCRUM-54'})
            self.assertEqual(run.call_count, 1)
            self.assertNotIn('private-response', str(caught.exception))

    def test_curl_errors_invalid_json_redirect_and_partial_rank_stop(self):
        cases = [(self.result(b'', 60), 'exit=60'),
                 (self.result(b'private-response\n204'), 'JSONDecodeError'),
                 (self.result(b'private-response'), 'thiếu HTTP status'),
                 (self.result(b'private-response\n302'), 'HTTP 302'),
                 (self.result(b'private-response\n207'), 'HTTP 207')]
        for result, expected in cases:
            with self.subTest(expected=expected):
                with patch.object(shared.subprocess, 'run', return_value=result) as run:
                    with self.assertRaises(RuntimeError) as caught:
                        self.client.rank({'issues': ['SCRUM-53'], 'rankBeforeIssue': 'SCRUM-54'})
                    self.assertIn(expected, str(caught.exception))
                    self.assertNotIn('private-response', str(caught.exception))
                    self.assertNotIn('private-error', str(caught.exception))
                    self.assertEqual(run.call_count, 1)

    def test_missing_curl_is_reported_before_request(self):
        with patch.object(shared.shutil, 'which', return_value=None):
            with self.assertRaisesRegex(RuntimeError, 'Không tìm thấy curl'):
                shared.Jira('test@example.invalid', 'private-token', transport='curl')


if __name__ == '__main__':
    unittest.main()
