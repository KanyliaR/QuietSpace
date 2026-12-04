"""Outbound calibration transport. Only numerical results cross the relay."""
import hashlib
import json
import os
import re
import secrets
import stat
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class RelayClient:
    def __init__(self, origin, credential):
        url = urllib.parse.urlsplit(origin)
        if (url.scheme != 'https' or not url.hostname or url.username or url.password
                or url.path not in ('', '/') or url.query or url.fragment):
            raise ValueError('Provide an HTTPS Azure origin')
        self.base = 'https://' + url.netloc + '/api/calibration/agent/'
        self.credential = credential
        self.opener = urllib.request.build_opener(NoRedirect())

    def post(self, action, body):
        payload = json.dumps(body, allow_nan=False).encode()
        request = urllib.request.Request(self.base + action, data=payload, headers={
            'Authorization': 'Bearer ' + self.credential,
            'Content-Type': 'application/json',
        })
        with self.opener.open(request, timeout=5) as response:
            if response.status == 204:
                return None
            return json.loads(response.read(32768))


def run(origin, credential_file, calibration, execute):
    try:
        info = credential_file.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_uid != os.getuid():
            raise ValueError()
        credential = credential_file.read_text().strip()
        if not re.fullmatch(r'[a-f0-9]{64}', credential):
            raise ValueError()
        client = RelayClient(origin, credential)
    except (OSError, ValueError):
        raise SystemExit('Check the HTTPS origin and use a private, user-owned calibration credential file.')

    # Display pairing secrets on a controlling terminal only, never on redirected stdout.
    try:
        terminal = open('/dev/tty', 'w')
    except OSError:
        raise SystemExit('Start Azure calibration in an interactive Pi terminal.')
    with terminal:
        try:
            while True:
                token = secrets.token_urlsafe(32)
                try:
                    connection = client.post('connect', {'pairingDigest': hashlib.sha256(token.encode()).hexdigest(), 'historyVersion': 1})
                    print(f"{connection['room']} / {connection['device']}\n"
                          f"Calibration pairing token (valid for two minutes): {token}", file=terminal, flush=True)
                    calibration.load_history()
                    calibration.identity = {'deviceId':connection.get('deviceId'), 'deviceName':connection['device'],
                                            'roomId':connection.get('roomId'), 'roomName':connection['room']}
                    serve(client, connection['link'], calibration, execute)
                except urllib.error.HTTPError as error:
                    code = error.code
                    error.close()
                    if code == 401:
                        raise SystemExit('Azure rejected this calibration credential.')
                    print(f'Calibration relay disconnected (HTTP {code}). Retrying.', file=sys.stderr)
                except (OSError, ValueError):
                    print('Calibration relay connection interrupted. Retrying.', file=sys.stderr)
                finally:
                    execute(calibration, 'disconnect', {})
                time.sleep(2)
        except KeyboardInterrupt:
            pass
        finally:
            execute(calibration, 'disconnect', {})


def serve(client, link, calibration, execute):
    session = None
    while True:
        reply = client.post('poll', {'link': link})
        if reply['session'] != session:
            _, status = execute(calibration, 'disconnect', {})
            if status != 200:
                raise OSError('Previous calibration capture did not stop')
            session = reply['session']
            if session:
                calibration.session_id = uuid.uuid4().hex
        command = reply.get('command')
        if not session or not command:
            continue
        operation = command['operation']
        body = command.get('body') or {}
        if operation == 'start' and len(calibration.sessions) >= 30:
            data, status = {'error': 'Clear temporary recordings before adding more than 30.'}, 400
        else:
            data, status = execute(calibration, operation, body)
        result = {'link': link, 'session': session, 'id': command['id'], 'status': status, 'data': data}
        if len(json.dumps(result).encode()) > 256 * 1024:
            result.update(status=503, data={'error': 'Calibration result is too large. Clear temporary recordings.'})
        client.post('result', result)
