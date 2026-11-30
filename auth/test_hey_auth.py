import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

spec = importlib.util.spec_from_file_location(
    "hey_auth", Path(__file__).with_name("hey-auth.py")
)
hey_auth = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hey_auth)


class HeyAuthTest(unittest.TestCase):
    def test_requires_the_https_app_origin_and_a_post_login_page(self):
        self.assertTrue(hey_auth.is_authenticated_page("https://app.hey.com/imbox"))
        self.assertTrue(
            hey_auth.is_authenticated_page("https://app.hey.com:443/feedbox")
        )
        for url in (
            None,
            "https://app.hey.com/sign_in",
            "https://app.hey.com/two_factor_authentication",
            "http://app.hey.com/imbox",
            "https://app.hey.com:8443/imbox",
            "https://example.invalid/imbox",
        ):
            with self.subTest(url=url):
                self.assertFalse(hey_auth.is_authenticated_page(url))

    def test_saves_only_hey_cookies_to_a_private_unvalidated_file(self):
        with tempfile.TemporaryDirectory() as directory:
            auth = hey_auth.HeyAuth()
            auth.data_dir = Path(directory)
            auth.cookies_path = auth.data_dir / "hey-cookies.json"
            auth.window = Mock()
            auth.window.get_current_url.return_value = "https://app.hey.com/imbox"
            cookie = {"name": "session_token", "value": "fixture", "path": "/"}

            self.assertFalse(
                auth._save_cookies_from_list(
                    [
                        {**cookie, "domain": "example.invalid"},
                    ]
                )
            )
            self.assertFalse(auth.cookies_path.exists())
            self.assertTrue(
                auth._save_cookies_from_list(
                    [
                        {**cookie, "domain": ".HEY.COM"},
                        {**cookie, "domain": "example.invalid"},
                    ]
                )
            )

            self.assertEqual(
                json.loads(auth.cookies_path.read_text()),
                {
                    "cookies": [{**cookie, "domain": "hey.com"}],
                    "lastValidated": 0,
                },
            )
            self.assertEqual(auth.cookies_path.stat().st_mode & 0o777, 0o600)
            self.assertEqual(list(auth.data_dir.iterdir()), [auth.cookies_path])

    def test_rechecks_origin_before_extracting(self):
        auth = hey_auth.HeyAuth()
        auth.window = Mock()
        auth.window.get_current_url.return_value = "https://example.invalid/imbox"

        auth._extract_cookies()

        auth.window.get_cookies.assert_not_called()
        auth.window.evaluate_js.assert_not_called()


if __name__ == "__main__":
    unittest.main()
