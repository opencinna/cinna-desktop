"""
Fresh-read credentials accessor for skill scripts on Cinna Desktop.

Vendored from cinna-core's env-side ``core/cinna_api/credentials.py``
(``backend/app/env-templates/app_core_base/core/``) and kept to its behaviour
and its messages, so a skill written for a cloud agent runs unchanged on a
desktop agent. The differences:

- Each variable Desktop sets is read by its ``CINNA_SLOTS_*`` name, then by its
  older ``CINNA_CREDENTIALS_*`` name; an empty value counts as unset (engines
  may scrub secret-looking environment names): ``CINNA_SLOTS_FILE``
  (``CINNA_CREDENTIALS_PATH``), ``CINNA_SLOTS_BROKER_URL``
  (``CINNA_CREDENTIALS_URL``), ``CINNA_SLOTS_BEARER``
  (``CINNA_CREDENTIALS_TOKEN``), ``CINNA_SLOTS_REFRESH_URL``
  (``CINNA_CREDENTIALS_TOKEN_URL``) and ``CINNA_SLOTS_SCRATCH``
  (``CINNA_CREDENTIALS_SCRATCH``). The text below uses the new names.
- The file is the one ``CINNA_SLOTS_FILE`` names, read again on every
  call (environment included); with the variable unset there is no file and
  every slot is ``not_linked``. Desktop unsets it when nothing is attached.
- :meth:`_Credentials.access_token` asks Desktop, not the platform, for a new
  OAuth access token (Google or an OAuth application credential): ``POST {CINNA_SLOTS_REFRESH_URL}/{id}/access-token``
  with the bearer ``CINNA_SLOTS_BEARER``. Desktop forwards it to Cinna,
  which holds the refresh token, rewrites the credentials file and answers
  exactly as the platform's env endpoint does (same body, same error codes).
  The variables are set only while an OAuth credential is attached, and the
  bearer works only while the agent's turn, kit command or scheduled run is
  live. Without them it answers the synced token while it has ``min_ttl``
  left, otherwise raises :class:`CredentialRefreshError` (``unavailable``, or
  the token-less entry's ``pending_authorization`` /
  ``reauthorization_required``). The endpoint is on 127.0.0.1 and is called
  without any proxy (``http_proxy`` and friends are ignored for it).
- A 401/403 from the endpoint falls back to the synced token while it has any
  life left, as an unreachable endpoint does, before raising ``unauthorized``:
  on Desktop it also means no turn holds the agent right now (say a child
  process still running after its turn released the agent).
- The fixes in the messages point at the agent's Credentials tab in Cinna
  Desktop instead of the platform's credential settings.
- Credentials Lock: when Desktop sets ``CINNA_SLOTS_BROKER_URL`` (non-empty after
  ``strip()``), the credentials are read from that loopback broker instead and
  no file is read (``CINNA_SLOTS_FILE`` is ignored). Same request, same
  answers and same message texts as the kit's ``scripts/cinna_credentials.py``
  (contract 1.29.1): ``POST {}`` with the bearer ``CINNA_SLOTS_BEARER``
  (unredirected, never through a proxy, 120 s timeout). The status alone decides
  what is raised: 423 or a refused connection raise :class:`CredentialLocked`,
  401/403 and any other status raise :class:`CredentialError` (both are
  :class:`CredentialMissing`). Only a 200 is cached, per process, for at most
  5 s, keyed by URL and bearer; :meth:`_Credentials.access_token` reads the
  broker afresh and drops the cache once the token endpoint answered. In this
  mode a read that fails raises from every lookup (``all``, ``get``,
  ``by_slot``…) instead of answering as if nothing were linked.
- :meth:`_Credentials.access_token` of a locked agent raises what the broker
  read raises, in addition to the cloud reader's errors: :class:`CredentialLocked`
  when the credentials stay locked (the user declined or did not unlock in
  time, the agent locked meanwhile, or Cinna is not running: for the token
  endpoint only once the synced token has no life left) and :class:`CredentialError` when the broker refused or
  could not answer. :class:`CredentialRefreshError` stays what a failed refresh
  raises, as in the cloud reader. The token request waits up to 120 s, like a
  broker read: Desktop may hold it while it asks the user to unlock.
- :meth:`_Credentials.service_account_file_path` gives a key file's path: the
  file Desktop wrote, or, locked, the broker's inline key written now to
  ``$CINNA_SLOTS_SCRATCH/<pid>/<id>.json`` (``0700`` / ``0600``) and
  removed at exit by the process that wrote it. Unlike the kit reader, it never
  makes the scratch directory itself (Desktop makes it at unlock and removes it
  at lock): with it gone this raises :class:`CredentialLocked`.
- :meth:`_Credentials.credential_file_path` / :meth:`_Credentials.credential_file_bytes`
  (kit contract 1.30.0) give a ``file`` credential's secret file. ``name`` is the
  slot (``service_uri``), else the credential id, else the file's ``filename``, as
  in core's env reader; two usable matches at one step raise. Unlocked, the file
  Desktop wrote (it must resolve under the folder holding the credentials file);
  locked, the broker's inline ``secret_file`` (bytes: nothing is written; path:
  written now to ``$CINNA_SLOTS_SCRATCH/<pid>/<id>/<filename>``, ``0700`` /
  ``0600``, removed at exit). The messages are the kit reader's; the failures are
  :class:`CredentialError` with reason ``file_missing`` (a :class:`CredentialMissing`,
  as core's env reader raises), the broker's and scratch's as above.

Slots
-----
A skill finds its credential by **slot**: the credential's non-secret
``service_uri``, carried top-level on every real entry together with
``is_placeholder``. :meth:`_Credentials.require_slot` raises
:class:`CredentialMissing` with a message that names the slot and the fix, so a
script can fail in a way the agent can relay to the user verbatim.

A skill in the agent's own folder (the running script is under
``<agent>/skills/<name>/``) may declare a slot the agent declares too in
``cinna-agent.json``. :meth:`_Credentials.by_slot` and
:meth:`_Credentials.require_slot` then answer for that agent slot, as the kit's
``cinna_credentials.py`` does: the attached credential matching it, usable or
not, and only with none attached its ``credentials/.env`` values in the shape a
delivered entry has (an ``api_token`` derived as the platform delivers it:
header or query pair, ``auth_scheme``, ``params``). Catalog and
marketplace skills run from outside the folder and keep the strict lookup.

``api_token`` helpers (kit contract 1.39.0, same names and messages as the
platform's): :meth:`_Credentials.api_token_auth`,
:meth:`_Credentials.api_token_headers` and :meth:`_Credentials.credential_param`.

This module must stay importable with no network and without ``requests``:
``AgentApiSession`` is defined on first use; the token endpoint is called with
stdlib ``urllib``.
"""
from __future__ import annotations

import atexit
import base64
import binascii
import http.client
import json
import logging
import os
import re
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlsplit

logger = logging.getLogger(__name__)

#: ``type`` markers of the synthetic entries written beside the credentials.
#: They are not credentials and never satisfy a slot.
_CURRENT_USER_TYPE = "current_user"
_OWNER_IDENTITY_TYPE = "owner_identity_token"
_SYNTHETIC_TYPES = frozenset({_CURRENT_USER_TYPE, _OWNER_IDENTITY_TYPE})

_AGENT_API_TYPE = "agent_api"


# (name, older name) of each variable the host sets; read with _env. The names
# avoid words such as TOKEN or CREDENTIAL, which engines may scrub from the
# environment of the processes they start.
SLOTS_FILE_ENV = ("CINNA_SLOTS_FILE", "CINNA_CREDENTIALS_PATH")
BROKER_URL_ENV = ("CINNA_SLOTS_BROKER_URL", "CINNA_CREDENTIALS_URL")
BROKER_TOKEN_ENV = ("CINNA_SLOTS_BEARER", "CINNA_CREDENTIALS_TOKEN")
SCRATCH_ENV = ("CINNA_SLOTS_SCRATCH", "CINNA_CREDENTIALS_SCRATCH")
TOKEN_URL_ENV = ("CINNA_SLOTS_REFRESH_URL", "CINNA_CREDENTIALS_TOKEN_URL")


def _env(new: str, old: str) -> str:
    """``$new``, else ``$old``, stripped; an empty value counts as unset."""
    return os.environ.get(new, "").strip() or os.environ.get(old, "").strip()


def _env_names(names: tuple[str, str]) -> str:
    """Both names of a variable, for an error message."""
    return f"{names[0]} (or {names[1]})"


def _credentials_path() -> Path | None:
    value = _env(*SLOTS_FILE_ENV)
    return Path(value) if value else None


#: Human words for an entry synced token-less (its ``unavailable_reason``):
#: an issued agent_api key, or an OAuth credential (Google or an OAuth
#: application) Cinna has not authorized (yet, or any more).
_UNAVAILABLE_REASON_WORDS = {
    "key_revoked": "the key was revoked by its issuer or its producer is gone",
    "key_expired": "the key has expired",
    "key_paused": "the producer has paused API access",
    "pending_authorization": "the account has not been connected yet",
    "reauthorization_required": "the OAuth provider needs the account reconnected",
    "token_unavailable": "the OAuth provider did not issue a token just now",
    "oauth_app_disabled": "an administrator disabled this OAuth application",
    # Credentials Lock (Desktop): a record sealed to a lock key this delivery could not use.
    "sealed_other_build": "it is sealed by Credentials Lock with another Cinna build's key",
    "sealed": "it is sealed by Credentials Lock",
}

_UNAVAILABLE_REASON_FIXES = {
    "key_revoked": "ask the producer's owner for a new key.",
    "key_expired": "ask the producer's owner for a new key.",
    "key_paused": "it works again by itself once the producer's owner resumes access.",
    "oauth_app_disabled": "it works again once an administrator enables the application.",
    "pending_authorization": (
        "ask the user to finish connecting the account from the agent's "
        "Credentials tab in Cinna Desktop."
    ),
    "reauthorization_required": (
        "ask the user to reconnect the account from the agent's "
        "Credentials tab in Cinna Desktop."
    ),
    "token_unavailable": "try again in a minute.",
    "sealed_other_build": (
        "ask the user to enter its values again in the agent's Credentials tab in Cinna Desktop."
    ),
    "sealed": "ask the user to unseal it in the agent's Credentials tab in Cinna Desktop.",
}


class CredentialMissing(Exception):
    """A slot the script needs has no usable credential.

    ``reason`` is ``"not_linked"`` (no credential with this slot is linked to
    the agent), ``"not_configured"`` (one is linked but not filled in yet), or,
    for an issued ``agent_api`` key synced without its token, ``"key_revoked"``,
    ``"key_expired"`` or ``"key_paused"`` — then ``key_status`` carries the
    detailed status (e.g. ``"revoked_by_issuer"``). ``str(exc)`` is stable and
    written for a person: relay it verbatim.
    """

    def __init__(self, slot: str, reason: str, key_status: str | None = None):
        # ``args`` must be the constructor arguments so the exception
        # round-trips through pickle; ``__str__`` builds the message.
        super().__init__(slot, reason, key_status)
        self.slot = slot
        self.reason = reason
        self.key_status = key_status

    def __str__(self) -> str:
        if self.reason in _UNAVAILABLE_REASON_WORDS:
            detail = f", {self.key_status}" if self.key_status else ""
            return (
                f"credential_unavailable: the credential for slot '{self.slot}' "
                f"is unavailable: {_UNAVAILABLE_REASON_WORDS[self.reason]} "
                f"({self.reason}{detail}). Fix: "
                f"{_UNAVAILABLE_REASON_FIXES[self.reason]}"
            )
        if self.reason not in ("not_linked", "not_configured"):
            detail = f", {self.key_status}" if self.key_status else ""
            return (
                f"credential_unavailable: the credential for slot '{self.slot}' "
                f"is unavailable ({self.reason}{detail})."
            )
        if self.reason == "not_configured":
            return (
                f"credential_missing: the credential for slot '{self.slot}' is "
                "linked but not filled in yet. Fix: open the agent's Credentials "
                "tab and complete it."
            )
        return (
            f"credential_missing: no credential for slot '{self.slot}' is linked "
            "to this agent. Fix: open the agent's Credentials tab and link a "
            f"credential whose service URI (slot) is '{self.slot}'."
        )


class CredentialError(CredentialMissing):
    """Cinna Desktop's credential broker did not answer with credentials
    (``reason``: ``not_held``, ``broker_error`` or ``no_key_file``). ``str(exc)``
    is the kit reader's text for the same answer: relay it verbatim."""

    def __init__(self, slot: str | None, reason: str, message: str):
        super().__init__(slot or "", reason)
        self.args = (slot, reason, message)
        self.message = message

    def __str__(self) -> str:
        return self.message


class CredentialLocked(CredentialError):
    """Cinna Desktop did not release the credentials: the user declined, did
    not unlock in time, or Cinna is not running. A :class:`CredentialMissing`,
    so ``except CredentialMissing`` catches it too."""

    def __init__(self, slot: str | None, message: str, reason: str = "credential_locked"):
        super().__init__(slot, reason, message)
        self.args = (slot, message, reason)


# --------------------------------------------------------------------------- #
# Credentials Lock: the desktop loopback broker (kit contract 1.29.1)          #
# --------------------------------------------------------------------------- #

_BROKER_TIMEOUT_SECONDS = 120
_BROKER_CACHE_SECONDS = 5.0
#: Never through http_proxy / https_proxy: the broker is on loopback.
_BROKER_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))
#: (url, token) -> (monotonic expiry, entries). Only 200 answers are cached.
_broker_cache: dict[tuple[str, str], tuple[float, list[dict]]] = {}
#: scratch path -> pid that wrote it; a forked child never removes its parent's.
_scratch_files: dict[Path, int] = {}
#: Per-credential directories (``<pid>/<id>/``) holding secret files; removed with
#: their last file, and the ``<pid>/`` above them with it when that empties.
_scratch_id_dirs: set[Path] = set()
_scratch_cleanup_registered = False
_SAFE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
#: A secret file's name: a basename only (the platform enforces the same rule).
_SAFE_FILENAME = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
_FILE_TYPE = "file"


def _broker_url() -> str | None:
    return _env(*BROKER_URL_ENV) or None


def _locked_message(label: str | None, why: str) -> str:
    subject = f"credential {label!r}" if label else "credentials"
    return f"{subject} locked: {why}."


def _broker_detail(body: bytes) -> str:
    """The refusal's ``detail.message`` (or ``detail.code``, or a plain-string
    ``detail``) for the error text; empty when the body says nothing usable."""
    try:
        data = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return ""
    detail = data.get("detail") if isinstance(data, dict) else None
    if isinstance(detail, dict):
        detail = detail.get("message") or detail.get("code")
    return detail.strip() if isinstance(detail, str) else ""


def _broker_entries(url: str, label: str | None = None, *, fresh: bool = False) -> list[dict]:
    """The broker's ``credentials`` array, cached per process for at most 5 s
    (``fresh``: ask the broker whatever the cache holds)."""
    token = _env(*BROKER_TOKEN_ENV)
    if not token:
        raise CredentialError(label, "broker_error", f"{_env_names(BROKER_URL_ENV)} is set but {_env_names(BROKER_TOKEN_ENV)} is not.")
    if urlsplit(url).scheme.lower() not in ("http", "https"):
        raise CredentialError(label, "broker_error", f"{_env_names(BROKER_URL_ENV)} must be an http(s) URL.")
    key = (url, token)
    cached = _broker_cache.get(key)
    if not fresh and cached is not None and cached[0] > time.monotonic():
        return list(cached[1])
    _broker_cache.pop(key, None)
    request = urllib.request.Request(
        url, data=b"{}", method="POST", headers={"Content-Type": "application/json"}
    )
    request.add_unredirected_header("Authorization", f"Bearer {token}")
    try:
        with _BROKER_OPENER.open(request, timeout=_BROKER_TIMEOUT_SECONDS) as resp:
            body = resp.read()
    except urllib.error.HTTPError as err:
        try:
            said = _broker_detail(err.read() or b"")
        except (OSError, http.client.HTTPException):
            said = ""
        finally:
            err.close()
        suffix = f" ({said})" if said else ""
        if err.code == 423:
            raise CredentialLocked(label, _locked_message(
                label, "the user declined or did not unlock Cinna in time" + suffix)) from None
        if err.code in (401, 403):
            raise CredentialError(
                label, "not_held",
                "this agent does not hold its folder in Cinna right now, so its "
                f"credentials are not served (HTTP {err.code}){suffix}.",
            ) from None
        raise CredentialError(label, "broker_error", f"the credential broker answered HTTP {err.code}{suffix}.") from None
    except (urllib.error.URLError, OSError) as err:
        reason = getattr(err, "reason", err)
        if isinstance(reason, ConnectionRefusedError) or isinstance(err, ConnectionRefusedError):
            raise CredentialLocked(label, _locked_message(label, "Cinna is not running")) from None
        raise CredentialError(label, "broker_error", f"the credential broker could not be reached ({reason}).") from None
    except http.client.HTTPException as err:
        raise CredentialError(
            label, "broker_error", f"the credential broker's answer was cut off ({type(err).__name__})."
        ) from None
    try:
        data = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        data = None
    entries = data.get("credentials") if isinstance(data, dict) else None
    if not isinstance(entries, list):
        raise CredentialError(label, "broker_error", "the credential broker sent an answer without a credentials array.")
    entries = [e for e in entries if isinstance(e, dict)]
    _broker_cache[key] = (time.monotonic() + _BROKER_CACHE_SECONDS, entries)
    return list(entries)


def _remove_scratch_files() -> None:
    me = os.getpid()
    for path, owner in list(_scratch_files.items()):
        if owner != me:
            continue  # written by the parent before a fork
        try:
            path.unlink()
        except OSError:
            pass
        _scratch_files.pop(path, None)
        parents = [path.parent]
        if path.parent in _scratch_id_dirs:
            parents.append(path.parent.parent)  # <pid>/<id>/<filename>
        for directory in parents:
            try:
                directory.rmdir()  # only when empty
            except OSError:
                break
            _scratch_id_dirs.discard(directory)


def _safe_filename(filename: object) -> bool:
    return isinstance(filename, str) and bool(_SAFE_FILENAME.fullmatch(filename)) \
        and filename not in (".", "..")


def _scratch_dir(label: str | None, entry_id: str, what: str, reason: str) -> Path:
    """``$CINNA_SLOTS_SCRATCH/<pid>/`` (``0700``), made now; the older
    ``$CINNA_CREDENTIALS_SCRATCH`` is the fallback.

    The scratch directory itself is Desktop's: made at unlock, removed at lock.
    When it is gone the agent is locked, so this raises :class:`CredentialLocked`
    rather than make it again. ``what`` names the file for the error text,
    ``reason`` is the :class:`CredentialError` reason when scratch is not set."""
    root = _env(*SCRATCH_ENV)
    if not root:
        raise CredentialError(
            label, reason,
            f"{_env_names(SCRATCH_ENV)} is not set, so no {what} can be written for a locked "
            f"agent. Update Cinna Desktop.",
        )
    if not _SAFE_ID.match(entry_id) or ".." in entry_id:
        raise CredentialError(label, "broker_error", "the credential broker sent an entry id that is not a safe file name.")
    relocked = _locked_message(label, f"Cinna locked them again before the {what} was written")
    if not Path(root).is_dir():
        raise CredentialLocked(label, relocked)
    directory = Path(root) / str(os.getpid())
    try:
        directory.mkdir(mode=0o700, exist_ok=True)
    except FileNotFoundError:
        # Removed between the check and the mkdir: locked meanwhile.
        raise CredentialLocked(label, relocked) from None
    os.chmod(directory, 0o700)
    return directory


def _write_scratch(directory: Path, target: Path, data: bytes) -> Path:
    """Write ``data`` to ``target`` (``0600``) atomically; removed again at exit."""
    global _scratch_cleanup_registered
    if not _scratch_cleanup_registered:
        atexit.register(_remove_scratch_files)
        _scratch_cleanup_registered = True
    _scratch_files[target] = os.getpid()
    # mkstemp creates the file 0600 with a unique name, so threads never collide.
    fd, temp_name = tempfile.mkstemp(dir=directory, prefix=f".{target.name}.", suffix=".tmp")
    temp = Path(temp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
    except BaseException:
        try:
            temp.unlink()
        except OSError:
            pass
        raise
    os.replace(temp, target)
    return target


def _write_scratch_file(label: str | None, entry_id: str, content: dict) -> Path:
    """Write ``content`` to ``$CINNA_SLOTS_SCRATCH/<pid>/<id>.json``
    (directory ``0700``, file ``0600``), removed again at exit."""
    directory = _scratch_dir(label, entry_id, "key file", "no_key_file")
    return _write_scratch(directory, directory / f"{entry_id}.json", json.dumps(content).encode("utf-8"))


def _write_scratch_bytes(label: str | None, entry_id: str, filename: str, data: bytes) -> Path:
    """Write a secret file to ``$CINNA_SLOTS_SCRATCH/<pid>/<id>/<filename>``
    (directories ``0700``, file ``0600``), removed again at exit with its
    directories. Same rules as :func:`_write_scratch_file`."""
    if not _safe_filename(filename):
        raise CredentialError(label, "broker_error", "the credential broker sent a file name that is not a safe file name.")
    pid_dir = _scratch_dir(label, entry_id, "secret file", "file_missing")
    directory = pid_dir / entry_id
    try:
        directory.mkdir(mode=0o700, exist_ok=True)
    except FileNotFoundError:
        raise CredentialLocked(label, _locked_message(
            label, "Cinna locked them again before the secret file was written")) from None
    os.chmod(directory, 0o700)
    _scratch_id_dirs.add(directory)
    return _write_scratch(directory, directory / filename, data)


_REFRESH_ERROR_MESSAGES = {
    "credential_not_linked": (
        "credential '{cid}' is not linked to this agent. Fix: open the agent's "
        "Credentials tab and link it."
    ),
    "credential_not_found": (
        "Cinna no longer lets this computer use credential '{cid}'. Fix: open "
        "the agent's Credentials tab in Cinna Desktop and check it."
    ),
    "not_refreshable": (
        "credential '{cid}' is not an OAuth credential, so it has no "
        "access token to fetch."
    ),
    "pending_authorization": (
        "the account for credential '{cid}' has not been connected yet. "
        "Fix: ask the user to finish connecting it from the agent's Credentials "
        "tab in Cinna Desktop."
    ),
    "reauthorization_required": (
        "the OAuth provider no longer accepts the authorization for credential '{cid}'. "
        "Fix: ask the user to reconnect it from the agent's Credentials tab in "
        "Cinna Desktop."
    ),
    "provider_error": (
        "the OAuth provider could not issue a new access token for credential '{cid}' right "
        "now. Try again in a minute."
    ),
    "oauth_not_configured": (
        "Google OAuth is not configured on the user's Cinna server, so the token "
        "for credential '{cid}' cannot be refreshed. Ask its administrator."
    ),
    "oauth_app_disabled": (
        "the OAuth application behind credential '{cid}' is disabled by an "
        "administrator, so no access token can be issued. Tell the user; it "
        "works again once an administrator re-enables the application."
    ),
    "refresh_in_progress": (
        "another refresh of credential '{cid}' is in progress and the synced "
        "token has expired. Try again in a few seconds."
    ),
    "unauthorized": (
        "Cinna Desktop did not accept this request for a token for credential "
        "'{cid}' (it is only valid while the agent's turn, command or scheduled "
        "run is live). Fix: run it again from Cinna Desktop."
    ),
    "unavailable": (
        "Cinna could not be reached to refresh credential '{cid}' and the "
        "synced token has expired. Try again shortly."
    ),
}

#: As long as a broker read: a locked agent's request is held while Desktop asks the user.
_TOKEN_REQUEST_TIMEOUT_SECONDS = _BROKER_TIMEOUT_SECONDS
#: Mirrors the platform's ``OAUTH_ON_DEMAND_MAX_MIN_TTL_SECONDS`` default.
_MAX_MIN_TTL_SECONDS = 1800
_IN_PROGRESS_RETRY_DELAY_SECONDS = 1.5
#: The token endpoint is loopback: never send its bearer, or the token it
#: answers, through the user's ``http_proxy`` (urllib honours it for 127.0.0.1).
_DIRECT_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


class CredentialRefreshError(Exception):
    """An OAuth access token could not be obtained.

    ``code`` is one of ``credential_not_linked``, ``credential_not_found``,
    ``not_refreshable``, ``pending_authorization``,
    ``reauthorization_required``, ``provider_error``, ``refresh_in_progress``,
    ``oauth_not_configured``, ``oauth_app_disabled``, ``unauthorized`` or ``unavailable``.
    ``str(exc)`` is written for a person: relay it verbatim.
    """

    def __init__(self, code: str, credential_id: str, said: str | None = None):
        super().__init__(code, credential_id, said)
        self.code = code
        self.credential_id = credential_id
        self.said = said

    def __str__(self) -> str:
        template = _REFRESH_ERROR_MESSAGES.get(
            self.code, "could not get an access token for credential '{cid}' ({code})."
        )
        said = f" Cinna said: {self.said}" if self.said else ""
        return f"{self.code}: " + template.format(cid=self.credential_id, code=self.code) + said


_DEFAULT_PORTS = {"http": 80, "https": 443}


def _origin(url: str) -> tuple[str, str, int | None] | None:
    """``(scheme, host, effective port)`` of an absolute URL, lowercased.

    ``None`` when the URL has no host or an unparseable port, which never
    equals any origin.
    """
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        return None
    if not parts.hostname:
        return None
    scheme = parts.scheme.lower()
    if port is None:
        port = _DEFAULT_PORTS.get(scheme)
    return scheme, parts.hostname.lower(), port


_agent_api_session_class: type | None = None


def _get_agent_api_session_class() -> type:
    """Define ``AgentApiSession`` on first use, so importing this module
    never imports ``requests``."""
    global _agent_api_session_class
    if _agent_api_session_class is not None:
        return _agent_api_session_class

    import requests
    from requests.structures import CaseInsensitiveDict

    class AgentApiSession(requests.Session):
        """A ``requests.Session`` pre-authorised for one ``agent_api`` connection.

        A relative ``url`` is joined onto :attr:`base_url` with exactly one
        ``/``; an absolute ``http(s)://`` URL is sent as given. The
        ``Authorization`` header goes only to :attr:`base_url`'s origin
        (scheme, host and effective port), on requests and on redirects; a
        header passed explicitly for one request is still sent. Only the verb
        methods (``get``, ``post``, ... and ``request``) are guarded.
        """

        def __init__(self, base_url: str, spec_url: str | None):
            super().__init__()
            self.base_url = base_url
            self.spec_url = spec_url
            self._credential_header_names: list[str] = []

        def set_credential_header(self, name: str, value: str) -> None:
            """Set a session header sent only to :attr:`base_url`'s origin."""
            self.headers[name] = value
            self._credential_header_names.append(name)

        def request(self, method, url, *args, **kwargs):  # type: ignore[override]
            target = str(url)
            if not target.lower().startswith(("http://", "https://")):
                target = f"{self.base_url.rstrip('/')}/{target.lstrip('/')}"
            elif not self._is_producer_origin(target):
                # ``headers`` is the third positional after method and url.
                if len(args) > 2:
                    args = (*args[:2], self._without_credentials(args[2]), *args[3:])
                else:
                    kwargs["headers"] = self._without_credentials(kwargs.get("headers"))
            return super().request(method, target, *args, **kwargs)

        def _is_producer_origin(self, url: str) -> bool:
            origin = _origin(url)
            return origin is not None and origin == _origin(self.base_url)

        def _without_credentials(self, headers: Any) -> CaseInsensitiveDict:
            # requests drops a merged header whose per-request value is None.
            merged = CaseInsensitiveDict(headers or {})
            for name in self._credential_header_names:
                if name not in merged:
                    merged[name] = None
            return merged

        def rebuild_auth(self, prepared_request, response):  # type: ignore[override]
            super().rebuild_auth(prepared_request, response)
            if not self._is_producer_origin(str(prepared_request.url)):
                for name in self._credential_header_names:
                    if name in prepared_request.headers:
                        del prepared_request.headers[name]

    _agent_api_session_class = AgentApiSession
    return AgentApiSession


#: Types whose values ``credentials/.env`` can hold whole (Desktop's ``ENV_TYPES``).
_ENV_TYPES = frozenset({"api_token", "email_imap", "email_smtp", "odoo", "ssh_key"})


def _own_agent_root() -> Path | None:
    """The agent folder when the running script is one of its own skills'."""
    main = getattr(sys.modules.get("__main__"), "__file__", None)
    if not main:
        return None
    try:
        for skill_dir in Path(main).resolve().parents:
            root = skill_dir.parent.parent
            if skill_dir.parent.name == "skills" and (root / "cinna-agent.json").is_file():
                return root
    except OSError:
        pass
    return None


def _own_slot(root: Path, slot: str) -> dict | None:
    """The agent's declared slot that is ``slot``: by its ``service_uri``, or by
    its name when it declares none."""
    try:
        manifest = json.loads((root / "cinna-agent.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    declared = manifest.get("credentials") if isinstance(manifest, dict) else None
    for own in declared if isinstance(declared, list) else []:
        if isinstance(own, dict) and own.get("type") in _ENV_TYPES \
                and (own.get("service_uri") or own.get("name")) == slot:
            return own
    return None


def _env_file_values(path: Path) -> dict[str, str]:
    """``credentials/.env`` as the kit's ``_parse_env_file`` reads it."""
    values: dict[str, str] = {}
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return values
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        if line.startswith("export "):
            line = line[len("export "):].lstrip()
        key, _, value = line.partition("=")
        key, value = key.strip(), value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        if key:
            values[key] = value
    return values


def _env_field(field: str, raw: str) -> Any:
    """A ``.env`` value typed as the kit's ``_coerce`` types it."""
    if field.startswith("param_"):
        return raw  # an api_token parameter (<P>PARAM_<KEY>) is always text
    if field == "port" or field.endswith("_port"):
        try:
            return int(raw.strip())
        except ValueError:
            return raw
    if field.startswith(("is_", "use_")):
        if raw.strip().lower() in ("true", "yes", "1", "on"):
            return True
        if raw.strip().lower() in ("false", "no", "0", "off"):
            return False
    return raw


_API_TOKEN_TYPE = "api_token"
_DEFAULT_TOKEN_TEMPLATE = "Authorization: Bearer {TOKEN}"
_TOKEN_SCHEMES = ("bearer", "custom", "basic", "query")
_PARAM_KEY = re.compile(r"^[a-z][a-z0-9_]{0,39}$")
# One pass over both placeholder kinds, so a substituted value is never re-scanned.
_PLACEHOLDER = re.compile(r"\{TOKEN\}|\{param\.([a-z][a-z0-9_]{0,39})\}")
_FILL_IN_FIX = "Fix: open the agent's Credentials tab and fill in the token."
#: The ``api_token`` fields that only shape the header or query pair: never required in ``.env``.
_API_TOKEN_SHAPE_FIELDS = ("api_token_type", "api_token_template", "basic_username", "query_param_name")


def _render(template: str, token: str, params: dict[str, str]) -> str:
    """Replace ``{TOKEN}`` and ``{param.<key>}``; an absent param renders as ``""``."""

    def substitute(match: re.Match[str]) -> str:
        key = match.group(1)
        return token if key is None else params.get(key, "")

    return _PLACEHOLDER.sub(substitute, template)


def _split_header(rendered: str) -> tuple[str, str]:
    """``"Name: value"`` split at the first colon; no colon is an Authorization value."""
    if ":" in rendered:
        header, value = rendered.split(":", 1)
        return header.strip(), value.strip()
    return "Authorization", rendered


def _derive_api_token(data: dict[str, Any]) -> dict[str, Any]:
    """The delivered payload for raw ``api_token`` data, as the platform derives it
    (core's ``api_token_auth.derive``, the kit's ``_derive_api_token``): no
    ``api_token_type`` is ``bearer``, an unknown one ``custom``; ``basic`` is
    ``Authorization: Basic base64(username:token)``; ``query`` has only the
    query pair. ``params`` is a list of ``{key, value, secret}``."""
    scheme = data.get("api_token_type", "bearer")
    scheme = scheme if scheme in _TOKEN_SCHEMES else "custom"
    token = "" if data.get("api_token") is None else str(data.get("api_token"))
    params: dict[str, str] = {}
    secret_keys: list[str] = []
    raw = data.get("params")
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict) or not isinstance(item.get("key"), str):
            continue
        key = item["key"]
        params[key] = "" if item.get("value") is None else str(item.get("value"))
        if item.get("secret") is True and key not in secret_keys:
            secret_keys.append(key)
    header: str | None = None
    value: str | None = None
    query: str | None = None
    query_value: str | None = None
    if scheme == "bearer":
        header, value = "Authorization", f"Bearer {token}"
    elif scheme == "custom":
        template = data.get("api_token_template", _DEFAULT_TOKEN_TEMPLATE)
        template = _DEFAULT_TOKEN_TEMPLATE if template is None else str(template)
        header, value = _split_header(_render(template, token, params))
    elif scheme == "basic":
        username = _render(str(data.get("basic_username") or ""), token, params)
        encoded = base64.b64encode(f"{username}:{token}".encode()).decode("ascii")
        header, value = "Authorization", f"Basic {encoded}"
    else:
        query, query_value = data.get("query_param_name") or None, token
    return {
        "http_header_name": header,
        "http_header_value": value,
        "http_query_name": query,
        "http_query_value": query_value,
        "auth_scheme": scheme,
        "params": params,
        "secret_param_keys": secret_keys,
    }


def _declared_secret_keys(own: dict) -> set[str]:
    """Keys the slot's ``declared_fields`` mark ``secret`` in cinna-agent.json."""
    declared = own.get("declared_fields")
    return {
        field["key"]
        for field in (declared if isinstance(declared, list) else [])
        if isinstance(field, dict) and isinstance(field.get("key"), str) and field.get("secret") is True
    }


def _uses_query_auth(data: dict) -> bool:
    """A delivered ``api_token`` payload that authenticates by query parameter:
    ``auth_scheme`` says so; without one (an older platform) only a query pair
    and no header does."""
    scheme = data.get("auth_scheme")
    if scheme is not None:
        return scheme == "query"
    return bool(data.get("http_query_name")) and not data.get("http_header_name")


def _env_entry(root: Path, own: dict, slot: str) -> dict | None:
    """The agent slot's ``.env`` values as a delivered entry, or None when a
    declared field is missing."""
    name = str(own.get("name") or "")
    prefix = own.get("env_prefix")
    if not (isinstance(prefix, str) and prefix):
        cleaned = re.sub(r"[^A-Za-z0-9]+", "_", name).strip("_").upper()
        if not cleaned:
            return None
        prefix = (cleaned if cleaned[0].isalpha() else "C_" + cleaned) + "_"
    merged = {**_env_file_values(root / "credentials" / ".env"), **os.environ}
    data: dict[str, Any] = {
        key[len(prefix):].lower(): _env_field(key[len(prefix):].lower(), value)
        for key, value in merged.items() if key.startswith(prefix) and value != ""
    }
    fields = own.get("fields")
    wanted = [f.lower() for f in fields if isinstance(f, str)] if isinstance(fields, list) else []
    if own.get("type") == _API_TOKEN_TYPE:
        # Unset, they mean a plain bearer token; Desktop does not ask for them either.
        wanted = [f for f in wanted if f not in _API_TOKEN_SHAPE_FIELDS]
    if not data or any(field not in data for field in wanted):
        return None
    if own.get("type") == _API_TOKEN_TYPE:
        if "api_token" not in data:
            return None
        # As the kit's ``_with_api_token_auth``: each ``param_<key>`` is a param,
        # secret when the slot's ``declared_fields`` say so; then derived.
        secret = _declared_secret_keys(own)
        raw: dict[str, Any] = {}
        params: list[dict] = []
        for field, value in data.items():
            key = field[len("param_"):] if field.startswith("param_") else None
            if key and _PARAM_KEY.match(key):
                params.append({"key": key, "value": str(value), "secret": key in secret})
            else:
                raw[field] = value
        data = _derive_api_token({**raw, "params": params})
    return {
        "id": f"env:{name}", "name": name, "type": own["type"], "notes": None,
        "service_uri": slot, "is_placeholder": False, "credential_data": data,
        "env_prefix": prefix,
    }


def _usable(entry: dict) -> bool:
    return entry.get("is_placeholder") is not True and not entry.get("unavailable_reason")


class _Credentials:
    """Typed accessor over credentials.json. Reads the file fresh on each call."""

    def _load(self, label: str | None = None, *, fresh: bool = False) -> list[dict]:
        """Read + parse credentials.json. Returns [] when missing/unreadable.

        Locked (``CINNA_SLOTS_BROKER_URL`` set): the broker's array instead, and
        no file is read; a broker failure raises (see the module note)."""
        url = _broker_url()
        if url:
            return _broker_entries(url, label, fresh=fresh)
        path = _credentials_path()
        try:
            if path is None or not path.is_file():
                return []
            with open(path, encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, list):
                return data
            # Tolerate a {"credentials": [...]} envelope just in case.
            if isinstance(data, dict) and isinstance(data.get("credentials"), list):
                return data["credentials"]
            logger.warning("credentials.json has unexpected shape: %s", type(data).__name__)
            return []
        except (OSError, json.JSONDecodeError) as e:
            logger.warning("Failed to read credentials.json: %s", e)
            return []

    def all(self) -> list[dict]:
        """Return every credential dict (read fresh)."""
        return self._load()

    def get(self, credential_id: str) -> dict | None:
        """Return the credential whose ``id`` (or ``name``) matches, or None."""
        return self._get_in(self._load(str(credential_id)), credential_id)

    @staticmethod
    def _get_in(entries: list[dict], credential_id: str) -> dict | None:
        for cred in entries:
            if str(cred.get("id")) == str(credential_id) or cred.get("name") == credential_id:
                return cred
        return None

    def access_token(self, credential_id: str, *, min_ttl: int = 300) -> str:
        """
        Return an OAuth access token (Google or an OAuth Application) valid for at least ``min_ttl`` seconds.

        Uses the synced token when it has enough life left (no network);
        otherwise asks Cinna Desktop's token endpoint (see the module note),
        which refreshes it through Cinna if needed. Call it again right before
        a long batch instead of holding one token. Never logs the token.

        Raises :class:`CredentialRefreshError` when the token could not be
        refreshed. With Credentials Lock on (``CINNA_SLOTS_BROKER_URL`` set) it can
        also raise :class:`CredentialLocked` (the user declined or did not unlock
        in time, the agent locked meanwhile, or Cinna is not running) or
        :class:`CredentialError` (the broker refused or could not answer). Relay
        ``str(exc)`` verbatim.
        """
        cid = str(credential_id)
        min_ttl = max(0, min(int(min_ttl), _MAX_MIN_TTL_SECONDS))
        # Locked: always the broker's current answer, never a cached one.
        entry = self._get_in(self._load(cid, fresh=True), cid)
        if entry is None:
            raise CredentialRefreshError("credential_not_linked", cid)
        data = entry.get("credential_data") or {}
        local_token = data.get("access_token")
        expires_at = data.get("expires_at")
        remaining = (
            expires_at - time.time() if isinstance(expires_at, (int, float)) else None
        )
        if local_token and remaining is not None and remaining > min_ttl:
            return local_token

        real_id = str(entry.get("id") or cid)
        reason = entry.get("unavailable_reason")
        if not (_env(*TOKEN_URL_ENV) and _env(*BROKER_TOKEN_ENV)):
            # No token endpoint (no Google credential attached, or run outside
            # Cinna Desktop): only the synced token, and it is too short.
            if reason in ("pending_authorization", "reauthorization_required"):
                raise CredentialRefreshError(str(reason), real_id)
            raise CredentialRefreshError("unavailable", real_id)
        known_expires_at = (
            int(expires_at) if isinstance(expires_at, (int, float)) else None
        )
        try:
            try:
                token = self._fetch_access_token(real_id, min_ttl, known_expires_at)
            except CredentialRefreshError as e:
                if e.code != "refresh_in_progress":
                    raise
                # Another refresh is running right now: one short retry.
                time.sleep(_IN_PROGRESS_RETRY_DELAY_SECONDS)
                token = self._fetch_access_token(real_id, min_ttl, known_expires_at)
            # A renewed token must never be shadowed by a cached older answer.
            _broker_cache.clear()
            return token
        except CredentialRefreshError as e:
            # Deliberately departs from Core's env helper: on Desktop a 401 also
            # means no turn holds the agent now (a child outliving its turn).
            if e.code == "unauthorized" and local_token and remaining is not None and remaining > 0:
                logger.warning(
                    "Cinna Desktop did not accept a token request for credential %s; "
                    "using the synced token (%.0f s left)",
                    real_id, remaining,
                )
                return local_token
            raise
        except _PlatformUnavailable as e:
            if local_token and remaining is not None and remaining > 0:
                logger.warning(
                    "Could not refresh credential %s via Cinna Desktop (%s); "
                    "using the synced token (%.0f s left)",
                    real_id, e, remaining,
                )
                return local_token
            # A token-less entry says why better than "unavailable" does.
            if reason in ("pending_authorization", "reauthorization_required"):
                raise CredentialRefreshError(str(reason), real_id) from None
            if isinstance(e, _CinnaNotRunning) and _broker_url():
                # Locked: with Cinna gone the credentials stay locked, as a broker read says.
                raise CredentialLocked(real_id, _locked_message(real_id, "Cinna is not running")) from None
            raise CredentialRefreshError("unavailable", real_id) from None

    @staticmethod
    def _fetch_access_token(
        credential_id: str, min_ttl: int, known_expires_at: int | None
    ) -> str:
        """POST to Cinna Desktop's token endpoint (env vars read now)."""
        base_url = _env(*TOKEN_URL_ENV)
        bearer = _env(*BROKER_TOKEN_ENV)
        if not (base_url and bearer):
            raise _PlatformUnavailable("no token endpoint")

        url = f"{base_url.rstrip('/')}/{quote(credential_id, safe='')}/access-token"
        request = urllib.request.Request(
            url,
            data=json.dumps(
                {"min_ttl": int(min_ttl), "known_expires_at": known_expires_at}
            ).encode("utf-8"),
            method="POST",
            headers={
                "Authorization": f"Bearer {bearer}",
                "Content-Type": "application/json",
            },
        )
        try:
            with _DIRECT_OPENER.open(
                request, timeout=_TOKEN_REQUEST_TIMEOUT_SECONDS
            ) as response:
                body = json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            if e.code == 423:
                # Credentials Lock: the user did not unlock this agent (the status decides).
                raise CredentialLocked(credential_id, _locked_message(
                    credential_id, "the user declined or did not unlock Cinna in time")) from None
            if e.code in (401, 403):
                raise CredentialRefreshError("unauthorized", credential_id) from None
            code, message = _error_detail(e)
            if code is None:
                raise _PlatformUnavailable(f"HTTP {e.code}") from None
            # A provider error's message names the cause (e.g. invalid_client); relayed as it came.
            raise CredentialRefreshError(
                code, credential_id, message if code == "provider_error" else None
            ) from None
        except (urllib.error.URLError, OSError, ValueError) as e:
            reason = getattr(e, "reason", e)
            if isinstance(reason, ConnectionRefusedError) or isinstance(e, ConnectionRefusedError):
                raise _CinnaNotRunning(type(e).__name__) from None
            raise _PlatformUnavailable(type(e).__name__) from None

        token = body.get("access_token") if isinstance(body, dict) else None
        if not token:
            raise _PlatformUnavailable("response had no access token")
        return token

    def service_account_file_path(self, slot: str) -> str:
        """
        A path to the service-account key file of the credential in ``slot``
        (or with that ``id`` / ``name``), for a library that needs a file.

        Unlocked, the file Desktop wrote beside the credentials. Locked
        (``CINNA_SLOTS_BROKER_URL`` set), the broker's inline key is written now
        to ``$CINNA_SLOTS_SCRATCH/<pid>/<id>.json`` and removed at exit;
        without ``CINNA_SLOTS_SCRATCH`` this raises rather than write
        anywhere else. Prefer a library call that takes the key as a dict.

        Raises :class:`CredentialMissing` like :meth:`require_slot`, or
        :class:`CredentialError` when the credential has no key file.
        """
        entries = self._load(slot)
        entry = self._find_slot(entries, slot)
        if entry is None:
            entry = self._get_in(entries, slot)
        if entry is None:
            raise CredentialMissing(slot, "not_linked")
        if entry.get("is_placeholder") is True:
            raise CredentialMissing(slot, "not_configured")
        if entry.get("unavailable_reason"):
            raise CredentialMissing(slot, str(entry["unavailable_reason"]), entry.get("key_status"))
        missing = CredentialError(slot, "no_key_file", f"credential {slot!r} has no service account key file.")
        if _broker_url():
            content = entry.get("service_account_file")
            if not isinstance(content, dict):
                raise missing
            return str(_write_scratch_file(slot, str(entry.get("id") or ""), content))
        data = entry.get("credential_data")
        named = data.get("file_path") if isinstance(data, dict) else None
        source = _credentials_path()
        if not isinstance(named, str) or not named or source is None:
            raise missing
        # A kit agent's entry names its file relative to the agent folder, a bare one's absolutely.
        path = Path(named) if Path(named).is_absolute() else (source.parent.parent / named)
        if not path.resolve().is_file():
            raise CredentialError(slot, "no_key_file", f"credential {slot!r}: its key file {named!r} is missing.")
        return str(path.resolve())

    def credential_file_path(self, name: str) -> str:
        """
        A path to the secret file of a ``file`` credential.

        ``name`` is the slot (``service_uri``), the credential id, or the file's
        original name, in that order; two usable matches at one step raise
        rather than guess. Unlocked, the file Desktop wrote beside the
        credentials. Locked (``CINNA_SLOTS_BROKER_URL`` set), the broker's inline
        file is written now to ``$CINNA_SLOTS_SCRATCH/<pid>/<id>/<filename>``
        and removed at exit; without ``CINNA_SLOTS_SCRATCH`` this raises
        rather than write anywhere else. Prefer :meth:`credential_file_bytes`
        when the library takes bytes.

        Raises :class:`CredentialMissing` like :meth:`require_slot`, or
        :class:`CredentialError` (``file_missing``) when there is no usable file.
        """
        entry = self._file_entry(self._load(name), name)
        if _broker_url():
            filename, data = self._inline_file(name, entry)
            return str(_write_scratch_bytes(name, str(entry.get("id") or ""), filename, data))
        return str(self._disk_file(name, entry))

    def credential_file_bytes(self, name: str) -> bytes:
        """
        The bytes of a ``file`` credential's secret file; never writes a file.

        Resolves ``name`` and raises like :meth:`credential_file_path`.
        """
        entry = self._file_entry(self._load(name), name)
        if _broker_url():
            return self._inline_file(name, entry)[1]
        path = self._disk_file(name, entry)
        try:
            return path.read_bytes()
        except OSError:
            raise CredentialError(name, "file_missing", f"credential {name!r}: its file could not be read.") from None

    @staticmethod
    def _entry_filename(entry: dict) -> str | None:
        data = entry.get("credential_data")
        filename = data.get("filename") if isinstance(data, dict) else None
        if not isinstance(filename, str):
            inline = entry.get("secret_file")
            filename = inline.get("filename") if isinstance(inline, dict) else None
        return filename if isinstance(filename, str) and filename else None

    @classmethod
    def _file_entry(cls, entries: list[dict], name: str) -> dict:
        """The one usable ``file`` entry ``name`` resolves to (slot ``service_uri``,
        then record name, then id, then filename: the slot first, as the contract
        and Core's env-side reader; ``file`` entries only); raises otherwise."""
        if not isinstance(name, str) or not name:
            raise CredentialMissing(str(name), "not_linked")
        candidates = [e for e in entries if isinstance(e, dict) and e.get("type") == _FILE_TYPE]
        rules = (
            lambda e: e.get("service_uri") == name,
            lambda e: e.get("name") == name,
            lambda e: str(e.get("id")) == name,
            lambda e: cls._entry_filename(e) == name,
        )
        for matches in rules:
            group = [e for e in candidates if matches(e)]
            if not group:
                continue
            usable = [e for e in group if e.get("is_placeholder") is not True and not e.get("unavailable_reason")]
            if len(usable) > 1:
                ids = ", ".join(repr(str(e.get("id") or "?")) for e in usable)
                raise CredentialError(
                    name, "file_missing",
                    f"credential {name!r} matches several secret files ({ids}). Ask for it by credential id.",
                )
            if usable:
                return usable[0]
            unavailable = next((e for e in group if e.get("unavailable_reason")), None)
            if unavailable is not None:
                raise CredentialMissing(name, str(unavailable["unavailable_reason"]), unavailable.get("key_status"))
            raise CredentialMissing(name, "not_configured")
        raise CredentialMissing(name, "not_linked")

    @staticmethod
    def _inline_file(name: str, entry: dict) -> tuple[str, bytes]:
        """The broker's inline ``secret_file``: its name and decoded bytes."""
        inline = entry.get("secret_file")
        filename = inline.get("filename") if isinstance(inline, dict) else None
        content = inline.get("content_base64") if isinstance(inline, dict) else None
        if not isinstance(filename, str) or not isinstance(content, str):
            raise CredentialError(name, "file_missing", f"credential {name!r} has no secret file.")
        try:
            return filename, base64.b64decode(content, validate=True)
        except (binascii.Error, ValueError):
            raise CredentialError(
                name, "broker_error",
                f"credential {name!r}: the credential broker sent a secret file that is not valid base64.",
            ) from None

    @staticmethod
    def _disk_file(name: str, entry: dict) -> Path:
        """The delivered file, which must stay under the folder holding the
        credentials file (a kit agent's ``credentials/``, a bare one's Desktop
        storage). A kit entry names it relative to the agent folder, a bare one's
        absolutely."""
        data = entry.get("credential_data")
        named = data.get("file_path") if isinstance(data, dict) else None
        source = _credentials_path()
        if not isinstance(named, str) or not named or source is None:
            raise CredentialError(name, "file_missing", f"credential {name!r} has no secret file.")
        path = (Path(named) if Path(named).is_absolute() else source.parent.parent / named).resolve()
        if not path.is_relative_to(source.parent.resolve()):
            raise CredentialError(name, "file_missing", f"credential {name!r}: its file {named!r} is outside credentials/.")
        if not path.is_file():
            raise CredentialError(name, "file_missing", f"credential {name!r}: its file {named!r} is missing.")
        return path

    def by_type(self, credential_type: str) -> dict | None:
        """Return the first credential of the given ``type``, or None."""
        for cred in self._load():
            if cred.get("type") == credential_type:
                return cred
        return None

    def all_by_type(self, credential_type: str) -> list[dict]:
        """Return every credential of the given ``type`` (read fresh)."""
        return [c for c in self._load() if c.get("type") == credential_type]

    def by_slot(self, slot: str) -> dict | None:
        """
        Return a real credential whose ``service_uri`` equals ``slot``, or
        None. Prefer an available, filled credential over a token-less
        (``unavailable_reason``) one and over any remaining placeholder.
        Synthetic entries never match.
        """
        return self._find_slot_or_own(self._load(slot), slot)

    def require_slot(self, slot: str) -> dict:
        """
        Return the credential for ``slot``, or raise :class:`CredentialMissing`:
        ``not_linked`` when none is linked, ``not_configured`` when the linked
        one is still a placeholder, or the entry's ``unavailable_reason``
        (``key_revoked`` / ``key_expired`` / ``key_paused``, with
        ``.key_status``) for an issued key synced without its token.
        """
        return self._require_slot_in(self._load(slot), slot)

    def api_token_auth(self, slot: str) -> dict[str, dict[str, str]]:
        """
        Return ``{"headers": {name: value} | {}, "query": {name: value} | {}}``
        for the ``api_token`` credential of ``slot``, whatever its scheme:
        bearer, custom and basic fill ``headers``, query fills ``query``.
        Send both as they are. Raises :class:`CredentialMissing` like
        :meth:`require_slot`, and :class:`CredentialError` for a credential of
        another type or one without a token value. Reads fresh.
        """
        data = self._api_token_data(slot)
        header, header_value = data.get("http_header_name"), data.get("http_header_value")
        query, query_value = data.get("http_query_name"), data.get("http_query_value")
        if header and header_value:
            return {"headers": {str(header): str(header_value)}, "query": {}}
        if query and query_value:
            return {"headers": {}, "query": {str(query): str(query_value)}}
        raise CredentialError(slot, "api_token", f"credential '{slot}' has no token value. {_FILL_IN_FIX}")

    def api_token_headers(self, slot: str) -> dict[str, str]:
        """
        Return ``{header name: header value}`` for the ``api_token`` credential
        of ``slot``. A ``query`` credential has no header and raises
        :class:`CredentialError` (use :meth:`api_token_auth`); this never
        returns an empty dict. Reads fresh.
        """
        data = self._api_token_data(slot)
        if _uses_query_auth(data):
            raise CredentialError(slot, "api_token", f"credential '{slot}' uses query auth; use api_token_auth()")
        header, value = data.get("http_header_name"), data.get("http_header_value")
        if not header or not value:
            raise CredentialError(slot, "api_token", f"credential '{slot}' has no token value. {_FILL_IN_FIX}")
        return {str(header): str(value)}

    def credential_param(self, slot: str, key: str, required: bool = True) -> str | None:
        """
        Return the extra parameter ``key`` of the credential for ``slot``
        (``credential_data.params``), or None when it is missing or empty and
        ``required`` is false. A required missing key raises
        :class:`CredentialError` (from ``credentials/.env`` the message names
        the variable too); a missing or placeholder slot raises
        :class:`CredentialMissing`. Messages never contain a value. Reads fresh.
        """
        entry = self.require_slot(slot)
        data = entry.get("credential_data")
        params = data.get("params") if isinstance(data, dict) else None
        value = params.get(key) if isinstance(params, dict) else None
        if value is None or value == "":
            if not required:
                return None
            message = f"credential '{slot}' has no parameter '{key}'. Add it under Advanced parameters."
            prefix = entry.get("env_prefix")
            if str(entry.get("id") or "").startswith("env:") and isinstance(prefix, str) and prefix:
                message += f" In credentials/.env set {prefix}PARAM_{key.upper()}."
            raise CredentialError(slot, "api_token", message)
        return str(value)

    def _api_token_data(self, slot: str) -> dict:
        """The delivered ``credential_data`` of the ``api_token`` credential for ``slot``."""
        entry = self.require_slot(slot)
        if entry.get("type") != _API_TOKEN_TYPE:
            raise CredentialError(
                slot, "api_token",
                f"credential '{slot}' is of type '{entry.get('type')}', not '{_API_TOKEN_TYPE}'.",
            )
        data = entry.get("credential_data")
        return data if isinstance(data, dict) else {}

    def agent_api_session(self, slot: str) -> Any:
        """
        Return an ``AgentApiSession`` (a ``requests.Session``) for the
        ``agent_api`` credential in ``slot``: ``Authorization: Bearer <token>``,
        plus the caller-identity header when an identity entry provides one,
        and ``.base_url`` / ``.spec_url`` from the credential. Needs
        ``requests`` installed.

        Raises :class:`CredentialMissing` like :meth:`require_slot`, and
        ``ValueError`` when the slot holds a credential of another type.
        """
        entries = self._load(slot)
        entry = self._require_slot_in(entries, slot)
        if entry.get("type") != _AGENT_API_TYPE:
            raise ValueError(
                f"The credential for slot '{slot}' is of type "
                f"'{entry.get('type')}', not '{_AGENT_API_TYPE}'."
            )

        data = entry.get("credential_data") or {}
        session = _get_agent_api_session_class()(
            base_url=str(data.get("base_url") or ""),
            spec_url=data.get("spec_url"),
        )
        session.set_credential_header("Authorization", f"Bearer {data.get('token') or ''}")

        identity = next((e for e in entries if e.get("type") == _OWNER_IDENTITY_TYPE), None)
        if identity is not None:
            identity_data = identity.get("credential_data") or {}
            header, token = identity_data.get("header"), identity_data.get("token")
            if header and token:
                session.set_credential_header(header, token)
        return session

    @classmethod
    def _find_slot_or_own(cls, entries: list[dict], slot: str) -> dict | None:
        """:meth:`_find_slot`, and for an own skill the agent's own slot (module
        note). An attached credential decides: one that is sealed, unavailable or
        not filled in is answered as such, never replaced by ``.env``."""
        root = _own_agent_root()
        own = _own_slot(root, slot) if root else None
        if root is None or own is None:
            return cls._find_slot(entries, slot)
        typed = [e for e in entries if isinstance(e, dict) and e.get("type") == own["type"]]
        matches = [cls._find_slot(typed, slot)]
        if not own.get("service_uri"):
            named = [e for e in typed if e.get("name") == own.get("name")]
            matches += sorted(named, key=lambda e: not _usable(e))
        found = [e for e in matches if e is not None]
        return next((e for e in found if _usable(e)), None) or (found[0] if found else None) \
            or _env_entry(root, own, slot) or cls._find_slot(entries, slot)

    @staticmethod
    def _find_slot(entries: list[dict], slot: str) -> dict | None:
        """The best entry for ``slot``: an available, filled one first, then an
        unavailable (token-less issued key) one, then a placeholder."""
        unavailable = None
        placeholder = None
        for cred in entries:
            if not isinstance(cred, dict):
                continue
            if cred.get("type") in _SYNTHETIC_TYPES:
                continue
            if cred.get("service_uri") != slot:
                continue
            if cred.get("is_placeholder") is True:
                if placeholder is None:
                    placeholder = cred
            elif cred.get("unavailable_reason"):
                if unavailable is None:
                    unavailable = cred
            else:
                return cred
        return unavailable or placeholder

    @classmethod
    def _require_slot_in(cls, entries: list[dict], slot: str) -> dict:
        entry = cls._find_slot_or_own(entries, slot)
        if entry is None:
            raise CredentialMissing(slot, "not_linked")
        if entry.get("is_placeholder") is True:
            raise CredentialMissing(slot, "not_configured")
        if entry.get("unavailable_reason"):
            raise CredentialMissing(slot, str(entry["unavailable_reason"]), entry.get("key_status"))
        return entry


class _PlatformUnavailable(Exception):
    """The token endpoint could not be used (internal; never raised to callers)."""


class _CinnaNotRunning(_PlatformUnavailable):
    """The token endpoint refused the connection: Cinna Desktop is not running (internal)."""


def _error_detail(error: "urllib.error.HTTPError") -> tuple[str | None, str | None]:
    """``(detail.code, detail.message)`` from an error response, each None when absent."""
    try:
        payload = json.loads(error.read().decode("utf-8"))
    except (OSError, ValueError):
        return None, None
    detail = payload.get("detail") if isinstance(payload, dict) else None
    if not isinstance(detail, dict):
        return None, None
    code, message = detail.get("code"), detail.get("message")
    return (
        code if isinstance(code, str) else None,
        message if isinstance(message, str) and message else None,
    )


# Singleton accessor — stateless (no caching), safe to import once.
credentials = _Credentials()
