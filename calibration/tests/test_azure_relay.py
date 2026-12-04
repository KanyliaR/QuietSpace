import importlib.util
import pathlib
import unittest
from unittest.mock import Mock

spec = importlib.util.spec_from_file_location(
    'azure_relay', pathlib.Path(__file__).parents[1] / 'audio' / 'azure_relay.py')
relay = importlib.util.module_from_spec(spec)
spec.loader.exec_module(relay)


class AzureRelayTest(unittest.TestCase):
    def test_only_https_origin_and_no_credential_forwarding_on_redirect(self):
        for origin in ('http://example.test', 'https://user@example.test',
                       'https://example.test/path', 'https://example.test/?q=1'):
            with self.subTest(origin=origin), self.assertRaises(ValueError):
                relay.RelayClient(origin, 'fixture')
        client = relay.RelayClient('https://example.test', 'fixture')
        self.assertEqual(client.base, 'https://example.test/api/calibration/agent/')
        self.assertIsNone(relay.NoRedirect().redirect_request(None, None, 302, '', {}, 'https://other.test'))

    def test_new_pair_stops_capture_without_clearing_history(self):
        client = Mock()
        client.post.side_effect = [
            {'session': 'session-1', 'command': {'id': 'request-1',
             'operation': 'start', 'body': {'duration': 30}}},
            None,
            {'session': None, 'command': None},
            ConnectionError()
        ]
        calibration = Mock(sessions=[])
        execute = Mock(side_effect=[({}, 200), ({'microphone': 'USB'}, 200), ({}, 200)])
        with self.assertRaises(ConnectionError):
            relay.serve(client, 'link', calibration, execute)
        self.assertEqual([call.args[1] for call in execute.call_args_list], ['disconnect', 'start', 'disconnect'])
        self.assertEqual(client.post.call_args_list[1].args, ('result', {
            'link': 'link', 'session': 'session-1', 'id': 'request-1',
            'status': 200, 'data': {'microphone': 'USB'}
        }))

    def test_capture_is_rejected_when_previous_session_cannot_reset(self):
        client = Mock()
        client.post.return_value = {'session': 'next', 'command': {'operation': 'start'}}
        execute = Mock(return_value=({'error': 'Microphone is still stopping'}, 400))
        with self.assertRaises(OSError):
            relay.serve(client, 'link', Mock(), execute)
        self.assertEqual([call.args[1] for call in execute.call_args_list], ['disconnect'])
