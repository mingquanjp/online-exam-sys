"""Kiểm thứ tự, giới hạn mutation và khôi phục Rank S2 trên Jira giả."""

import copy
import json
import unittest

import rank_sprint1 as shared_rank
import rank_sprint2 as ranking
from test_import_sprint2 import ImportFixture


class RankingTests(ImportFixture):
    def setUp(self):
        super().setUp()
        self.execute('apply')
        self.jira.writes.clear()

    def rank_mode(self, mode):
        ranking.run(self.jira, self.records, self.references, mode, self.state, self.path, self.rank_path)

    def test_order_has_21_tasks_and_providers_precede_consumers(self):
        order = shared_rank.task_order(self.records, ranking.ORDER)
        self.assertEqual(len(order), 21)
        self.assertEqual(order[:3], ['EXAM-T27', 'EXAM-T29', 'EXAM-T62'])
        self.assertEqual(order[-2:], ['EXAM-T42', 'EXAM-T43'])
        positions = {sid: index for index, sid in enumerate(order)}
        for sid, row in self.records.items():
            for provider in row['depends_on']:
                if provider in positions:
                    self.assertLess(positions[provider], positions[sid])
        with self.assertRaisesRegex(RuntimeError, 'đứng trước'):
            shared_rank.task_order(self.records, tuple(reversed(ranking.ORDER)))

    def test_plan_check_apply_idempotence_and_no_other_field_changes(self):
        before = copy.deepcopy(self.jira.issues)
        self.rank_mode('plan')
        self.assertFalse(self.jira.writes)
        self.assertFalse(self.rank_path.exists())
        with self.assertRaisesRegex(RuntimeError, 'chưa khớp'):
            self.rank_mode('check')
        self.rank_mode('apply')
        self.rank_mode('check')
        count = len(self.jira.writes)
        self.assertGreater(count, 0)
        self.rank_mode('apply')
        self.assertEqual(len(self.jira.writes), count)
        self.assertEqual(self.jira.issues, before)
        s2_keys = {self.state['mapping'][sid] for sid in self.records}
        for kind, body in self.jira.writes:
            self.assertEqual(kind, 'rank')
            self.assertLessEqual(set(body['issues']) | {body['rankBeforeIssue']}, s2_keys)
        self.assertEqual([key for key in self.jira.order if key not in s2_keys], list(self.jira.initial))

    def test_lost_rank_response_reads_before_resend(self):
        self.jira.failure = 'rank'
        with self.assertRaisesRegex(RuntimeError, 'Lost rank'):
            self.rank_mode('apply')
        first = copy.deepcopy(self.jira.writes[0])
        self.assertIsNotNone(json.loads(self.rank_path.read_text())['pending'])
        self.rank_mode('plan')
        self.assertEqual(len(self.jira.writes), 1)
        self.rank_mode('apply')
        self.rank_mode('check')
        self.assertEqual(self.jira.writes.count(first), 1)

    def test_missing_import_or_board_visibility_refuses_rank(self):
        self.state['pending'] = {'kind': 'create', 'sid': 'EXAM-T27'}
        with self.assertRaisesRegex(RuntimeError, 'chưa đối soát'):
            self.rank_mode('apply')
        self.state['pending'] = None
        self.jira.order.remove(self.state['mapping']['EXAM-T65'])
        with self.assertRaisesRegex(RuntimeError, 'Board 1'):
            self.rank_mode('apply')
        self.assertFalse(self.jira.writes)


if __name__ == '__main__':
    unittest.main()
