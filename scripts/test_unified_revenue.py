import unittest
from unittest.mock import patch
from datetime import datetime
import test_revenue_collector as fixtures
import collect_all_revenue as unified
from test_monday_affiliates import item, POLICY

NOW = datetime(2026, 9, 18, tzinfo=unified.revenue.CHICAGO)

class UnifiedTests(unittest.TestCase):
    def capture(self, failure=None):
        # Two complete calendar months. Use the actual report parsers, monthly
        # aggregation and Monday classification, with only upstream I/O replaced.
        now = datetime(2020, 2, 29, tzinfo=unified.revenue.CHICAGO)
        response = fixtures.FakeResponse

        def get(url, **kwargs):
            params = kwargs['params']
            if 'impact.com' in url:
                if failure == 'impact' and params['START_DATE'] == '2020-02-01':
                    return response(status_code=403)
                return response(text='<Response><Records><Record><Total_Cost>2.25</Total_Cost></Record></Records></Response>')
            if failure == 'redventures' and params['start'].startswith('2020-02'):
                return response(status_code=403)
            amount = 0 if params['start'].startswith('2020-01') else '3.10'
            return response(payload={'overviewReporting': {'page': [{'commission': amount}]}})

        def post(url, **kwargs):
            if 'oauth/token' in url:
                return response(payload={'access_token': 'fixture'})
            if failure == 'adsbymoney' and kwargs['json']['start_at'] == '2020-02-01':
                return response(status_code=403)
            return response(payload={'data': [{'earnings': '1.01'}, {'earnings': 0}]})

        def audit(*args, **kwargs):
            if failure == 'monday_affiliates':
                raise unified.revenue.ConnectorError('http_status')
            def paid(*args, **kwargs):
                return item(*args, date='2020-02-29', date4='2020-01-31', **kwargs)

            items = [
                paid('1', 'MSN x One', numbers='12'),
                paid('2', numbers='7.55'), paid('3', numbers='-1.25'),
                paid('4', numbers='0'), paid('5', 'Money.com x A'),
                paid('6', 'Bankrate x A'), paid('7', 'SoFi x A', label='Impact'),
                paid('8', numbers=None), paid('9', status6='Reversed'),
                paid('10', numbers='50'), paid('11', numbers='50'),
            ]
            evidence = [{'name': 'SoFi', 'year': 2019, 'id': '1', 'grossCents': 225}]
            rows = unified.monday.reconcile(items, [], evidence, now, POLICY, msn_from_monday=True)
            return {'auditId': 'fixture', 'fetchedAt': '2020-02-29T12:00:00Z', 'rows': rows}

        with patch.object(unified.revenue.requests, 'get', side_effect=get), \
             patch.object(unified.revenue.requests, 'post', side_effect=post), \
             patch.object(unified.monday, 'fetch_close_evidence', return_value=[]), \
             patch.object(unified.monday, 'collect', side_effect=audit):
            return unified.collect_payload(dry_run=True, now=now, secrets=fixtures.runtime_secrets())

    def test_empty_history_is_not_a_zero_dollar_network(self):
        now = datetime(2020, 1, 1, tzinfo=unified.revenue.CHICAGO)
        response = fixtures.FakeResponse
        for source, empty in [
            ('impact', response(text='<Response><Records/></Response>')),
            ('adsbymoney', response(payload={'data': []})),
            ('redventures', response(payload={'overviewReporting': {'page': []}})),
        ]:
            with self.subTest(source=source), \
                 patch.object(unified.revenue, 'fetch_redventures_token', return_value='fixture'), \
                 patch.object(unified.revenue.requests, 'get', return_value=empty), \
                 patch.object(unified.revenue.requests, 'post', return_value=empty):
                with self.assertRaises(unified.revenue.ConnectorError) as failure:
                    unified.history.fetch_monthly_history(fixtures.runtime_secrets(), now, source)
                self.assertEqual(failure.exception.category, 'empty_data')

    def test_monthly_networks_and_monday_payments_count_once(self):
        payload, audit, _, successful = self.capture()
        self.assertTrue(successful)
        self.assertEqual(payload['platformMonths'], [
            {'month': '2020-01', 'impactCents': 225, 'redventuresCents': 0, 'adsbymoneyCents': 101},
            {'month': '2020-02', 'impactCents': 225, 'redventuresCents': 310, 'adsbymoneyCents': 101}])
        self.assertEqual({k: v['amountUsd'] for k, v in payload['sourceHealth'].items()}, {
            'close': 0, 'impact': 4.5, 'redventures': 3.1, 'adsbymoney': 2.02,
            'msn': 12, 'monday_affiliates': 6.30})
        summary = unified.monday.summarize(audit['rows'], payload['snapshotDate'])
        self.assertEqual(summary['totalAllTimeUsd'], 18.30)
        self.assertEqual(summary['coveredRows'], 3)
        self.assertEqual(summary['reviewRows'], 3)

    def test_partial_report_failure_withholds_publishable_facts(self):
        for source in (*unified.PLATFORMS, 'monday_affiliates'):
            with self.subTest(source=source):
                payload, _, _, successful = self.capture(source)
                self.assertFalse(successful)
                self.assertEqual(payload['platformMonths'], [])
                self.assertEqual(payload['closeDays'], [])
                health = payload['sourceHealth'][source]
                self.assertEqual(health['status'], 'failed')
                self.assertNotIn('amountUsd', health)
                self.assertTrue(health['error'])
                self.assertEqual(payload['sourceHealth']['close']['status'], 'success')

    def test_redventures_history_uses_one_token_for_the_whole_capture(self):
        with patch.object(unified.revenue, 'fetch_redventures_token', return_value='fixture') as token, \
             patch.object(unified.revenue, 'fetch_redventures_ytd', return_value=1) as report:
            values = unified.history.fetch_monthly_history(fixtures.runtime_secrets(), NOW, 'redventures')
        token.assert_called_once()
        self.assertEqual(len(values), 81)
        self.assertEqual(report.call_count, 81)
        self.assertTrue(all(call.kwargs['access_token'] == 'fixture' for call in report.call_args_list))

    def test_msn_payments_replace_sheet_and_signed_adjustments_are_counted_once(self):
        rows = unified.monday.reconcile([
            item(name='Microsoft Start x One', numbers='100', date='2025-12-31'),
            item('2', name='Microsoft Start - Deficit', numbers='-.17'),
            item('3', name='Microsoft Start - Excess', numbers='.72'),
            item('4', name='MSN x Two', numbers='50'),
            item('5', name='Money.com x One'),
        ], [], [], NOW, POLICY, msn_from_monday=True)
        self.assertEqual([r['disposition'] for r in rows], ['included'] * 4 + ['covered'])
        self.assertEqual(sum(r['grossCents'] for r in rows if r.get('source') == 'msn'), 15055)
        self.assertEqual(unified.monday.summarize(rows, '2026-09-18')['totalYtdUsd'], 50.55)

    def test_missing_amount_or_date_and_identical_msn_lines_are_not_silently_counted(self):
        for values in [{'numbers':''}, {'date':''}]:
            rows = unified.monday.reconcile([item(name='Microsoft Start x A', **values)], [], [], NOW, POLICY, msn_from_monday=True)
            self.assertEqual(rows[0]['source'], 'msn')
            self.assertEqual(rows[0]['disposition'], 'review')
        rows = unified.monday.reconcile([item(name='Microsoft Start x A'), item('2', name='Microsoft Start x A')], [], [], NOW, POLICY, msn_from_monday=True)
        self.assertTrue(all(r['disposition'] == 'review' for r in rows))

    def test_close_capture_uses_cents_dates_and_rejects_duplicates_or_invalid_values(self):
        row = {'id':'a', 'date_won':'2026-09-18', 'value':12345, 'value_currency':'USD', 'value_period':'one_time'}
        self.assertEqual(unified.close_days([row], NOW), [{'date':'2026-09-18', 'amountCents':12345}])
        for value in [True, -1, 1.5, float('nan'), float('inf'), '100']:
            with self.assertRaises(unified.revenue.ConnectorError): unified.close_days([{**row, 'value':value}], NOW)
        with self.assertRaises(unified.revenue.ConnectorError): unified.close_days([row, row], NOW)

    def test_one_capture_shared_with_monday_and_never_loads_google_credentials(self):
        rows = unified.monday.reconcile([item(name='Microsoft Start x A')], [], [], NOW, POLICY, msn_from_monday=True)
        opportunities = [{'id':'a', 'date_won':'2026-09-18', 'value':12345, 'value_currency':'USD', 'value_period':'one_time'}]
        audit = {'auditId':'test', 'fetchedAt':unified.revenue.utc_iso(), 'rows':rows}
        with patch.object(unified.revenue, 'load_runtime_secrets', return_value=fixtures.runtime_secrets()) as secrets, \
             patch.object(unified.monday, 'fetch_close_evidence', return_value=opportunities) as close, \
             patch.object(unified.monday, 'collect', return_value=audit) as monday, \
             patch.object(unified.history, 'fetch_monthly_history', return_value={'2026-09':10}) as platform:
            payload, _, _, success = unified.collect_payload(dry_run=True, now=NOW)
        secrets.assert_called_once_with(include_msn=False)
        close.assert_called_once(); self.assertEqual(platform.call_count, 3)
        self.assertIs(monday.call_args.kwargs['opportunities'], opportunities)
        self.assertTrue(monday.call_args.kwargs['read_only'])
        self.assertTrue(success)
        self.assertEqual(payload['sourceHealth']['msn']['amountUsd'], 100)
        self.assertEqual(payload['sourceHealth']['monday_affiliates']['amountUsd'], 0)

if __name__ == '__main__':
    unittest.main()
