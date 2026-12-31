"""Use a synthetic account and mocked PostgreSQL cursors. Never load .env or connect."""

from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import os
import re
import secrets
import sys
from unittest import TestCase, mock

from werkzeug.security import check_password_hash, generate_password_hash


ROOT = Path(__file__).resolve().parents[1]
HTTPS = 'https://localhost'


class SecurityTest(TestCase):
    def load(self, key=None, production=True):
        spec = spec_from_file_location('test_backend_local', ROOT / 'backend' / 'app.py')
        module = module_from_spec(spec)
        config = dict(APP_ENV='production' if production else 'development',
                      FLASK_DEBUG='1', SESSION_COOKIE_SECURE='false', DATABASE_URL='')
        with mock.patch.dict(os.environ, config), mock.patch('dotenv.load_dotenv'), \
                mock.patch.dict(sys.modules, {spec.name: module}):
            if key is None:
                os.environ.pop('SECRET_KEY', None)
            else:
                os.environ['SECRET_KEY'] = key
            spec.loader.exec_module(module)
        module.app.testing = True
        module.ensure_db_initialized = mock.Mock()
        module.get_db_connection = mock.Mock()
        return module

    def setUp(self):
        self.module = self.load(secrets.token_hex(32))
        self.client = self.module.app.test_client()
        self.account = dict(username='synthetic-account', password=secrets.token_urlsafe(24))
        self.conn = self.module.get_db_connection.return_value
        self.cursor = self.conn.execute.return_value

    def form_token(self, path, client=None):
        page = (client or self.client).get(path, base_url=HTTPS)
        self.assertEqual(page.status_code, 200)
        self.assertEqual(page.headers['Cache-Control'], 'no-store')
        self.assertTrue(f'action="{path}" method="post"' in page.text)
        self.assertTrue('student@example.test' in page.text)
        tokens = re.findall(r'type="hidden" name="csrf_token" value="([^"]+)"', page.text)
        self.assertEqual(len(tokens), 1)
        return tokens[0]

    def post_form(self, path, data):
        return self.client.post(path, data=dict(data, csrf_token=self.form_token(path)),
                                base_url=HTTPS)

    def sign_in(self, method='scrypt'):
        self.cursor.fetchone.return_value = {
            'id': 7, 'password': generate_password_hash(self.account['password'], method=method)
        }
        response = self.post_form('/login', self.account)
        self.assertEqual(response.location, '/')
        return response

    def test_startup_rejects_empty_short_or_placeholder_material(self):
        for value in (None, '', ' ' * 70, secrets.token_hex(10), 'x' * 64, 'change-me-' * 5):
            with self.assertRaisesRegex(RuntimeError, 'SECRET_KEY'):
                self.load(value)

    def test_production_forces_secure_cookie_and_disables_debug(self):
        self.assertFalse(self.module.app.debug)
        self.assertFalse(self.load(secrets.token_hex(32), False).app.config['SESSION_COOKIE_SECURE'])
        response = self.sign_in()
        for flag in ('Secure', 'HttpOnly', 'SameSite=Lax'):
            self.assertTrue(flag in response.headers['Set-Cookie'])
        self.assertEqual(response.headers['Cache-Control'], 'no-store')
        self.assertEqual(self.client.get('/', base_url=HTTPS).status_code, 200)

    def test_prior_hashed_accounts_work_without_changing_records(self):
        for method in ('scrypt', 'pbkdf2:sha256:600000'):
            self.sign_in(method)
            self.assertTrue(self.client.get('/api/session', base_url=HTTPS).json['authenticated'])
            self.conn.commit.assert_not_called()
            self.assertFalse(self.module.verify_user_password(
                self.cursor.fetchone.return_value['password'], secrets.token_hex(16)))

    def test_unverified_accounts_do_not_sign_in_or_trigger_migration(self):
        destinations = set()
        for stored in (None, '', self.account['password'], 'scrypt:invalid$test$bad', 'unknown'):
            self.cursor.fetchone.return_value = None if stored is None else {'id': 7, 'password': stored}
            response = self.post_form('/login', self.account)
            self.assertTrue(response.location.startswith('/login?'))
            destinations.add(response.location)
            self.assertFalse(self.client.get('/api/session', base_url=HTTPS).json['authenticated'])
        self.assertEqual(len(destinations), 1)
        self.conn.commit.assert_not_called()

    def test_registration_writes_only_hash_and_does_not_replace_existing_users(self):
        data = dict(self.account, confirm_password=self.account['password'])
        response = self.post_form('/register', data)
        self.assertEqual(response.status_code, 302)
        self.assertTrue(response.location.startswith('/login?'))
        query, (_, digest) = self.conn.execute.call_args.args
        self.assertIn('ON CONFLICT (username) DO NOTHING', query)
        self.assertTrue(digest.startswith('scrypt:'))
        self.assertTrue(check_password_hash(digest, data['password']))
        self.conn.execute.reset_mock()
        self.post_form('/register', dict(data, password='', confirm_password=''))
        self.conn.execute.assert_not_called()

    def test_auth_forms_reject_missing_malformed_and_other_session_tokens_before_db(self):
        other = self.module.app.test_client()
        data = dict(self.account, confirm_password=self.account['password'])
        for path in ('/login', '/register'):
            valid = self.form_token(path)
            unrelated = self.form_token(path, other)
            self.assertTrue(valid != unrelated)
            for token in (None, '', secrets.token_urlsafe(32), '한글', unrelated, [valid, valid]):
                params = dict(data) if token is None else dict(data, csrf_token=token)
                denied = self.client.post(path, data=params, base_url=HTTPS)
                self.assertEqual(denied.status_code, 403)
                self.assertFalse(valid in denied.text)
            no_cookie = self.module.app.test_client()
            denied = no_cookie.post(path, data=dict(data, csrf_token=valid), base_url=HTTPS)
            self.assertEqual(denied.status_code, 403)
        self.module.ensure_db_initialized.assert_not_called()
        self.module.get_db_connection.assert_not_called()

    def test_login_rotates_form_token_and_blocks_old_submission(self):
        previous = self.form_token('/login')
        self.assertTrue(self.form_token('/register') == previous)
        self.sign_in()
        self.assertTrue(self.form_token('/login') != previous)
        self.conn.execute.reset_mock()
        denied = self.client.post('/login', data=dict(self.account, csrf_token=previous),
                                  base_url=HTTPS)
        self.assertEqual(denied.status_code, 403)
        self.conn.execute.assert_not_called()
        self.assertTrue(self.client.get('/api/session', base_url=HTTPS).json['authenticated'])

    def test_legacy_cookie_and_stale_tabs_cannot_modify_account(self):
        with self.client.session_transaction(base_url=HTTPS) as old:
            old.update(user_id=7, username='synthetic')
        self.assertEqual(self.client.get('/api/courses', base_url=HTTPS).status_code, 401)
        self.sign_in()
        old_scope = self.client.get('/api/session', base_url=HTTPS).json['scope']
        self.sign_in()
        headers = {'X-Planner-Scope': old_scope}
        self.conn.execute.reset_mock()
        self.assertEqual(self.client.post('/api/courses', json={'courses': []}, headers=headers,
                                          base_url=HTTPS).status_code, 409)
        self.assertEqual(self.client.post('/logout', headers=headers, base_url=HTTPS).status_code, 409)
        self.conn.execute.assert_not_called()
        headers['X-Planner-Scope'] = self.client.get('/api/session', base_url=HTTPS).json['scope']
        self.assertEqual(self.client.post('/logout', headers=headers, base_url=HTTPS).status_code, 200)
        self.assertEqual(self.client.get('/api/courses', base_url=HTTPS).status_code, 401)

    def test_account_query_and_incomplete_writes(self):
        self.sign_in()
        headers = {'X-Planner-Scope': self.client.get('/api/session', base_url=HTTPS).json['scope']}
        self.cursor.fetchall.return_value = []
        result = self.client.get('/api/courses?school=uoft', headers=headers, base_url=HTTPS)
        self.assertEqual(result.json, [])
        self.assertEqual(self.conn.execute.call_args.args[1], (7, 'uoft'))
        self.cursor.fetchone.return_value = None
        self.assertEqual(self.client.get('/api/courses/10/sections', headers=headers,
                                         base_url=HTTPS).status_code, 404)
        self.assertEqual(self.conn.execute.call_args.args[1], (10, 7))
        self.conn.execute.reset_mock()
        self.assertEqual(self.client.post('/api/courses', json={'school': 'uoft'}, headers=headers,
                                          base_url=HTTPS).status_code, 400)
        self.conn.execute.assert_not_called()
