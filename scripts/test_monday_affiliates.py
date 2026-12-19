import json
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch
import test_revenue_collector  # Secret-free connector stubs.
import monday_affiliates as m

POLICY = {'programs':['snap','course','gelato'], 'creatorAliases':{}}
NOW = datetime(2026,9,9,tzinfo=m.revenue.CHICAGO)

def item(number='1', name='Snap x Creator One', **columns):
    values={'numbers':'100','status6':'Paid In Full','date':'2026-08-31','date4':'2026-07-31','label':'Direct','invoice__0':'A1',**columns}
    return {'id':number,'name':name,'state':'active','updated_at':'2026-09-01T00:00:00Z','column_values':[{'id':k,'text':v} for k,v in values.items()]}

def board_item(number='1', **fields):
    row = {**item(number), 'board': {'id': m.BOARD_ID}, 'subitems': []}
    row.update(fields)
    return row

def activity(event, pulse_id, created_at='17000000000000000'):
    return {'event': event, 'created_at': created_at,
            'data': json.dumps({'pulse_id': int(pulse_id) if str(pulse_id).isdigit() else pulse_id, 'board_id': int(m.BOARD_ID)})}

COLUMNS = [{'id': k, 'type': v} for k, v in m.COLUMNS.items()]

class FakeMonday:
    def __init__(self, active, lookups=None, logs=None, scan_logs=None):
        self.active = active
        self.lookups = lookups or {}
        self.logs = logs or []
        self.scan_logs = scan_logs
        self.headers = {}
        self.queries = []

    def post(self, *args, **kwargs):
        query = kwargs['json']['query']
        variables = kwargs['json'].get('variables') or {}
        self.queries.append(query)
        if 'items_page' in query:
            data = {'boards': [{'columns': COLUMNS, 'items_page': {'cursor': None, 'items': self.active}}]}
        elif 'next_items_page' in query:
            data = {'next_items_page': {'cursor': None, 'items': []}}
        elif 'activity_logs' in query:
            source = self.logs if 'item_ids' in query or self.scan_logs is None else self.scan_logs
            if 'item_ids' in query:
                wanted = {str(v) for v in variables.get('ids', [])}
                source = [entry for entry in self.logs if str(json.loads(entry['data']).get('pulse_id')) in wanted]
            data = {'boards': [{'activity_logs': source}]}
        elif 'items(' in query:
            ids = [str(v) for v in variables.get('ids', [])]
            data = {'items': [self.lookups[i] for i in ids if i in self.lookups]}
        else:
            raise AssertionError(query)
        return type('R', (), {'status_code': 200, 'raise_for_status': lambda self: None, 'json': lambda self, payload={'data': data}: payload})()

def deal(name='Snap x Creator One', value=10000, **fields):
    return {'id':'oppo_example','note':name,'lead_name':name.split(' x ')[0],'value':value,**fields}

class ReconciliationTests(unittest.TestCase):
    def test_missing_gross_uses_user_approved_split_and_cents(self):
        self.assertEqual(m.gross_amount({'numbers7':'20'}),(10000,'ca_net_20pct'))
        self.assertEqual(m.gross_amount({'creator_payment':'122.82'}),(15353,'creator_payout_80pct'))
        self.assertEqual(m.gross_amount({'numbers':'0','numbers7':'20'}),(0,'gross'))
        self.assertEqual(m.gross_amount({'numbers':'80','numbers7':'20'}),(8000,'gross'))
        self.assertEqual(m.gross_amount({'numbers7':'20','creator_payment':'50'}),(None,'conflicting_split'))
        for value in ['NaN','Infinity','abc']:
            with self.assertRaises(m.revenue.ConnectorError):m.gross_amount({'numbers':value})

    def test_network_labels_and_direct_aliases_exclude_existing_sources(self):
        impact=[{'id':'1','name':'SoFi Creator','grossCents':10000,'year':2025}]
        rows=m.reconcile([item(name='SoFi x A',label='Impact'),item('2',name='Money.com x A'),
            item('3',name='Microsoft Start - Deficit',numbers='-.03'),item('4',name='LinkOffers x A (Red Ventures)')],[],impact,NOW,POLICY)
        self.assertEqual([r['source'] for r in rows],['impact','adsbymoney','msn','redventures'])
        self.assertEqual(m.summarize(rows,'2026-09-09')['totalAllTimeUsd'],0)

    def test_direct_platform_does_not_override_impact_evidence(self):
        rows=m.reconcile([item(name='Gelato x A')],[],[{'id':'22','name':'Gelato','year':2024,'grossCents':100}],NOW,POLICY)
        self.assertEqual(rows[0]['reason'],'possible_impact_overlap')
        self.assertEqual(rows[0]['disposition'],'review')

    def test_same_brand_and_creator_is_held_and_explicit_close_link_excluded(self):
        rows=m.reconcile([item(),item('2',text0='Invoice for oppo_example')],[deal()],[],NOW,POLICY)
        self.assertEqual(rows[0]['reason'],'possible_close_overlap')
        self.assertEqual(rows[1]['reason'],'linked_close_contract')
        self.assertEqual(m.summarize(rows,'2026-09-09')['includedRows'],0)

    def test_same_brand_different_creator_and_zero_dollar_opportunity_are_not_duplicates(self):
        for opportunity in [deal('Snap x Someone Else'),deal(value=0)]:
            rows=m.reconcile([item()],[opportunity],[],NOW,POLICY)
            self.assertEqual(rows[0]['disposition'],'included')

    def test_course_does_not_match_coursera(self):
        self.assertEqual(m.reconcile([item(name='Course x Creator One')],[deal('Coursera x Creator One')],[],NOW,POLICY)[0]['disposition'],'included')

    def test_creator_aliases_survive_renewal_suffixes(self):
        policy={**POLICY,'creatorAliases':{'shortname':'creatorone'}}
        rows=m.reconcile([item()],[deal('Snap x Short Name (renewal)')],[],NOW,policy)
        self.assertEqual(rows[0]['reason'],'possible_close_overlap')

    def test_reviewed_exception_expires_when_financial_inputs_change(self):
        original=item()
        policy={**POLICY,'overrides':{'1':{'fingerprint':m.item_fingerprint(original),'disposition':'included','references':['verified-invoice-A1']}}}
        self.assertEqual(m.reconcile([original],[deal()],[],NOW,policy)[0]['disposition'],'included')
        changed=item(numbers='200')
        self.assertEqual(m.reconcile([changed],[deal()],[],NOW,policy)[0]['reason'],'override_input_changed')
        self.assertEqual(m.reconcile([item(status6='Unpaid')],[deal()],[],NOW,policy)[0]['disposition'],'unpaid')

    def test_invoice_splits_are_kept_but_identical_lines_are_held(self):
        rows=m.reconcile([item(),item('2',name='Snap x Creator Two')],[],[],NOW,POLICY)
        self.assertEqual(m.summarize(rows,'2026-09-09')['totalAllTimeUsd'],200)
        rows=m.reconcile([item(),item('2')],[],[],NOW,POLICY)
        self.assertTrue(all(r['reason']=='possible_duplicate_monday_line' for r in rows))

    def test_receipt_date_year_rollover_unpaid_future_and_refunds(self):
        rows=m.reconcile([item(date='2025-12-31'),item('2',date='2026-01-01'),
            item('3',numbers='-10',invoice__0='REFUND'),item('4',status6='Unpaid'),item('5',date='2026-09-10')],[],[],NOW,POLICY)
        result=m.summarize(rows,'2026-09-09')
        self.assertEqual(result['totalAllTimeUsd'],190);self.assertEqual(result['totalYtdUsd'],90)

    def test_unknown_program_missing_date_and_missing_amount_need_review(self):
        rows=m.reconcile([item(name='New Network x A'),item('2',date=''),item('3',numbers='')],[],[],NOW,POLICY)
        self.assertEqual(m.summarize(rows,'2026-09-09')['reviewRows'],3)

    def test_collectors_include_monday_health_in_publishability(self):
        good=m.revenue.SourceHealth(1,'success','2026-09-09T17:05:00Z',False)
        health={name:good for name in m.revenue.SOURCE_NAMES}
        health['monday_affiliates']=m.revenue.SourceHealth(None,'failed','2026-09-09T17:05:00Z',False,'validation failed')
        payload=m.revenue.build_run_payload('run','2026-09-09T17:00:00Z','2026-09-09T17:10:00Z','2026-09-09',health,None)
        self.assertIn('monday_affiliates',payload['sourceHealth']);self.assertNotIn('closeLast30DayUsd',payload)

    def test_pagination_archived_history_and_missing_rows(self):
        archived=board_item('9', state='archived')
        active=board_item()
        session=FakeMonday([active], lookups={'9': archived})
        with patch.object(m.requests,'Session',lambda: session, create=True):
            self.assertEqual(len(m.fetch_monday('test',['9'])),2)
        session=FakeMonday([active], lookups={}, logs=[], scan_logs=[])
        with patch.object(m.requests,'Session',lambda: session, create=True), \
             self.assertLogs(m.revenue.log, level='ERROR') as captured, \
             self.assertRaises(m.revenue.ConnectorError):
            m.fetch_monday('test',['9'])
        self.assertTrue(any('9' in line and 'without confirmed delete_pulse' in line for line in captured.output))


class DeletionRecoveryTests(unittest.TestCase):
    def fetch(self, session, known, protected=()):
        with patch.object(m.requests, 'Session', lambda: session, create=True):
            return m.fetch_monday('test', known, protected)

    def test_confirmed_single_deleted_item_is_pruned_and_logged(self):
        deleted = '13701861281'
        session = FakeMonday([board_item()], logs=[activity('delete_pulse', deleted)])
        with self.assertLogs(m.revenue.log, level='WARNING') as captured:
            rows = self.fetch(session, ['1', deleted])
        self.assertEqual([row['id'] for row in rows], ['1'])
        self.assertTrue(any(deleted in line and 'Pruning confirmed deleted' in line for line in captured.output))

    def test_deleted_state_from_items_lookup_is_confirmed_without_activity_logs(self):
        session = FakeMonday([board_item()], lookups={'9': board_item('9', state='deleted')})
        rows = self.fetch(session, ['1', '9'])
        self.assertEqual([row['id'] for row in rows], ['1'])
        self.assertFalse(any('activity_logs' in query for query in session.queries))

    def test_policy_override_item_deletion_fails_closed(self):
        session = FakeMonday([board_item('2')], logs=[activity('delete_pulse', '1')])
        with self.assertLogs(m.revenue.log, level='ERROR') as captured, self.assertRaises(m.revenue.ConnectorError):
            self.fetch(session, ['1', '2'], protected=('1',))
        self.assertTrue(any('policy override' in line and '1' in line for line in captured.output))

    def test_unconfirmed_missing_item_or_partial_api_response_fails_with_ids(self):
        session = FakeMonday([board_item()], lookups={}, logs=[activity('update_column_value', '9')], scan_logs=[])
        with self.assertLogs(m.revenue.log, level='ERROR') as captured, self.assertRaises(m.revenue.ConnectorError):
            self.fetch(session, ['1', '9'])
        self.assertTrue(any('9' in line and 'without confirmed delete_pulse' in line for line in captured.output))

    def test_restore_after_delete_is_not_treated_as_confirmed_deletion(self):
        session = FakeMonday([board_item()], logs=[
            activity('restore_pulse', '9', '17000000000000002'),
            activity('delete_pulse', '9', '17000000000000001'),
        ], scan_logs=[])
        with self.assertRaises(m.revenue.ConnectorError):
            self.fetch(session, ['1', '9'])

    def test_mass_deletion_hits_safety_threshold(self):
        missing = [str(n) for n in range(10, 16)]
        session = FakeMonday([board_item()], logs=[activity('delete_pulse', item_id) for item_id in missing])
        with self.assertLogs(m.revenue.log, level='ERROR') as captured, self.assertRaises(m.revenue.ConnectorError):
            self.fetch(session, ['1', *missing])
        self.assertTrue(any('safety threshold' in line and '10' in line for line in captured.output))

    def test_archived_items_are_still_preserved(self):
        session = FakeMonday([board_item()], lookups={'9': board_item('9', state='archived')})
        rows = self.fetch(session, ['1', '9'])
        self.assertEqual(sorted(row['id'] for row in rows), ['1', '9'])
        self.assertEqual(next(row['state'] for row in rows if row['id'] == '9'), 'archived')

    def test_item_moved_to_another_board_still_fails(self):
        moved = board_item('9', board={'id': '1'})
        session = FakeMonday([board_item()], lookups={'9': moved})
        with self.assertLogs(m.revenue.log, level='ERROR') as captured, self.assertRaises(m.revenue.ConnectorError):
            self.fetch(session, ['1', '9'])
        self.assertTrue(any('9' in line and 'board' in line for line in captured.output))

    def test_activity_log_fallback_scan_confirms_deletion_when_item_ids_are_empty(self):
        deleted = '13701861281'
        session = FakeMonday([board_item()], logs=[], scan_logs=[activity('delete_pulse', deleted)])
        rows = self.fetch(session, ['1', deleted])
        self.assertEqual([row['id'] for row in rows], ['1'])
        self.assertTrue(any('activity_logs' in query and 'item_ids' not in query for query in session.queries))

    def _collect(self, tmp, *, read_only, fetch_rows):
        state = Path(tmp) / 'monday-item-ids.json'
        policy = Path(tmp) / 'monday-policy.json'
        state.write_text(json.dumps(['1', '13701861281']))
        policy.write_text(json.dumps(POLICY))
        with patch.object(m, 'fetch_monday', return_value=fetch_rows) as fetch, \
             patch.object(m.revenue, 'read_secret', return_value='monday-key'), \
             patch.object(m, 'fetch_close_evidence', return_value=[]), \
             patch.object(m, 'fetch_impact_evidence', return_value=[{'name': 'Snap', 'id': '1', 'year': 2026, 'grossCents': 1}]):
            result = m.collect(NOW, state, policy, opportunities=[], read_only=read_only)
        return state, fetch, result

    def test_collect_prunes_known_ids_after_successful_fetch(self):
        remaining = [item()]
        with tempfile.TemporaryDirectory() as tmp:
            state, fetch, result = self._collect(tmp, read_only=False, fetch_rows=remaining)
            self.assertEqual(json.loads(state.read_text()), ['1'])
            self.assertEqual(fetch.call_args.args[1], ['1', '13701861281'])
            self.assertEqual(result['summary']['totalRows'], 1)

    def test_read_only_collect_does_not_mutate_monday_item_ids(self):
        remaining = [item()]
        with tempfile.TemporaryDirectory() as tmp:
            state, _, _ = self._collect(tmp, read_only=True, fetch_rows=remaining)
            self.assertEqual(json.loads(state.read_text()), ['1', '13701861281'])

    def test_collect_passes_override_ids_as_protected(self):
        remaining = [item()]
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / 'monday-item-ids.json'
            policy = Path(tmp) / 'monday-policy.json'
            state.write_text(json.dumps(['1']))
            policy.write_text(json.dumps({**POLICY, 'overrides': {
                '1': {'fingerprint': m.item_fingerprint(item()), 'disposition': 'included', 'references': ['invoice-A1']}
            }}))
            with patch.object(m, 'fetch_monday', return_value=remaining) as fetch, \
                 patch.object(m.revenue, 'read_secret', return_value='monday-key'), \
                 patch.object(m, 'fetch_impact_evidence', return_value=[{'name': 'Snap', 'id': '1', 'year': 2026, 'grossCents': 1}]):
                m.collect(NOW, state, policy, opportunities=[], read_only=True)
            self.assertEqual(fetch.call_args.args[2], ('1',))


if __name__=='__main__':unittest.main()
