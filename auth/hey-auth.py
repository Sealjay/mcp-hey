#!/usr/bin/env python3
"""
Hey.com authentication helper using pywebview.
Opens a system webview for Hey.com login and captures session cookies.
"""

import json
import os
import sys
import tempfile
import threading
import time
from pathlib import Path
from urllib.parse import unquote, urlsplit

APP_HOST = "app.hey.com"
COOKIE_DOMAINS = {"hey.com", APP_HOST}
SESSION_COOKIE_NAMES = {"session_token", "_hey_session"}
SKIP_PAGES = (
    "/sign_in",
    "/two_factor_authentication",
    "/session",
    "/verify",
    "/password",
)


def is_authenticated_page(url):
    """Recognise candidate app pages. The server still validates the session."""
    if not url:
        return False
    try:
        parsed = urlsplit(url)
        return (
            parsed.scheme == "https"
            and parsed.hostname == APP_HOST
            and parsed.port in (None, 443)
            and parsed.username is None
            and parsed.password is None
            and not any(page in unquote(parsed.path) for page in SKIP_PAGES)
        )
    except ValueError:
        return False


def normalise_cookie_domain(domain):
    return domain.removeprefix(".").lower()


class HeyAuth:
    """Handles Hey.com authentication via webview."""

    def __init__(self):
        self.window = None
        self.authenticated = False
        self.data_dir = Path(__file__).parent.parent / "data"
        self.cookies_path = self.data_dir / "hey-cookies.json"
        self._extraction_started = False
        self._lock = threading.Lock()

    def _atomic_write_json(self, path, data):
        """Atomically write JSON to a file with restricted permissions."""
        self.data_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        tmp_path = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8", dir=path.parent, delete=False
            ) as tmp:
                tmp_path = Path(tmp.name)
                json.dump(data, tmp, indent=2)
            os.replace(tmp_path, path)
        finally:
            if tmp_path is not None:
                tmp_path.unlink(missing_ok=True)

    def on_loaded(self):
        """Called when page finishes loading."""
        if self.window is None or self.authenticated:
            return
        if not is_authenticated_page(self.window.get_current_url()):
            return

        with self._lock:
            if self.authenticated or self._extraction_started:
                return
            self._extraction_started = True
        # get_cookies() needs the UI thread to process its result.
        threading.Thread(target=self._extract_cookies, daemon=True).start()

    def _extract_cookies(self):
        """Extract cookies on a background thread, best method first."""
        try:
            if not is_authenticated_page(self.window.get_current_url()):
                return

            try:
                raw = self.window.get_cookies()
                cookies = [
                    {
                        "name": name,
                        "value": morsel.value,
                        "domain": morsel["domain"],
                        "path": morsel["path"] or "/",
                    }
                    for simple_cookie in raw or []
                    for name, morsel in simple_cookie.items()
                ]
                if self._save_cookies_from_list(cookies):
                    self._finish()
                    return
            except Exception:
                print("Native cookie extraction failed", file=sys.stderr)

            try:
                if not is_authenticated_page(self.window.get_current_url()):
                    return
                cookies_js = self.window.evaluate_js(
                    'location.origin === "https://app.hey.com" ? document.cookie : ""'
                )
                if cookies_js and self._save_cookies_from_list(
                    [
                        {
                            "name": name.strip(),
                            "value": value.strip(),
                            "domain": APP_HOST,
                            "path": "/",
                        }
                        for pair in cookies_js.split("; ")
                        for name, separator, value in [pair.partition("=")]
                        if separator
                    ]
                ):
                    self._finish()
                    return
            except Exception:
                print("JavaScript cookie extraction failed", file=sys.stderr)

            self._try_shared_cookie_storage()
        except Exception:
            print("Could not check the HEY login window", file=sys.stderr)
        finally:
            with self._lock:
                self._extraction_started = False

    def _finish(self):
        """Mark success and close the window."""
        self.authenticated = True
        if self.window:
            self.window.destroy()

    def _try_shared_cookie_storage(self):
        """Last resort: try NSHTTPCookieStorage (shared system cookies)."""
        try:
            from Foundation import NSHTTPCookieStorage

            cookie_storage = NSHTTPCookieStorage.sharedHTTPCookieStorage()
            all_cookies = cookie_storage.cookies()

            cookies = [
                {
                    "name": str(cookie.name()),
                    "value": str(cookie.value()),
                    "domain": str(cookie.domain()),
                    "path": str(cookie.path()),
                }
                for cookie in all_cookies or []
            ]
            if self._save_cookies_from_list(cookies):
                self._finish()
        except Exception:
            print("Shared cookie storage unavailable", file=sys.stderr)

    def _save_cookies_from_list(self, cookies):
        """Save only cookies scoped to app.hey.com."""
        if not is_authenticated_page(self.window.get_current_url()):
            return False
        scoped_cookies = []
        for cookie in cookies:
            domain = normalise_cookie_domain(cookie["domain"])
            if domain in COOKIE_DOMAINS:
                scoped_cookies.append({**cookie, "domain": domain})
        if not any(
            cookie["name"] in SESSION_COOKIE_NAMES and cookie["value"].strip()
            for cookie in scoped_cookies
        ):
            return False
        self._atomic_write_json(
            self.cookies_path, {"cookies": scoped_cookies, "lastValidated": 0}
        )
        return True

    def _poll_for_auth(self):
        """Poll for authentication completion as a fallback."""
        while not self.authenticated and self.window is not None:
            time.sleep(1)
            try:
                self.on_loaded()
            except Exception:
                if self.authenticated:
                    break
                print("Could not check the HEY login window", file=sys.stderr)
                break

    def run(self):
        """Start the authentication flow."""
        try:
            import webview
        except ImportError:
            print(
                "Error: install pywebview from auth/requirements.txt", file=sys.stderr
            )
            return False

        self.window = webview.create_window(
            "Hey.com Login",
            "https://app.hey.com/sign_in",
            width=800,
            height=700,
        )
        self.window.events.loaded += self.on_loaded

        poll_thread = threading.Thread(target=self._poll_for_auth, daemon=True)
        poll_thread.start()

        webview.start(private_mode=False)

        return self.authenticated


def main():
    """Main entry point."""
    auth = HeyAuth()
    success = auth.run()

    if success:
        print("Authentication successful", file=sys.stderr)
        sys.exit(0)
    else:
        print("Authentication cancelled or failed", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
