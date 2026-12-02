"""Authorize the personal Todoist app without putting credentials in shell history."""

import getpass
import json
import secrets
import subprocess
import sys
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlencode, urlparse
from urllib.request import Request, urlopen


def main():
    if len(sys.argv) not in (2, 3):
        raise SystemExit("Usage: python3 authorize.py PROJECT_ID [REDIRECT_URL]")
    project_id = sys.argv[1]
    redirect = sys.argv[2] if len(sys.argv) == 3 else "https://localhost/plantshop-todoist"
    state = secrets.token_urlsafe(32)
    client_id = input("Todoist app Client ID: ").strip()
    if not client_id:
        raise SystemExit("Client ID is required.")
    params = {
        "client_id": client_id,
        "scope": "data:read",
        "state": state,
        "response_type": "code",
        "redirect_uri": redirect,
    }
    print("\nOpen and approve this link:\nhttps://app.todoist.com/oauth/authorize?" + urlencode(params))
    callback_url = getpass.getpass("\nPaste the full URL from your browser after approval (hidden): ")
    callback = urlparse(callback_url)
    expected = urlparse(redirect)
    query = parse_qs(callback.query)
    if (callback.scheme, callback.netloc, callback.path) != (expected.scheme, expected.netloc, expected.path):
        raise SystemExit("The returned URL does not match the registered redirect URL.")
    if len(query.get("state", [])) != 1 or not secrets.compare_digest(query["state"][0], state):
        raise SystemExit("The authorization state did not match. Run this command again.")
    if len(query.get("code", [])) != 1:
        raise SystemExit("Todoist did not return an authorization code.")

    client_secret = subprocess.check_output(
        ["gcloud", "secrets", "versions", "access", "latest",
         "--secret=plantshop-todoist-signing", "--project", project_id],
        text=True,
    ).strip()
    payload = urlencode({
        "client_id": client_id,
        "client_secret": client_secret,
        "code": query["code"][0],
        "redirect_uri": redirect,
    }).encode()
    request = Request("https://api.todoist.com/oauth/access_token", data=payload, method="POST")
    try:
        with urlopen(request, timeout=20) as response:
            result = json.load(response)
    except HTTPError as error:
        raise SystemExit(f"Todoist authorization exchange failed (HTTP {error.code}).") from None
    if not result.get("access_token"):
        raise SystemExit("Todoist did not confirm authorization.")
    print("Todoist authorization complete. No access token was saved.")


if __name__ == "__main__":
    main()
