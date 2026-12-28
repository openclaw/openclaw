#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.12"
# ///

import argparse
import atexit
import base64
import ctypes
import fcntl
import hashlib
import json
import os
import platform
import re
import secrets
import select
import signal
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request
from pathlib import Path


STATE_ROOT = Path(
    os.environ.get("TELEGRAM_E2E_STATE_DIR")
    # Stable across the skill rename: existing TDLib sessions live here.
    or (Path.home() / ".local/share/telegram-e2e-bot-to-bot")
).expanduser()
STATE_DIR = Path(
    os.environ.get("TELEGRAM_USER_DRIVER_STATE_DIR") or (STATE_ROOT / "user-driver")
).expanduser()
CONFIG_PATH = STATE_DIR / "config.local.json"
BOT_CREDENTIALS_PATH = STATE_ROOT / "credentials.local.json"
TDLIB_CACHE_SUBDIR = Path(".cache/openclaw/telegram-e2e-userbot/tdlib")
TDLIB_CACHE_ROOT = Path(
    os.environ.get("TELEGRAM_USER_DRIVER_TDLIB_CACHE_DIR")
    or (Path.home() / TDLIB_CACHE_SUBDIR)
).expanduser()

# Propagated across the subprocess boundary so the doctor can distinguish a
# stale credential archive from launcher, timeout, and unrelated TDLib failures.
CREDENTIAL_STATE_MISSING_GROUP = "credential_state_missing_group"


def remaining_request_timeout(deadline, cap=10):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise DriverError(
            "Timed out during Telegram credential readiness",
            tdlib_timed_out=True,
        )
    return min(cap, remaining)


class DriverError(RuntimeError):
    def __init__(
        self,
        message,
        *,
        diagnostic_code="",
        tdlib_code=None,
        tdlib_message="",
        tdlib_method="",
        tdlib_timed_out=False,
    ):
        super().__init__(message)
        self.diagnostic_code = diagnostic_code
        self.tdlib_code = tdlib_code
        self.tdlib_message = tdlib_message
        self.tdlib_method = tdlib_method
        self.tdlib_timed_out = tdlib_timed_out


class TdRequestError(DriverError):
    pass


# TDLib resends a flood-limited query for up to 60 seconds before it answers.
CREATION_TIMEOUT_SECONDS = 75


def creation_refused(error):
    """Whether Telegram's last answer refused a create request.

    TDLib may have resent the request after a lost answer without saying so, so
    cleanup must also look for the fixture before it reports that nothing was made.
    """
    if not isinstance(error, TdRequestError):
        return False
    if error.tdlib_code == 429:
        # TDLib also reports repeated 5xx answers and lost connections as 429, with its
        # own backoff (1, 2, 4 ... 64) as the delay. Only another delay is Telegram's.
        delay = re.search(r"retry after (\d+)$", error.tdlib_message)
        return bool(delay) and int(delay[1]) not in {1, 2, 4, 8, 16, 32, 64}
    # TDLib answers these 400s after Telegram has already accepted the creation.
    return error.tdlib_code in {400, 403} and not re.search(
        r"Invalid result received|RANDOM_ID_DUPLICATE", error.tdlib_message
    )


def chats_titled(request, title, on_evidence):
    """Find chats with this exact title.

    on_evidence runs as soon as a chat matches or cannot be read, so the caller can
    save that a later empty search no longer proves anything.
    """
    found = []
    for chat_id in request({"@type": "searchChatsOnServer", "query": title, "limit": 100})["chat_ids"]:
        try:
            chat = request({"@type": "getChat", "chat_id": chat_id})
        except DriverError:
            on_evidence()
            raise
        if chat.get("title") == title:
            on_evidence()
            found.append(chat)
    return found


def read_json(path):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return {}


def write_json_private(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.parent.chmod(stat.S_IRWXU)
    path.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n")
    path.chmod(stat.S_IRUSR | stat.S_IWUSR)


def env_or_config(env_name, config, key, default=""):
    value = os.environ.get(env_name)
    if value:
        return value
    value = config.get(key)
    if value is None:
        return default
    return str(value)


def load_config():
    # TDLib creates its database under the process umask; retained-lease recovery
    # refuses credential state that is readable beyond its owner.
    os.umask(0o077)
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    STATE_DIR.chmod(stat.S_IRWXU)
    config = read_json(CONFIG_PATH)
    bot_config = read_json(BOT_CREDENTIALS_PATH)
    if not valid_base64(config.get("databaseEncryptionKey", "")):
        config["databaseEncryptionKey"] = base64.b64encode(secrets.token_bytes(32)).decode()
        write_json_private(CONFIG_PATH, config)
    return config, bot_config


def valid_base64(value):
    if not isinstance(value, str) or not value:
        return False
    try:
        base64.b64decode(value.encode(), validate=True)
        return True
    except ValueError:
        return False


# TDLib 1.8.71: rich-message quotes need inputTextQuote.rich_texts. Older TDLib
# (e.g. 1.8.0) reports messageUnsupported for some
# current OpenClaw message types; keep the pin and hashes in one move.
TDLIB_PACKAGE_VERSION = "0.1008071.0"
TDLIB_PREBUILT = {
    ("darwin", "arm64"): (
        "darwin-arm64",
        "libtdjson.dylib",
        "bc11120e254e7827b9e1cd65fed41e1d826d9d7a5e1435798dcf0399f904737abd7123a9cd9aecb2dee94fe575ff17cfd3940e8b66269d28cb0cee556bf213e8",
    ),
    ("darwin", "x86_64"): (
        "darwin-x64",
        "libtdjson.dylib",
        "30a0f021826fb9713e0676a1eee84dc792dfe69f1dd419a2b0c865d3106ec26f3b0537ed47d0268659450aec1c68c3dc7548e3f3a5abc2f707fc57d217efb9d8",
    ),
    ("linux", "x86_64"): (
        "linux-x64-glibc",
        "libtdjson.so",
        "4aaa15aecab3c1c76e2b5f9d9833fa079d707e9e60cc774e5f2f04870d9e024b299bf2a28a6557c428b851cf6e1ea5e9d8171218f018baca05d3bbee21838e25",
    ),
    ("linux", "aarch64"): (
        "linux-arm64-glibc",
        "libtdjson.so",
        "b7d231c49b3098d787c857c34cac021175c0902be8b0869e7034f55a9c7468f00ea8890f549e7a3c850418700b804686b915141b256446aa43118a470dedc195",
    ),
}


def extract_prebuilt_archive(tar, destination):
    root = Path(destination).resolve()
    for member in tar.getmembers():
        target = (root / member.name).resolve()
        outside_root = target != root and root not in target.parents
        if outside_root or not (member.isfile() or member.isdir()):
            raise DriverError("TDLib package archive has an unsafe member")
    tar.extractall(destination)


def ensure_prebuilt_tdjson(*, download=True, read_only_cache=None):
    entry = TDLIB_PREBUILT.get((platform.system().lower(), platform.machine().lower()))
    if not entry:
        return None
    package, libname, sha512 = entry
    # Cache key matches the old bootstrap layout so bootstrapped machines reuse
    # their existing extraction.
    root = TDLIB_CACHE_ROOT if read_only_cache is None else read_only_cache
    cache_dir = root / sha512[:16]
    lib = cache_dir / "package" / libname
    if lib.exists():
        return lib
    if read_only_cache is not None or not download:
        return None
    url = (
        f"https://registry.npmjs.org/@prebuilt-tdlib/{package}"
        f"/-/{package}-{TDLIB_PACKAGE_VERSION}.tgz"
    )
    cache_dir.mkdir(parents=True, exist_ok=True)
    lock_path = cache_dir / ".install.lock"
    with lock_path.open("a+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if lib.exists():
            return lib
        with tempfile.NamedTemporaryFile(
            dir=cache_dir, suffix=".tgz", delete=False
        ) as handle:
            archive = Path(handle.name)
        try:
            with urllib.request.urlopen(url, timeout=120) as response:
                archive.write_bytes(response.read())
            digest = hashlib.sha512(archive.read_bytes()).hexdigest()
            if digest != sha512:
                raise DriverError(
                    f"libtdjson download checksum mismatch for {package}: got {digest}"
                )
            with tempfile.TemporaryDirectory(dir=cache_dir, prefix=".extract-") as temp:
                with tarfile.open(archive) as tar:
                    extract_prebuilt_archive(tar, temp)
                Path(temp, "package").replace(cache_dir / "package")
        finally:
            archive.unlink(missing_ok=True)
    if not lib.exists():
        raise DriverError(f"libtdjson missing from extracted {package} archive")
    return lib


def find_tdjson(config):
    host_cache = os.environ.get("TELEGRAM_USER_DRIVER_TDLIB_READ_CACHE_DIR")
    if not host_cache and (host_home := os.environ.get("TELEGRAM_USER_DRIVER_TDLIB_READ_HOME")):
        host_cache = Path(host_home) / TDLIB_CACHE_SUBDIR
    if host_cache and not os.environ.get("TELEGRAM_USER_DRIVER_TDLIB_PATH"):
        try:
            cached = ensure_prebuilt_tdjson(read_only_cache=Path(host_cache).expanduser())
        except PermissionError:
            # Confinement can hide the host cache while allowing the configured or private library.
            cached = None
        if cached:
            return cached
    explicit = env_or_config("TELEGRAM_USER_DRIVER_TDLIB_PATH", config, "tdlibPath")
    if explicit:
        path = Path(explicit).expanduser()
        if path.exists():
            return path
    prebuilt = ensure_prebuilt_tdjson()
    if prebuilt:
        return prebuilt
    candidates = [
        Path(path)
        for path in [
            "/opt/homebrew/lib/libtdjson.dylib",
            "/opt/homebrew/opt/tdlib/lib/libtdjson.dylib",
            "/usr/local/lib/libtdjson.dylib",
            "/usr/local/opt/tdlib/lib/libtdjson.dylib",
            "/usr/lib/libtdjson.so",
            "/usr/local/lib/libtdjson.so",
        ]
    ]
    for path in candidates:
        if path.exists():
            return path
    found = shutil.which("tdjson")
    if found:
        return Path(found)
    return None


def telegram_bot(token, method, payload=None, test_dc=False, *, files=None):
    try:
        content_type = "application/json"
        data = json.dumps(payload or {}).encode()
        if files:
            boundary = secrets.token_hex(16)
            parts = []
            for name, value in (payload or {}).items():
                value = value if isinstance(value, str) else json.dumps(value)
                parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode())
            for name, path in files.items():
                parts.extend([
                    f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"; filename="upload"\r\nContent-Type: application/octet-stream\r\n\r\n'.encode(),
                    Path(path).read_bytes(), b"\r\n",
                ])
            parts.append(f"--{boundary}--\r\n".encode())
            data = b"".join(parts)
            content_type = f"multipart/form-data; boundary={boundary}"
        request = urllib.request.Request(
            f"https://api.telegram.org/bot{token}/{'test/' if test_dc else ''}{method}",
            data=data,
            headers={"content-type": content_type},
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=15) as response:
            body = json.loads(response.read().decode())
    except (OSError, ValueError):
        raise DriverError(f"Telegram Bot API {method} request failed") from None
    if not body.get("ok"):
        raise DriverError((body.get("description") or f"{method} failed").replace(token, "<redacted>"))
    return body["result"]


def photo_file(path):
    photo_path = Path(path).expanduser().resolve()
    if not photo_path.is_file():
        raise DriverError(f"Photo file not found: {photo_path}")
    return photo_path


def resolve_sut(config, bot_config):
    username = env_or_config("TELEGRAM_USER_DRIVER_SUT_USERNAME", config, "sutUsername")
    user_id = env_or_config("TELEGRAM_USER_DRIVER_SUT_ID", config, "sutId")
    if username and user_id:
        return {"username": username.lstrip("@"), "id": int(user_id)}
    token = bot_config.get("sutBotToken")
    if token:
        me = telegram_bot(token, "getMe", test_dc=config.get("testDc") is True)
        return {"username": me.get("username", "").lstrip("@"), "id": int(me["id"])}
    if username:
        return {"username": username.lstrip("@"), "id": None}
    return {"username": "", "id": None}


def default_chat(config, bot_config):
    return (
        os.environ.get("TELEGRAM_USER_DRIVER_CHAT_ID")
        or os.environ.get("TELEGRAM_E2E_GROUP_ID")
        or os.environ.get("OPENCLAW_QA_TELEGRAM_GROUP_ID")
        or str(config.get("defaultChatId") or "")
        or str(bot_config.get("groupId") or "")
    )


class TdClient:
    def __init__(self, config, deadline_unix_ms=None):
        self.deadline_unix_ms = deadline_unix_ms
        self.proof_authority_file = os.environ.get("TELEGRAM_PROOF_AUTHORITY_FILE")
        self.proof_authority_invalid = False
        self.proof_clock_wall = time.time() * 1000
        self.proof_clock_monotonic = time.monotonic()
        self.deadline_monotonic = (
            time.monotonic() + (deadline_unix_ms / 1000 - time.time())
            if deadline_unix_ms is not None else None
        )
        if self.proof_authority_file:
            # Applies to every credentialed proof client, including status/auth
            # before the recorder exists. Arm before creating native threads.
            try:
                parent_pid = int(os.environ.get("TELEGRAM_PROOF_PARENT_PID", ""))
            except ValueError:
                raise DriverError("Missing trusted proof owner.") from None
            if sys.platform != "linux" or parent_pid <= 1:
                raise DriverError("Trusted proof ownership requires a Linux controller.")
            if ctypes.CDLL(None, use_errno=True).prctl(1, signal.SIGKILL, 0, 0, 0) != 0:
                raise DriverError("Unable to arm proof parent-death cleanup.")
            if os.getppid() != parent_pid:
                raise DriverError("Trusted proof owner is no longer active.")
            self.assert_proof_authority()
        lib_path = find_tdjson(config)
        if not lib_path:
            raise DriverError(
                "Missing libtdjson and no pinned prebuilt exists for "
                f"{platform.system()}/{platform.machine()}. Install TDLib "
                "(e.g. brew install tdlib) or set TELEGRAM_USER_DRIVER_TDLIB_PATH."
            )
        self.lib_path = lib_path
        self.lib = ctypes.CDLL(str(lib_path))
        self.lib.td_execute.argtypes = [ctypes.c_char_p]
        self.lib.td_execute.restype = ctypes.c_char_p
        self.lib.td_json_client_create.restype = ctypes.c_void_p
        self.lib.td_json_client_send.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        self.lib.td_json_client_receive.argtypes = [ctypes.c_void_p, ctypes.c_double]
        self.lib.td_json_client_receive.restype = ctypes.c_char_p
        self.lib.td_json_client_execute.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        self.lib.td_json_client_execute.restype = ctypes.c_char_p
        self.lib.td_json_client_destroy.argtypes = [ctypes.c_void_p]
        self.lib.td_execute(json.dumps({"@type": "setLogStream", "log_stream": {"@type": "logStreamEmpty"}}).encode())
        self.lib.td_execute(json.dumps({"@type": "setLogVerbosityLevel", "new_verbosity_level": 0}).encode())
        self.client = self.lib.td_json_client_create()
        self.extra = 0
        self.startup_phase = None
        self.connection_state = "unknown"
        self.users = {}
        self.updates = []
        atexit.register(self.destroy)

    def execute(self, payload):
        raw = self.lib.td_json_client_execute(self.client, json.dumps(payload).encode())
        return json.loads(raw.decode()) if raw else None

    def assert_proof_authority(self):
        authority_file = getattr(self, "proof_authority_file", None)
        if authority_file:
            # Only the trusted controller can refresh this private atomic file.
            # Check at the native-send boundary, before any queued action escapes.
            try:
                deadline = int(Path(authority_file).read_text())
                now = max(time.time() * 1000, self.proof_clock_wall +
                          (time.monotonic() - self.proof_clock_monotonic) * 1000)
                if getattr(self, "proof_authority_invalid", False) or now >= deadline:
                    raise ValueError("expired")
            except (OSError, ValueError):
                self.proof_authority_invalid = True
                raise DriverError("Trusted review authority expired.") from None

    def send(self, payload):
        self.assert_proof_authority()
        # Check at the native send boundary, before a resumed process can emit
        # a queued action. Background TDLib transport traffic is not an action.
        if self.deadline_unix_ms is not None and (
            time.time() * 1000 >= self.deadline_unix_ms
            or time.monotonic() >= self.deadline_monotonic
        ):
            raise DriverError("Trusted proof action deadline expired.")
        self.extra += 1
        extra = str(self.extra)
        payload = dict(payload)
        payload["@extra"] = extra
        self.lib.td_json_client_send(self.client, json.dumps(payload).encode())
        return extra

    def receive(self, timeout=1.0):
        raw = self.lib.td_json_client_receive(self.client, ctypes.c_double(timeout))
        if not raw:
            return None
        item = json.loads(raw.decode())
        if item.get("@type") == "updateConnectionState":
            state = (item.get("state") or {}).get("@type")
            self.connection_state = state if state in (
                "connectionStateWaitingForNetwork", "connectionStateConnectingToProxy",
                "connectionStateConnecting", "connectionStateUpdating", "connectionStateReady",
            ) else "unknown"
        if item.get("@type") == "updateUser":
            user = item.get("user") or {}
            self.users[int(user["id"])] = user
        return item

    def destroy(self):
        if not self.client:
            return
        client = self.client
        self.client = None
        self.lib.td_json_client_destroy(client)

    def startup_diagnostic(self, **fields):
        if getattr(self, "startup_phase", None):
            # Only fixed phases/methods/classifications, never request or response payloads.
            # The adapter retains the last 4096 stderr bytes, not an unbounded update log.
            print(json.dumps({"type": "startup", "phase": self.startup_phase, **fields},
                             separators=(",", ":")), file=sys.stderr, flush=True)

    def set_startup_phase(self, phase):
        self.startup_phase = phase
        self.startup_diagnostic()

    def request(self, payload, timeout=20):
        started = time.monotonic()
        def diagnose(outcome):
            if payload["@type"] in ("getChat", "loadChats"):
                self.startup_diagnostic(
                    method=payload["@type"], outcome=outcome,
                    elapsedMs=round((time.monotonic() - started) * 1000),
                    connectionState=getattr(self, "connection_state", "unknown"),
                )
        extra = self.send(payload)
        deadline = time.time() + timeout
        while time.time() < deadline:
            item = self.receive(1)
            if not item:
                continue
            if item.get("@extra") == extra:
                if item.get("@type") == "error":
                    message = item.get("message") or "TDLib error"
                    diagnose(
                        "chat-not-found" if payload["@type"] == "getChat"
                        and item.get("code") == 400 and message == "Chat not found"
                        else "error"
                    )
                    raise TdRequestError(
                        f"{payload['@type']} failed ({item.get('code')}): {message}",
                        tdlib_code=item.get("code"),
                        tdlib_message=message,
                        tdlib_method=payload["@type"],
                    )
                diagnose("ok")
                return item
            self.updates.append(item)
        diagnose("timeout")
        raise DriverError(
            f"Timed out waiting for {payload['@type']}",
            tdlib_method=payload["@type"],
            tdlib_timed_out=True,
        )

    def next_update(self, timeout=1.0):
        if self.updates:
            return self.updates.pop(0)
        return self.receive(timeout)


class UserDriver:
    def __init__(self, config, bot_config, deadline_unix_ms=None):
        self.config = config
        self.bot_config = bot_config
        self.client = TdClient(config) if deadline_unix_ms is None else TdClient(config, deadline_unix_ms)
        self.auth_state = None
        self.printed_qr_link = ""

    def td_params(self):
        api_id = env_or_config("TELEGRAM_USER_DRIVER_API_ID", self.config, "apiId")
        api_hash = env_or_config("TELEGRAM_USER_DRIVER_API_HASH", self.config, "apiHash")
        if not api_id or not api_hash:
            raise DriverError("Missing Telegram API app credentials. Run configure or set TELEGRAM_USER_DRIVER_API_ID/API_HASH.")
        params = {
            "use_test_dc": self.config.get("testDc") is True,
            "database_directory": str(STATE_DIR / "db"),
            "files_directory": str(STATE_DIR / "files"),
            "use_file_database": True,
            "use_chat_info_database": True,
            "use_message_database": True,
            "use_secret_chats": False,
            "api_id": int(api_id),
            "api_hash": api_hash,
            "system_language_code": "en",
            "device_model": "OpenClaw Telegram User Driver",
            "system_version": sys.platform,
            "application_version": "1",
            "enable_storage_optimizer": True,
            "ignore_file_names": False,
        }
        return {
            "@type": "setTdlibParameters",
            "parameters": {"@type": "tdlibParameters", **params},
        }

    def td_params_current(self):
        payload = self.td_params()
        params = dict(payload["parameters"])
        params.pop("@type", None)
        # TDLib >= 1.8.6 dropped authorizationStateWaitEncryptionKey and takes the
        # key here instead. `bytes` fields are base64 in the JSON interface, and
        # the stored key is already base64, so pass it through unchanged: that
        # decodes to the same 32 bytes a 1.8.0-era database was created with.
        # Re-encoding it would silently derive a different key.
        return {
            "@type": "setTdlibParameters",
            "database_encryption_key": self.encryption_key(),
            **params,
        }

    def encryption_key(self):
        return env_or_config(
            "TELEGRAM_USER_DRIVER_DB_ENCRYPTION_KEY",
            self.config,
            "databaseEncryptionKey",
        )

    def encryption_key_for_current_tdlib(self):
        return base64.b64encode(self.encryption_key().encode()).decode()

    def authorize(self, args=None, need_ready=True):
        args = args or argparse.Namespace()
        self.client.execute({"@type": "setLogStream", "log_stream": {"@type": "logStreamEmpty"}})
        self.client.execute({"@type": "setLogVerbosityLevel", "new_verbosity_level": 1})
        self.client.send({"@type": "getOption", "name": "version"})
        retried_current_params = False
        retried_current_encryption_key = False
        deadline = time.time() + getattr(args, "timeout_ms", 120000) / 1000
        while time.time() < deadline:
            item = self.client.receive(1)
            if not item:
                continue
            if item.get("@type") == "updateAuthorizationState":
                self.auth_state = item["authorization_state"]
                state = self.auth_state["@type"]
                if state == "authorizationStateWaitTdlibParameters":
                    self.client.send(self.td_params())
                elif state == "authorizationStateWaitEncryptionKey":
                    self.client.send(
                        {
                            "@type": "checkDatabaseEncryptionKey",
                            "encryption_key": self.encryption_key(),
                        }
                    )
                elif state == "authorizationStateWaitPhoneNumber":
                    if getattr(args, "phone", ""):
                        self.client.send(
                            {
                                "@type": "setAuthenticationPhoneNumber",
                                "phone_number": args.phone,
                                "settings": None,
                            }
                        )
                    elif getattr(args, "qr", False):
                        self.client.send({"@type": "requestQrCodeAuthentication", "other_user_ids": []})
                    elif need_ready:
                        raise DriverError("Not logged in. Run: user-driver.py login --qr")
                    else:
                        return False
                elif state == "authorizationStateWaitOtherDeviceConfirmation":
                    self.show_qr_link(self.auth_state["link"])
                elif state == "authorizationStateWaitCode":
                    code = getattr(args, "code", "") or prompt_secret("Telegram login code: ")
                    self.client.send({"@type": "checkAuthenticationCode", "code": code})
                elif state == "authorizationStateWaitPassword":
                    password = getattr(args, "password", "") or prompt_secret("Telegram 2FA password: ")
                    self.client.send({"@type": "checkAuthenticationPassword", "password": password})
                elif state == "authorizationStateWaitRegistration":
                    first_name = getattr(args, "first_name", "").strip()
                    if not first_name:
                        raise DriverError(
                            "New Telegram Test Server users require login --first-name."
                        )
                    self.client.send(
                        {
                            "@type": "registerUser",
                            "first_name": first_name,
                            "last_name": getattr(args, "last_name", "").strip(),
                        }
                    )
                elif state == "authorizationStateReady":
                    return True
                elif state in {"authorizationStateClosing", "authorizationStateClosed", "authorizationStateLoggingOut"}:
                    raise DriverError(f"TDLib auth state is {state}")
            elif item.get("@type") == "error":
                message = item.get("message") or "TDLib error"
                if not retried_current_params and "Valid api_id must be provided" in message:
                    retried_current_params = True
                    self.client.send(
                        {
                            "@type": "setDatabaseEncryptionKey",
                            "new_encryption_key": self.encryption_key_for_current_tdlib(),
                        }
                    )
                    self.client.send(self.td_params_current())
                    continue
                if not retried_current_encryption_key and "Wrong database encryption key" in message:
                    retried_current_encryption_key = True
                    # Retry with the key as stored rather than re-encoded; see
                    # td_params_current for why double-encoding derives a
                    # different key and cannot open an existing database.
                    self.client.send(self.td_params_current())
                    continue
                if retried_current_params and "Initialization parameters are needed" in message:
                    continue
                raise DriverError(message)
        raise DriverError("Timed out waiting for Telegram authorization")

    def show_qr_link(self, link):
        if link == self.printed_qr_link:
            return
        self.printed_qr_link = link
        print("\nScan this with Telegram > Settings > Devices > Link Desktop Device\n")
        qrencode = shutil.which("qrencode")
        if qrencode:
            subprocess.run([qrencode, "-t", "UTF8", link], check=False)
        print(link)
        print("")

    def load_credential_chat(self, chat_id, deadline, *, page_timeout):
        for chat_list_type in ("chatListMain", "chatListArchive"):
            while True:
                try:
                    self.client.request(
                        {
                            "@type": "loadChats",
                            "chat_list": {"@type": chat_list_type},
                            "limit": 100,
                        },
                        timeout=remaining_request_timeout(deadline, page_timeout),
                    )
                except DriverError as load_error:
                    if load_error.tdlib_method == "loadChats" and load_error.tdlib_code == 404:
                        break
                    raise
                try:
                    return self.client.request(
                        {"@type": "getChat", "chat_id": chat_id},
                        timeout=remaining_request_timeout(deadline),
                    )["id"]
                except DriverError as chat_error:
                    if not (
                        chat_error.tdlib_method == "getChat"
                        and chat_error.tdlib_code == 400
                        and chat_error.tdlib_message == "Chat not found"
                    ):
                        raise
        raise DriverError(
            f"Chat {chat_id} is absent after exhausting the cold-restored TDLib chat lists. Disable and republish the pooled credential.",
            diagnostic_code=CREDENTIAL_STATE_MISSING_GROUP,
        )

    def resolve_chat(self, chat, *, credential_deadline=None, page_timeout=10):
        chat = chat or default_chat(self.config, self.bot_config)
        if not chat:
            raise DriverError("Missing chat. Pass --chat or configure defaultChatId. Run `user-driver.py chats --json` to list chats visible to the tester account.")
        if chat.startswith("https://t.me/+") or chat.startswith("tg://join") or "joinchat" in chat:
            return self.client.request({"@type": "joinChatByInviteLink", "invite_link": chat})["id"]
        if chat.startswith("@"):
            return self.client.request({"@type": "searchPublicChat", "username": chat[1:]})["id"]
        if chat.startswith("https://t.me/") and "/" not in chat.removeprefix("https://t.me/"):
            return self.client.request({"@type": "searchPublicChat", "username": chat.removeprefix("https://t.me/")})["id"]
        try:
            timeout = (
                remaining_request_timeout(credential_deadline)
                if credential_deadline is not None
                else 10
            )
            return self.client.request(
                {"@type": "getChat", "chat_id": int(chat)}, timeout=timeout
            )["id"]
        except DriverError as error:
            if not (
                error.tdlib_method == "getChat"
                and error.tdlib_code == 400
                and error.tdlib_message == "Chat not found"
            ):
                raise
            chat_id = int(chat)
            if credential_deadline is not None:
                return self.load_credential_chat(chat_id, credential_deadline, page_timeout=page_timeout)
            try:
                self.client.request(
                    {
                        "@type": "loadChats",
                        "chat_list": {"@type": "chatListMain"},
                        "limit": 100,
                    },
                    timeout=30,
                )
            except DriverError as refresh_error:
                if not (
                    isinstance(refresh_error, TdRequestError)
                    and refresh_error.tdlib_method == "loadChats"
                    and refresh_error.tdlib_code == 404
                ):
                    raise
            try:
                return self.client.request(
                    {"@type": "getChat", "chat_id": chat_id}, timeout=10
                )["id"]
            except DriverError as refreshed_error:
                raise DriverError(
                    f"Chat not found for tester account: {chat}. Add the QA user to the group, or configure the TDLib chat id from `user-driver.py chats --json`."
                ) from error

    def check_group_write_access(self, chat_id, tester_id):
        def fail(reason):
            raise DriverError(
                f"Telegram QA tester group access failed: {reason}. "
                "Ask the credential pool owner to repair tester membership or text permissions; no message was sent."
            )

        try:
            chat = self.client.request({"@type": "getChat", "chat_id": chat_id})
            chat_type = chat.get("type") or {}
            kind = chat_type.get("@type")
            if kind == "chatTypePrivate":
                return False
            if kind not in ("chatTypeBasicGroup", "chatTypeSupergroup") or chat_type.get("is_channel") is True:
                fail("selected chat is not a test group")
            member = self.client.request({
                "@type": "getChatMember", "chat_id": chat_id,
                "member_id": {"@type": "messageSenderUser", "user_id": tester_id},
            })
            status = member.get("status") or {}
            member_kind = status.get("@type")
            if member_kind not in ("chatMemberStatusCreator", "chatMemberStatusAdministrator", "chatMemberStatusMember", "chatMemberStatusRestricted"):
                fail("tester is not an active member")
            if member_kind in ("chatMemberStatusCreator", "chatMemberStatusRestricted") and status.get("is_member") is not True:
                fail("tester is not an active member")
            if kind == "chatTypeBasicGroup":
                group = self.client.request({"@type": "getBasicGroup", "basic_group_id": chat_type["basic_group_id"]})
                if group.get("is_active") is not True:
                    fail("test group is inactive")
            if member_kind in ("chatMemberStatusCreator", "chatMemberStatusAdministrator"):
                return True
            if member_kind == "chatMemberStatusRestricted" and (status.get("permissions") or {}).get("can_send_basic_messages") is not True:
                fail("tester text permission is restricted")
            if (chat.get("permissions") or {}).get("can_send_basic_messages") is True:
                return True
            # TDLib 1.8.67+ exempts qualifying boosters from default group restrictions.
            if kind == "chatTypeSupergroup":
                info = self.client.request({"@type": "getSupergroupFullInfo", "supergroup_id": chat_type["supergroup_id"]})
                required = info.get("unrestrict_boost_count")
                count = info.get("my_boost_count")
                if type(required) is int and required > 0 and type(count) is int and count >= required:
                    return True
            fail("default group text permission is unavailable or denied")
        except DriverError as error:
            if str(error).startswith("Telegram QA tester group access failed:"):
                raise
            fail("TDLib could not verify tester access")

    def formatted_text(self, text):
        sut = resolve_sut(self.config, self.bot_config)
        username = sut.get("username") or ""
        if not username:
            return {"@type": "formattedText", "text": text, "entities": []}
        entities = []
        occupied = []
        command_pattern = re.compile(
            rf"(?<!\S)/[A-Za-z0-9_]+@{re.escape(username)}\b", re.IGNORECASE
        )
        for match in command_pattern.finditer(text):
            occupied.append((match.start(), match.end()))
            entities.append(self.text_entity(text, match.start(), match.end(), "textEntityTypeBotCommand"))
        mention_pattern = re.compile(rf"@{re.escape(username)}\b", re.IGNORECASE)
        for match in mention_pattern.finditer(text):
            if any(start <= match.start() < end for start, end in occupied):
                continue
            entities.append(self.text_entity(text, match.start(), match.end(), "textEntityTypeMention"))
        entities.sort(key=lambda entity: entity["offset"])
        return {"@type": "formattedText", "text": text, "entities": entities}

    def text_entity(self, text, start, end, entity_type):
        utf16_offset = len(text[:start].encode("utf-16-le")) // 2
        utf16_length = len(text[start:end].encode("utf-16-le")) // 2
        return {
            "@type": "textEntity",
            "offset": utf16_offset,
            "length": utf16_length,
            "type": {"@type": entity_type},
        }

    def text_content(self, text):
        return {
            "@type": "inputMessageText",
            "text": self.formatted_text(text),
            "disable_web_page_preview": False,
            "clear_draft": True,
        }

    def photo_content(self, path, caption=""):
        photo_path = photo_file(path)
        return {
            "@type": "inputMessagePhoto",
            "photo": {
                "@type": "inputPhoto",
                "photo": {"@type": "inputFileLocal", "path": str(photo_path)},
                "thumbnail": None,
                "video": None,
                "added_sticker_file_ids": [],
                "width": 0,
                "height": 0,
            },
            "caption": self.formatted_text(caption),
            "show_caption_above_media": False,
            "self_destruct_type": None,
            "has_spoiler": False,
        }

    def message_target(self, chat_id, reply_to, thread_id, forum_topic_id, quote=None):
        if thread_id and forum_topic_id is not None:
            raise DriverError("Choose a message thread or a forum topic, not both.")
        if forum_topic_id is not None and int(forum_topic_id) < 1:
            raise DriverError("Forum topic id must be positive.")
        topic = {"@type": "messageTopicForum", "forum_topic_id": int(forum_topic_id)} if forum_topic_id is not None else ({"@type": "messageTopicThread", "message_thread_id": int(thread_id)} if thread_id else None)
        input_quote = self.input_text_quote(*quote) if quote else None
        return {"chat_id": chat_id, "topic_id": topic, "reply_to": {"@type": "inputMessageReplyToMessage", "message_id": int(reply_to), "quote": input_quote, "checklist_task_id": 0, "poll_option_id": ""} if reply_to else None}

    @staticmethod
    def input_text_quote(text, position, bold, rich):
        """A manual partial quote. Telegram rejects one whose bold spans differ from the
        source; a rich-message source takes the selection as rich_texts (TDLib 1.8.71+)."""
        bold = sorted(bold)
        if not rich:
            # Python indices in, TDLib UTF-16 units out.
            entities = [UserDriver.text_entity(None, text, offset, offset + length, "textEntityTypeBold") for offset, length in bold]
            return {"@type": "inputTextQuote", "text": {"@type": "formattedText", "text": text, "entities": entities}, "position": int(position)}
        parts, cursor = [], 0
        for offset, length in bold:
            if offset > cursor:
                parts.append({"@type": "richTextPlain", "text": text[cursor:offset]})
            parts.append({"@type": "richTextBold", "text": {"@type": "richTextPlain", "text": text[offset:offset + length]}})
            cursor = offset + length
        if cursor < len(text):
            parts.append({"@type": "richTextPlain", "text": text[cursor:]})
        return {"@type": "inputTextQuote", "text": {"@type": "formattedText", "text": "", "entities": []}, "rich_texts": [{"@type": "richTexts", "texts": parts}], "position": int(position)}

    def send_text(self, chat_id, text, reply_to=None, thread_id=0, forum_topic_id=None, quote=None):
        return self.settle_sent_message(
            self.client.request(
                {
                    "@type": "sendMessage",
                    **self.message_target(chat_id, reply_to, thread_id, forum_topic_id, quote),
                    "options": {
                        "@type": "messageSendOptions",
                        "disable_notification": True,
                        "from_background": False,
                        "scheduling_state": None,
                    },
                    "reply_markup": None,
                    "input_message_content": self.text_content(text),
                },
                timeout=30,
            )
        )

    def send_photos(self, chat_id, paths, caption="", reply_to=None, thread_id=0, forum_topic_id=None):
        contents = [
            self.photo_content(path, caption if index == 0 else "")
            for index, path in enumerate(paths)
        ]
        payload = {
            **self.message_target(chat_id, reply_to, thread_id, forum_topic_id),
            "options": {
                "@type": "messageSendOptions",
                "disable_notification": True,
                "from_background": False,
                "scheduling_state": None,
            },
        }
        if len(contents) == 1:
            response = self.client.request(
                {"@type": "sendMessage", "reply_markup": None, "input_message_content": contents[0], **payload},
                timeout=30,
            )
            return [self.settle_sent_message(response)]
        response = self.client.request(
            {"@type": "sendMessageAlbum", "input_message_contents": contents, **payload},
            timeout=60,
        )
        return [self.settle_sent_message(message) for message in response.get("messages", [])]

    def post_forward_sources(self, text, photo_path):
        photo = photo_file(photo_path)
        me = self.client.request({"@type": "getMe"})
        token = self.bot_config["sutBotToken"]
        test_dc = self.config.get("testDc") is True
        telegram_bot(token, "sendMessage", {
            "chat_id": me["id"], "text": text, "disable_notification": True,
        }, test_dc=test_dc)
        telegram_bot(token, "sendPhoto", {
            "chat_id": me["id"], "disable_notification": True,
        }, test_dc=test_dc, files={"photo": photo})

    def forward_messages(self, chat_id, from_chat_id, message_ids):
        response = self.client.request(
            {
                "@type": "forwardMessages",
                "chat_id": chat_id,
                "topic_id": None,
                "from_chat_id": from_chat_id,
                "message_ids": message_ids,
                "options": {
                    "@type": "messageSendOptions",
                    "disable_notification": True,
                    "from_background": False,
                    "scheduling_state": None,
                },
                "send_copy": False,
                "remove_caption": False,
            },
            timeout=30,
        )
        messages = response.get("messages") or []
        if len(messages) != len(message_ids) or any(message is None for message in messages):
            raise DriverError("Telegram did not return every forwarded message")
        settled = [self.settle_sent_message(message) for message in messages]
        if any(not message.get("forward_info") for message in settled):
            raise DriverError("Telegram attached no forward origin; the burst cannot exercise the SUT forward lane")
        return settled

    def settle_sent_message(self, message, timeout=30):
        if not message.get("sending_state"):
            return message
        pending_id = message["id"]
        deadline = time.time() + timeout
        deferred = []
        while time.time() < deadline:
            item = self.client.next_update(1)
            if not item:
                continue
            if item.get("@type") == "updateMessageSendSucceeded" and item.get("old_message_id") == pending_id:
                self.client.updates = deferred + self.client.updates
                return item["message"]
            if item.get("@type") == "updateMessageSendFailed" and item.get("old_message_id") == pending_id:
                self.client.updates = deferred + self.client.updates
                error = item.get("error") or {}
                raise DriverError(item.get("error_message") or error.get("message") or "Telegram message send failed")
            deferred.append(item)
        self.client.updates = deferred + self.client.updates
        raise DriverError("Timed out waiting for Telegram message send confirmation")

    def wait_for_message(self, chat_id, args, after_message_id=0):
        sut = resolve_sut(self.config, self.bot_config)
        expect = args.expect or []
        from_bot = (args.from_bot or sut["username"] or "").lstrip("@")
        from_bot_id = int(from_bot) if from_bot.isdigit() else sut["id"]
        from_bot_username = "" if from_bot.isdigit() else from_bot
        deadline = time.time() + args.timeout_ms / 1000
        observed = []
        while time.time() < deadline:
            item = self.client.next_update(1)
            if not item or item.get("@type") != "updateNewMessage":
                continue
            message = item["message"]
            if int(message.get("chat_id", 0)) != int(chat_id):
                continue
            normalized = normalize_message(message, self.client.users)
            observed.append(normalized)
            if int(normalized["messageId"]) <= int(after_message_id):
                continue
            if getattr(args, "thread_id", None) and str(normalized.get("threadId") or "") != str(args.thread_id):
                continue
            if from_bot_id and int(normalized.get("senderId") or 0) != int(from_bot_id):
                continue
            if not from_bot_id and from_bot_username and normalized["senderUsername"].lower() != from_bot_username.lower():
                continue
            if args.reply_to and str(normalized.get("replyToMessageId") or "") != str(args.reply_to):
                continue
            if any(entry not in normalized["text"] for entry in expect):
                continue
            return normalized, observed
        return None, observed


def prompt_secret(label):
    if not sys.stdin.isatty():
        raise DriverError(f"{label.strip()} required; rerun with explicit flag in an interactive terminal.")
    import getpass

    return getpass.getpass(label)


def normalize_message(message, users=None):
    users = users or {}
    sender = message.get("sender_id") or {}
    sender_id = sender.get("user_id") or sender.get("chat_id")
    sender_user = users.get(int(sender_id or 0), {}) if sender_id else {}
    content = message.get("content") or {}
    reply_to_message_id = message.get("reply_to_message_id") or (message.get("reply_to") or {}).get("message_id")
    return {
        "messageId": message.get("id"),
        "chatId": message.get("chat_id"),
        "senderId": sender_id,
        "senderUsername": sender_user.get("username") or "",
        "date": message.get("date"),
        "replyToMessageId": reply_to_message_id,
        "threadId": message.get("message_thread_id"),
        **message_content(content),
        "raw": message,
    }


def apply_template(text, sut):
    run = f"USER-E2E-{int(time.time())}"
    username = sut.get("username", "")
    return text.replace("{run}", run).replace("{sut}", username), run


def print_result(payload, as_json=False, output=""):
    if output:
        output_path = Path(output).expanduser()
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n")
    print(json.dumps(payload, indent=2, sort_keys=True))


def command_configure(args):
    config, _ = load_config()
    changed = False
    for arg_name, key in [
        ("api_id", "apiId"),
        ("api_hash", "apiHash"),
        ("tdlib_path", "tdlibPath"),
        ("chat", "defaultChatId"),
        ("sut_username", "sutUsername"),
        ("sut_id", "sutId"),
    ]:
        value = getattr(args, arg_name)
        if value:
            config[key] = int(value) if key in {"apiId", "sutId"} else value
            changed = True
    if not changed:
        raise DriverError("No config values passed.")
    write_json_private(CONFIG_PATH, config)
    print(f"Wrote {CONFIG_PATH}")


def command_doctor(args):
    config = read_json(CONFIG_PATH)
    bot_config = read_json(BOT_CREDENTIALS_PATH)
    lib_path = find_tdjson(config)
    tdjson_loads = False
    tdjson_error = ""
    if lib_path:
        try:
            ctypes.CDLL(str(lib_path))
            tdjson_loads = True
        except OSError as error:
            tdjson_error = str(error)
    checks = {
        "configPath": str(CONFIG_PATH),
        "tdjson": str(lib_path) if lib_path else "",
        "tdjsonLoads": tdjson_loads,
        "tdjsonError": tdjson_error,
        "hasApiId": bool(env_or_config("TELEGRAM_USER_DRIVER_API_ID", config, "apiId")),
        "hasApiHash": bool(env_or_config("TELEGRAM_USER_DRIVER_API_HASH", config, "apiHash")),
        "hasDefaultChat": bool(default_chat(config, bot_config)),
        "hasSutIdentity": bool(resolve_sut(config, bot_config).get("username")),
        "hasTesterIdentity": bool(config.get("testerUserId")),
        "testDc": config.get("testDc") is True,
        "testerUsername": config.get("testerUsername", ""),
        "hasQrencode": bool(shutil.which("qrencode")),
    }
    checks["ok"] = bool(
        checks["tdjsonLoads"]
        and checks["hasApiId"]
        and checks["hasApiHash"]
        and checks["hasDefaultChat"]
        and checks["hasSutIdentity"]
    )
    if checks["ok"]:
        checks["next"] = "run status --json"
    elif not checks["tdjsonLoads"]:
        checks["next"] = "install TDLib or set TELEGRAM_USER_DRIVER_TDLIB_PATH"
    else:
        checks["next"] = "run run-mock-sut-user-e2e.mjs; it lease-restores the session"
    print_result(checks, args.json, getattr(args, "output", ""))
    if not checks["ok"]:
        sys.exit(1)


def command_login(args):
    config, bot_config = load_config()
    driver = UserDriver(config, bot_config)
    driver.authorize(args)
    me = driver.client.request({"@type": "getMe"})
    save_tester_identity(config, me)
    print_result({"ok": True, "user": public_user(me)}, args.json, getattr(args, "output", ""))


def command_status(args):
    config, bot_config = load_config()
    driver = UserDriver(config, bot_config)
    deadline = time.monotonic() + args.timeout_ms / 1000
    ready = driver.authorize(argparse.Namespace(timeout_ms=args.timeout_ms), need_ready=False)
    if not ready:
        print_result({"ok": False, "authorized": False, "next": "login --qr"}, args.json, getattr(args, "output", ""))
        sys.exit(1)
    me = driver.client.request(
        {"@type": "getMe"}, timeout=remaining_request_timeout(deadline)
    )
    version = driver.client.request(
        {"@type": "getOption", "name": "version"},
        timeout=remaining_request_timeout(deadline),
    )
    group_write_access = None
    if args.check_chat:
        group_write_access = driver.check_group_write_access(driver.resolve_chat(args.check_chat), me["id"])
    chat_id = (
        driver.resolve_chat(args.require_chat, credential_deadline=deadline)
        if args.require_chat
        else None
    )
    save_tester_identity(config, me)
    print_result(
        {
            "ok": True,
            "authorized": True,
            "testDc": config.get("testDc") is True,
            "tdlibVersion": version.get("value", ""),
            "testerGroupWriteAccess": group_write_access,
            "user": public_user(me),
            **({"chatId": chat_id} if chat_id is not None else {}),
        },
        args.json,
        getattr(args, "output", ""),
    )


def group_identity(driver):
    if driver.config.get("testDc") is not True:
        raise DriverError("Test group setup requires Telegram's Test Server.")
    me = driver.client.request({"@type": "getMe"})
    if str(me["id"]) != str(driver.config.get("testerUserId")):
        raise DriverError("Test group setup requires the leased QA user.")
    sut = resolve_sut(driver.config, driver.bot_config)
    return {"testerUserId": str(me["id"]), "sutBotId": str(sut["id"]), "sutUsername": sut["username"]}


def prepare_owned_group(driver, manifest_path, chat_id=None):
    identity = group_identity(driver)
    if manifest_path.exists():
        raise DriverError("This lease already has a group setup record; reconcile it before another creation.")
    if chat_id is not None:
        chat = driver.client.request({"@type": "getChat", "chat_id": int(chat_id)})
        if chat["type"]["@type"] not in {"chatTypeBasicGroup", "chatTypeSupergroup"} or chat["type"].get("is_channel"):
            raise DriverError("Membership repair requires the selected group, not a private chat or channel.")
        before = driver.client.request({"@type": "getChatMember", "chat_id": int(chat_id), "member_id": {"@type": "messageSenderUser", "user_id": int(identity["sutBotId"])}})
        status = before["status"]["@type"]
        if status in {"chatMemberStatusMember", "chatMemberStatusAdministrator", "chatMemberStatusCreator"}:
            return {"ok": True, **identity, "groupId": str(chat_id), "status": "existing"}
        if status != "chatMemberStatusLeft":
            raise DriverError("Membership repair will not change an existing ban or restriction.")
        record = {**identity, "groupId": str(chat_id), "status": "adding-member", "previousMembership": before, "chatType": chat["type"]}
        write_json_private(manifest_path, record)
        try:
            added = driver.client.request({"@type": "addChatMember", "chat_id": int(chat_id), "user_id": int(identity["sutBotId"]), "forward_limit": 0})
        except TdRequestError:
            record["status"] = "membership-add-failed"
            write_json_private(manifest_path, record)
            raise
        if added["failed_to_add_members"]:
            record.update(status="membership-add-failed", addition=added)
            write_json_private(manifest_path, record)
            raise DriverError("The leased QA user could not add the SUT to the selected group.")
        record.update(status="membership-added", addition=added)
        write_json_private(manifest_path, record)
        return {"ok": True, **record}
    bot_chat = driver.client.request({"@type": "searchPublicChat", "username": identity["sutUsername"]})
    if bot_chat["type"] != {"@type": "chatTypePrivate", "user_id": int(identity["sutBotId"])}:
        raise DriverError("Test group bot lookup does not match the lease.")
    record = {**identity, "status": "creating", "title": f"OpenClaw QA {secrets.token_hex(8)}"}
    write_json_private(manifest_path, record)
    try:
        # The pinned TDLib (1.8.67+) returns CreatedBasicGroupChat, not Chat.
        created = driver.client.request({
            "@type": "createNewBasicGroupChat", "user_ids": [int(identity["sutBotId"])],
            "title": record["title"], "message_auto_delete_time": 0,
        }, timeout=CREATION_TIMEOUT_SECONDS)
    except DriverError as error:
        record["creationError"] = str(error)
        if creation_refused(error):
            record["status"] = "create-refused"
        write_json_private(manifest_path, record)
        raise
    record.update(status="created", groupId=str(created["chat_id"]), creation=created)
    # Persist the returned identity before any further check can fail.
    write_json_private(manifest_path, record)
    return {"ok": True, **record}


def cleanup_owned_group(driver, manifest_path):
    record = read_json(manifest_path)
    if not record:
        return {"ok": True, "status": "not-created"}
    identity = group_identity(driver)
    if any(record[key] != identity[key] for key in ("testerUserId", "sutBotId")):
        raise DriverError("Test group cleanup record belongs to a different lease identity.")
    if record["status"] == "create-refused":
        def keep_unconfirmed():
            record["status"] = "create-unconfirmed"
            write_json_private(manifest_path, record)

        if not chats_titled(driver.client.request, record["title"], keep_unconfirmed):
            record["status"] = "create-failed"
            write_json_private(manifest_path, record)
    if record["status"] in {"create-failed", "deleted", "membership-add-failed", "membership-removed"}:
        return {"ok": True, **record}
    if record["status"] == "membership-added":
        token = driver.bot_config["sutBotToken"]
        bot = telegram_bot(token, "getMe", test_dc=True)
        if str(bot["id"]) != identity["sutBotId"]:
            raise DriverError("Membership cleanup bot identity does not match the lease.")
        removed = telegram_bot(token, "leaveChat", {"chat_id": record["groupId"]}, test_dc=True)
        if removed is not True:
            raise DriverError("The SUT did not confirm leaving its temporary membership.")
        record.update(status="membership-removed", removal=removed)
        write_json_private(manifest_path, record)
        return {"ok": True, **record}
    if record["status"] != "created":
        raise DriverError(
            "Test group creation is unconfirmed; preserve the lease for reconciliation."
            + creation_error_suffix(record)
        )
    chat = driver.client.request({"@type": "getChat", "chat_id": int(record["groupId"])})
    if chat["type"]["@type"] != "chatTypeBasicGroup" or not chat["can_be_deleted_for_all_users"]:
        raise DriverError("The leased QA user cannot delete its test group for all members.")
    deleted = driver.client.request({"@type": "deleteChat", "chat_id": int(record["groupId"])})
    record.update(status="deleted", deletion=deleted)
    write_json_private(manifest_path, record)
    return {"ok": True, **record}


# Run-owned forums are created by the Convex-leased QA user on Telegram's Test
# Server, or by an operator's own account for private production proof. Each
# command family refuses the other environment.
def forum_manifest(test_server):
    return STATE_DIR / ("owned-test-forum.json" if test_server else "owned-private-forum.json")


def forum_identity(driver, test_server):
    if (driver.config.get("testDc") is True) is not test_server:
        raise DriverError(
            "Run-owned forum setup requires Telegram's Test Server."
            if test_server
            else "Private production forum setup requires Telegram production."
        )
    me = driver.client.request({"@type": "getMe"})
    if str(me["id"]) != str(driver.config.get("testerUserId")):
        raise DriverError("Forum setup requires the leased QA user.")
    sut = resolve_sut(driver.config, driver.bot_config)
    if not sut["id"] or not sut["username"]:
        raise DriverError("Forum setup requires the SUT bot identity.")
    return {
        "testerUserId": str(me["id"]),
        "sutBotId": str(sut["id"]),
        "sutUsername": sut["username"],
    }


def creation_error_suffix(record):
    return f" Creation failed with: {record['creationError']}" if record.get("creationError") else ""


def public_forum_record(record):
    keys = ("ok", "status", "groupId", "forumTopicId", "title", "topicTitle", "creationError")
    if record.get("creationUncertain"):
        keys += ("testerUserId", "createdAt", "error", "deletion", "deletionReadback")
    return {key: record[key] for key in keys if key in record}


def prepare_forum(driver, manifest_path, test_server):
    identity = forum_identity(driver, test_server)
    if manifest_path.exists():
        raise DriverError(
            "This lease already has a forum record; clean it before another creation."
        )
    record = {
        **identity,
        "status": "creating",
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "title": f"OpenClaw {'QA forum' if test_server else 'private QA'} {secrets.token_hex(6)}",
        "topicTitle": f"{'Topic' if test_server else 'Identity'} proof {secrets.token_hex(4)}",
    }
    write_json_private(manifest_path, record)
    try:
        basic = driver.client.request(
            {
                "@type": "createNewBasicGroupChat",
                "user_ids": [],
                "title": record["title"],
                "message_auto_delete_time": 0,
            },
            timeout=CREATION_TIMEOUT_SECONDS,
        )
        record.update(status="basic-group-created", basicGroupId=str(basic["chat_id"]))
        write_json_private(manifest_path, record)
        upgraded = driver.client.request(
            {
                "@type": "upgradeBasicGroupChatToSupergroupChat",
                "chat_id": int(record["basicGroupId"]),
            },
            timeout=CREATION_TIMEOUT_SECONDS,
        )
        if (
            upgraded["type"].get("@type") != "chatTypeSupergroup"
            or upgraded["type"].get("is_channel") is True
        ):
            raise DriverError("Telegram did not upgrade the private fixture to a supergroup.")
        record.update(
            status="supergroup-created",
            groupId=str(upgraded["id"]),
            supergroupId=str(upgraded["type"]["supergroup_id"]),
        )
        write_json_private(manifest_path, record)
        driver.client.request(
            {
                "@type": "setChatMemberStatus",
                "chat_id": int(record["groupId"]),
                "member_id": {
                    "@type": "messageSenderUser",
                    "user_id": int(identity["sutBotId"]),
                },
                "status": {
                    "@type": "chatMemberStatusMember",
                    "member_until_date": 0,
                },
            }
        )
        record["status"] = "bot-added"
        write_json_private(manifest_path, record)
        driver.client.request(
            {
                "@type": "toggleSupergroupIsForum",
                "supergroup_id": int(record["supergroupId"]),
                "is_forum": True,
                "has_forum_tabs": True,
            }
        )
        record["status"] = "forum-enabled"
        write_json_private(manifest_path, record)
        topic = driver.client.request(
            {
                "@type": "createForumTopic",
                "chat_id": int(record["groupId"]),
                "name": record["topicTitle"],
                "is_name_implicit": False,
                "icon": {
                    "@type": "forumTopicIcon",
                    "color": 0x6FB9F0,
                    "custom_emoji_id": 0,
                },
            },
            timeout=CREATION_TIMEOUT_SECONDS,
        )
        record.update(status="topic-created", forumTopicId=int(topic["forum_topic_id"]))
        write_json_private(manifest_path, record)
        if not test_server:
            # Private production participants join through this one-use link.
            invite = driver.client.request(
                {
                    "@type": "createChatInviteLink",
                    "chat_id": int(record["groupId"]),
                    "name": "OpenClaw private qualification",
                    "expiration_date": 0,
                    "member_limit": 1,
                    "creates_join_request": False,
                }
            )
            record["inviteLink"] = invite["invite_link"]
        record.update(status="ready", ok=True)
        write_json_private(manifest_path, record)
        return public_forum_record(record)
    except (DriverError, KeyError, TypeError, ValueError) as error:
        record.update(status="setup-failed", creationError=str(error))
        if not record.get("basicGroupId") and creation_refused(error):
            record["creationRejected"] = True
        write_json_private(manifest_path, record)
        raise


def verify_forum_deletion(driver, manifest_path, record):
    try:
        group_id = int(record.get("groupId") or record["basicGroupId"])
        remaining = driver.client.request({
            "@type": "searchChatsOnServer", "query": record["title"], "limit": 100,
        })
        if group_id in remaining["chat_ids"]:
            chat_type = record["deletionChatType"]
            if chat_type["@type"] == "chatTypeBasicGroup":
                group = driver.client.request({
                    "@type": "getBasicGroup", "basic_group_id": chat_type["basic_group_id"],
                })
                deleted = group.get("is_active") is False
            else:
                group = driver.client.request({
                    "@type": "getSupergroup", "supergroup_id": chat_type["supergroup_id"],
                })
                deleted = group["status"]["@type"] in {
                    "chatMemberStatusLeft", "chatMemberStatusBanned",
                }
            if not deleted:
                raise DriverError("Deleted forum is still active in the deletion read-back.")
        record.pop("error", None)
        record.update(status="deleted", ok=True, deletionReadback=True)
    except (DriverError, KeyError, TypeError, ValueError) as error:
        record.update(ok=False, error=str(error))
    write_json_private(manifest_path, record)
    return public_forum_record(record)


def cleanup_forum(driver, manifest_path, test_server):
    record = read_json(manifest_path)
    if not record:
        return {"ok": True, "status": "not-created"}
    identity = forum_identity(driver, test_server)
    if any(record.get(key) != identity[key] for key in ("testerUserId", "sutBotId")):
        raise DriverError("Forum cleanup record belongs to a different identity.")
    if record.get("status") in {"deleted", "not-created"}:
        return public_forum_record(record)
    if record.get("status") == "deletion-pending-verification":
        return verify_forum_deletion(driver, manifest_path, record)
    group_id = record.get("groupId") or record.get("basicGroupId")
    reconciled = not group_id or record.get("creationUncertain") is True
    if not group_id:
        record["creationUncertain"] = True
        write_json_private(manifest_path, record)
        def keep_uncertain():
            record.pop("creationRejected", None)
            write_json_private(manifest_path, record)

        # A create timeout says nothing about whether Telegram committed it.
        # Search the leased user's server chats, then require exact ownership.
        try:
            exact = chats_titled(driver.client.request, record["title"], keep_uncertain)
            if not exact and record.get("creationRejected"):
                record.pop("creationUncertain")
                record.pop("error", None)
                record.update(status="not-created", ok=True)
                write_json_private(manifest_path, record)
                return public_forum_record(record)
            if len(exact) != 1:
                raise DriverError(
                    "Creation remains uncertain: exact-title search did not find one chat."
                    + creation_error_suffix(record)
                )
            group_id = exact[0]["id"]
            record["groupId"] = str(group_id)
            write_json_private(manifest_path, record)
        except (DriverError, KeyError, TypeError, ValueError) as error:
            record.update(status="uncertain-creation", ok=False, error=str(error))
            write_json_private(manifest_path, record)
            return public_forum_record(record)
    chat = driver.client.request({"@type": "getChat", "chat_id": int(group_id)})
    membership = driver.client.request(
        {
            "@type": "getChatMember",
            "chat_id": int(group_id),
            "member_id": {
                "@type": "messageSenderUser",
                "user_id": int(identity["testerUserId"]),
            },
        }
    )
    if (
        chat["type"].get("@type") not in {"chatTypeBasicGroup", "chatTypeSupergroup"}
        or chat["type"].get("is_channel") is True
        or membership["status"].get("@type") != "chatMemberStatusCreator"
    ):
        raise DriverError("The leased QA user cannot delete the forum for all members.")
    # The can_be_deleted projection can lag immediately after creation. The
    # creator-owned delete is authoritative; retry only its observed propagation error.
    for attempt in range(5):
        try:
            deletion = driver.client.request(
                {"@type": "deleteChat", "chat_id": int(group_id)}
            )
            break
        except TdRequestError as error:
            if "The chat can't be deleted" not in str(error) or attempt == 4:
                raise
            time.sleep(1)
    if reconciled:
        record.update(
            status="deletion-pending-verification",
            deletion=deletion,
            deletionChatType=chat["type"],
            ok=False,
        )
        record.pop("inviteLink", None)
        write_json_private(manifest_path, record)
        return verify_forum_deletion(driver, manifest_path, record)
    record.pop("inviteLink", None)
    record.pop("error", None)
    record.update(status="deleted", deletion=deletion, ok=True)
    write_json_private(manifest_path, record)
    return public_forum_record(record)


def set_bot_threaded_mode(driver, identity, enabled):
    botfather = driver.client.request({"@type": "searchPublicChat", "username": "BotFather"})
    app = driver.client.request({
        "@type": "getMainWebApp", "chat_id": botfather["id"],
        "bot_user_id": botfather["type"]["user_id"], "start_parameter": "",
        "parameters": {
            "@type": "webAppOpenParameters", "theme": None, "application_name": "android",
            "mode": {"@type": "webAppOpenModeFullSize"},
        },
    })
    url = app["url"] if isinstance(app["url"], str) else app["url"]["url"]
    url_path = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", dir=os.environ.get("TMPDIR"), prefix="botfather-", delete=False) as handle:
            url_path = Path(handle.name)
            handle.write(url)
        result = subprocess.run(
            ["node", str(Path(__file__).with_name("botfather-threaded-mode.mjs")),
             str(url_path), identity["sutUsername"], "on" if enabled else "off"],
            capture_output=True, text=True,
        )
        if result.returncode != 0:
            # The helper's own line carries no page text or URL; other output might.
            reason = next((line for line in reversed(result.stderr.splitlines())
                           if line.startswith("BotFather ")), "")
            raise DriverError(reason or "BotFather Threaded Mode action failed.")
        state = json.loads(result.stdout)
        if state.get("after") is not enabled:
            raise DriverError("BotFather Threaded Mode was not confirmed.")
        return state
    except ValueError:
        raise DriverError("BotFather Threaded Mode action failed.") from None
    finally:
        if url_path is not None:
            url_path.unlink(missing_ok=True)


def public_dm_topic_record(record):
    return {key: record[key] for key in (
        "ok", "status", "chatId", "forumTopicId", "topicTitle", "threadedMode",
        "creationRejected", "creationError",
    ) if key in record}


def resolve_dm_topic_chat(driver, identity):
    chat_id = driver.resolve_chat(f"@{identity['sutUsername']}")
    if str(chat_id) != identity["sutBotId"]:
        raise DriverError("DM topic target is not the leased SUT.")
    # Refresh native bot capabilities after the Mini App changed them outside TDLib.
    driver.client.request({"@type": "getUserFullInfo", "user_id": int(identity["sutBotId"])})
    return chat_id


def prepare_dm_topic(driver, manifest_path):
    identity = forum_identity(driver, True)
    if manifest_path.exists():
        raise DriverError("This lease already has a DM topic record; clean it before another creation.")
    record = {**identity, "status": "enabling", "topicTitle": f"OpenClaw QA DM {secrets.token_hex(6)}"}
    write_json_private(manifest_path, record)
    record["threadedMode"] = set_bot_threaded_mode(driver, identity, True)
    chat_id = resolve_dm_topic_chat(driver, identity)
    record.update(chatId=str(chat_id), status="creating-topic")
    write_json_private(manifest_path, record)
    try:
        topic = driver.client.request({
            "@type": "createForumTopic", "chat_id": chat_id, "name": record["topicTitle"],
            "is_name_implicit": False,
            "icon": {"@type": "forumTopicIcon", "color": 0x6FB9F0, "custom_emoji_id": 0},
        }, timeout=CREATION_TIMEOUT_SECONDS)
    except DriverError as error:
        record["creationError"] = str(error)
        if creation_refused(error):
            if error.tdlib_code == 400:
                record.update(status="creation-rejected", creationRejected=True)
            else:
                record["creationRefused"] = True
        write_json_private(manifest_path, record)
        raise
    record.update(ok=True, status="ready", forumTopicId=int(topic["forum_topic_id"]))
    write_json_private(manifest_path, record)
    return public_dm_topic_record(record)


def cleanup_dm_topic(driver, manifest_path):
    record = read_json(manifest_path)
    if not record:
        return {"ok": True, "status": "not-created"}
    identity = forum_identity(driver, True)
    if any(record.get(key) != identity[key] for key in ("testerUserId", "sutBotId")):
        raise DriverError("DM topic cleanup record belongs to a different identity.")
    if record.get("status") == "restored":
        return public_dm_topic_record(record)
    resuming = record.get("status") in {"restoring", "mode-disabled"}
    record.update(ok=False, status="restoring")
    write_json_private(manifest_path, record)
    try:
        if record.get("chatId") and not record.get("topicDeleted") and not record.get("creationRejected"):
            if resuming:
                # A previous cleanup can have disabled topics before its deletion was confirmed.
                record["threadedMode"] = set_bot_threaded_mode(driver, identity, True)
                write_json_private(manifest_path, record)
            if str(resolve_dm_topic_chat(driver, identity)) != record["chatId"]:
                raise DriverError("DM topic target changed during cleanup.")
            topic_id = record.get("forumTopicId")
            if topic_id is None:
                listed = driver.client.request({
                    "@type": "getForumTopics", "chat_id": int(record["chatId"]),
                    "query": record["topicTitle"], "offset_date": 0, "offset_message_id": 0,
                    "offset_forum_topic_id": 0, "limit": 100,
                })
                matches = [topic["info"] for topic in listed["topics"]
                           if topic["info"]["name"] == record["topicTitle"]]
                if matches:
                    # A later empty search must not release a topic that was found.
                    record.pop("creationRefused", None)
                    if len(matches) == 1:
                        topic_id = record["forumTopicId"] = int(matches[0]["forum_topic_id"])
                    write_json_private(manifest_path, record)
                if topic_id is None and not record.get("creationRefused"):
                    raise DriverError(
                        "DM topic creation remains uncertain." + creation_error_suffix(record)
                    )
            if topic_id is None:
                record["creationRejected"] = True
            else:
                driver.client.request({
                    "@type": "deleteForumTopic", "chat_id": int(record["chatId"]),
                    "forum_topic_id": int(topic_id),
                })
                record["topicDeleted"] = True
            write_json_private(manifest_path, record)
    finally:
        # BotFather's server-side switch is authoritative; getMe can lag on the Test Server.
        record["threadedMode"] = set_bot_threaded_mode(driver, identity, False)
        record.update(ok=False, status="mode-disabled")
        write_json_private(manifest_path, record)
    record.update(ok=True, status="restored")
    write_json_private(manifest_path, record)
    return public_dm_topic_record(record)


def command_dm_topic(args):
    if not os.environ.get("TELEGRAM_USER_DRIVER_STATE_DIR"):
        raise DriverError("DM topic commands require runner-owned leased credential state.")
    manifest = STATE_DIR / "owned-test-dm-topic.json"
    if args.command == "cleanup-dm-topic" and not manifest.exists():
        print_result({"ok": True, "status": "not-created"}, args.json, args.output)
        return
    config, bot_config = load_config()
    driver = UserDriver(config, bot_config)
    if not driver.authorize(args, need_ready=False):
        raise DriverError("The leased QA user is not authorized.")
    result = (prepare_dm_topic(driver, manifest) if args.command == "prepare-dm-topic"
              else cleanup_dm_topic(driver, manifest))
    print_result(result, args.json, args.output)


def command_forum(args):
    if not os.environ.get("TELEGRAM_USER_DRIVER_STATE_DIR"):
        raise DriverError("Forum commands require runner-owned leased credential state.")
    test_server = args.command in {"prepare-forum", "cleanup-forum"}
    manifest = forum_manifest(test_server)
    if args.command.startswith("cleanup-") and not manifest.exists():
        print_result({"ok": True, "status": "not-created"}, args.json, args.output)
        return
    config, bot_config = load_config()
    driver = UserDriver(config, bot_config)
    if not driver.authorize(args, need_ready=False):
        raise DriverError("The leased QA user is not authorized.")
    result = (
        prepare_forum(driver, manifest, test_server)
        if args.command.startswith("prepare-")
        else cleanup_forum(driver, manifest, test_server)
    )
    print_result(result, args.json, args.output)


def command_test_group(args):
    if not os.environ.get("TELEGRAM_USER_DRIVER_STATE_DIR"):
        raise DriverError("Test group commands require runner-owned leased credential state.")
    manifest = STATE_DIR / "owned-test-group.json"
    if args.command == "cleanup-group" and not manifest.exists():
        print_result({"ok": True, "status": "not-created"}, args.json, args.output)
        return
    config, bot_config = load_config()
    if config.get("testDc") is not True:
        raise DriverError("Test group commands require Telegram's Test Server.")
    driver = UserDriver(config, bot_config)
    if not driver.authorize(args, need_ready=False):
        raise DriverError("The leased QA user is not authorized.")
    result = prepare_owned_group(driver, manifest, args.chat or None) if args.command == "prepare-group" else cleanup_owned_group(driver, manifest)
    print_result(result, args.json, args.output)


def command_confirm_qr(args):
    config, bot_config = load_config()
    driver = UserDriver(config, bot_config)
    driver.authorize(argparse.Namespace(timeout_ms=args.timeout_ms))
    result = driver.client.request({"@type": "confirmQrCodeAuthentication", "link": args.link}, timeout=30)
    print_result(
        {
            "ok": True,
            "session": {
                "id": result.get("id"),
                "isCurrent": result.get("is_current"),
                "isPasswordPending": result.get("is_password_pending"),
                "applicationName": result.get("application_name"),
                "deviceModel": result.get("device_model"),
                "platform": result.get("platform"),
                "systemVersion": result.get("system_version"),
            },
        },
        args.json,
        getattr(args, "output", ""),
    )


def public_user(user):
    return {
        "id": user.get("id"),
        "firstName": user.get("first_name"),
        "lastName": user.get("last_name"),
        "username": user.get("username"),
        "isBot": user.get("type", {}).get("@type") == "userTypeBot",
    }


def save_tester_identity(config, user):
    config["testerUserId"] = user.get("id")
    config["testerUsername"] = user.get("username") or ""
    config["testerFirstName"] = user.get("first_name") or ""
    config["testerLastName"] = user.get("last_name") or ""
    write_json_private(CONFIG_PATH, config)


def command_resolve_chat(args):
    config, bot_config = load_config()
    driver = UserDriver(config, bot_config)
    if not driver.authorize(args, need_ready=False):
        raise DriverError("The leased QA user is not authorized.")
    group_identity(driver)
    chat_id = driver.resolve_chat(args.chat)
    chat = driver.client.request({"@type": "getChat", "chat_id": chat_id})
    group = driver.client.request({"@type": "getSupergroup", "supergroup_id": chat["type"]["supergroup_id"]}) if chat["type"]["@type"] == "chatTypeSupergroup" else None
    print_result({"ok": True, "chatId": str(chat_id), "type": chat["type"], "isForum": group["is_forum"] if group else False}, args.json, args.output)


def command_send(args):
    config, bot_config = load_config()
    driver = UserDriver(config, bot_config)
    driver.authorize(argparse.Namespace(timeout_ms=args.timeout_ms))
    chat_id = driver.resolve_chat(args.chat)
    if args.photo:
        sent = driver.send_photos(chat_id, args.photo, args.caption, args.reply_to, args.thread_id, args.forum_topic_id)
        print_result(
            {
                "ok": True,
                "sent": [normalize_message(message) for message in sent],
                "sentMessageIds": [message.get("id") for message in sent],
            },
            args.json,
            getattr(args, "output", ""),
        )
        return
    text, _run = apply_template(args.text, resolve_sut(config, bot_config))
    sent = driver.send_text(chat_id, text, args.reply_to, args.thread_id, args.forum_topic_id)
    print_result({"ok": True, "sent": normalize_message(sent)}, args.json, getattr(args, "output", ""))


def command_wait(args):
    config, bot_config = load_config()
    driver = UserDriver(config, bot_config)
    driver.authorize(argparse.Namespace(timeout_ms=args.timeout_ms))
    chat_id = driver.resolve_chat(args.chat)
    message, observed = driver.wait_for_message(chat_id, args, args.after_message_id)
    print_result(
        {
            "ok": bool(message),
            "message": message,
            "observedCount": len(observed),
            "observed": [] if message else observed[-10:],
        },
        args.json,
        getattr(args, "output", ""),
    )
    if not message:
        sys.exit(1)


def command_probe(args):
    config, bot_config = load_config()
    driver = UserDriver(config, bot_config)
    driver.authorize(argparse.Namespace(timeout_ms=args.timeout_ms))
    sut = resolve_sut(config, bot_config)
    chat_id = driver.resolve_chat(args.chat)
    if args.photo:
        caption, run = apply_template(args.caption, sut)
        sent_messages = driver.send_photos(chat_id, args.photo, caption, args.reply_to, args.thread_id)
        sent = sent_messages[0]
    else:
        text, run = apply_template(args.text, sut)
        sent_messages = [driver.send_text(chat_id, text, args.reply_to)]
        sent = sent_messages[0]
    wait_args = argparse.Namespace(
        expect=args.expect,
        from_bot=args.from_bot,
        reply_to=sent["id"] if args.require_reply else None,
        thread_id=args.thread_id,
        timeout_ms=args.timeout_ms,
    )
    message, observed = driver.wait_for_message(chat_id, wait_args, sent["id"])
    result = {
        "ok": bool(message),
        "chatId": chat_id,
        "run": run,
        "sent": normalize_message(sent),
        "sentMessages": [normalize_message(message) for message in sent_messages],
        "reply": message,
        "observedCount": len(observed),
        "observed": [] if message else observed[-10:],
    }
    print_result(result, args.json, getattr(args, "output", ""))
    if not message:
        sys.exit(1)


def command_transcript(args):
    config, bot_config = load_config()
    driver = UserDriver(config, bot_config)
    driver.authorize(argparse.Namespace(timeout_ms=args.timeout_ms))
    chat_id = driver.resolve_chat(args.chat)
    history = driver.client.request(
        {
            "@type": "getChatHistory",
            "chat_id": chat_id,
            "from_message_id": 0,
            "offset": 0,
            "limit": args.limit,
            "only_local": False,
        }
    )
    messages = [normalize_message(message) for message in history.get("messages", [])]
    print_result({"ok": True, "chatId": chat_id, "messages": messages}, args.json, getattr(args, "output", ""))


def command_chats(args):
    config, bot_config = load_config()
    driver = UserDriver(config, bot_config)
    driver.authorize(argparse.Namespace(timeout_ms=args.timeout_ms))
    chats = driver.client.request(
        {"@type": "getChats", "chat_list": {"@type": "chatListMain"}, "limit": args.limit},
        timeout=20,
    )
    seen = set()
    rows = []
    for chat_id in chats.get("chat_ids", []):
        chat = driver.client.request({"@type": "getChat", "chat_id": chat_id}, timeout=10)
        rows.append(public_chat(chat, "main"))
        seen.add(int(chat["id"]))
    configured = default_chat(config, bot_config)
    if configured and configured.lstrip("-").isdigit():
        try:
            chat = driver.client.request({"@type": "getChat", "chat_id": int(configured)}, timeout=10)
            if int(chat["id"]) not in seen:
                rows.append(public_chat(chat, "configured"))
        except DriverError:
            pass
    print_result({"ok": True, "configuredChat": configured, "chats": rows}, args.json, getattr(args, "output", ""))


def serve_message(message, users):
    normalized = normalize_message(message, users)
    message_id = normalized.get("messageId")
    return {
        "messageId": message_id,
        "botApiMessageId": message_id >> 20 if isinstance(message_id, int) else None,
        "chatId": normalized.get("chatId"),
        "senderId": normalized.get("senderId"),
        "senderUsername": normalized.get("senderUsername"),
        "replyToMessageId": normalized.get("replyToMessageId"),
        "threadId": normalized.get("threadId"),
        "forumTopicId": (message.get("topic_id") or {}).get("forum_topic_id"),
        "timestamp": int(message.get("date") or 0) * 1000,
        "contentType": normalized["contentType"],
        "text": normalized["text"],
        "entities": normalized["entities"],
        "richMessage": normalized["richMessage"],
    }


def update_chat_id(update):
    message = update.get("message")
    if isinstance(message, dict) and "chat_id" in message:
        return message["chat_id"]
    return update.get("chat_id")


def serve_update(update, client, known_messages):
    update_type = update.get("@type")
    if update_type == "updateNewMessage":
        message = update.get("message") or {}
        normalized = serve_message(message, client.users)
        kind = "message"
    elif update_type == "updateMessageContent":
        known = known_messages.get((update["chat_id"], update["message_id"]))
        if not known:
            return None
        normalized = {**known, **message_content(update.get("new_content") or {})}
        kind = "edit"
    else:
        return None
    key = (normalized["chatId"], normalized["messageId"])
    rich_message = normalized["richMessage"]
    if rich_message is not None and not rich_message["is_full"]:
        # Serve exposes complete snapshots, unlike the raw recorder. request()
        # queues intervening updates; publish this result before draining them.
        rich_message = client.request({
            "@type": "getFullRichMessage", "chat_id": key[0], "message_id": key[1],
        })
        if rich_message.get("@type") != "richMessage" or rich_message.get("is_full") is not True:
            raise DriverError("getFullRichMessage did not return a complete rich message")
        normalized = {**normalized, **message_content({
            "@type": "messageRichMessage", "message": rich_message,
        })}
    known_messages[key] = normalized
    return {"kind": kind, **normalized}


def rich_text(value):
    if not isinstance(value, dict):
        return ""
    kind = value.get("@type", "")
    if kind == "richTextPlain":
        return value.get("text", "")
    if kind == "richTextCustomEmoji":
        return value.get("alternative_text", "")
    if kind == "richTextMathematicalExpression":
        return value.get("expression", "")
    if kind == "richTexts":
        return "".join(rich_text(item) for item in value.get("texts") or [])
    return rich_text(value.get("text"))


def rich_message_text(value):
    if not isinstance(value, dict):
        return ""
    parts = []

    def visit(node):
        if isinstance(node, list):
            for item in node:
                visit(item)
            return
        if not isinstance(node, dict):
            return
        if str(node.get("@type", "")).startswith("richText"):
            text = rich_text(node)
            if text:
                parts.append(text)
            return
        for child in node.values():
            visit(child)

    visit(value.get("blocks") or [])
    return "\n".join(parts)


def message_content(content):
    if content.get("@type") == "messageRichMessage":
        message = content["message"]
        return {
            "contentType": "messageRichMessage", "text": rich_message_text(message),
            "entities": [], "richMessage": message,
        }
    key = "text" if content.get("@type") == "messageText" else "caption"
    formatted = content.get(key)
    if isinstance(formatted, dict) and isinstance(formatted.get("text"), str):
        return {"contentType": content.get("@type"), "text": formatted["text"], "entities": formatted["entities"], "richMessage": None}
    return {"contentType": content.get("@type"), "text": "", "entities": [], "richMessage": None}


def write_ndjson(payload):
    print(json.dumps(payload, separators=(",", ":")), flush=True)


def command_serve(args):
    startup_deadline = time.monotonic() + args.timeout_ms / 1000
    config, bot_config = load_config()
    driver = UserDriver(config, bot_config)
    driver.client.set_startup_phase("authorize")
    driver.authorize(argparse.Namespace(timeout_ms=args.timeout_ms))
    driver.client.set_startup_phase("selected-chat")
    chat_id = driver.resolve_chat(args.chat)
    driver.client.set_startup_phase("identity")
    tester = driver.client.request({"@type": "getMe"})
    driver.client.set_startup_phase("selected-chat-access")
    driver.check_group_write_access(chat_id, tester["id"])
    selected_chats = {chat_id}
    for target in getattr(args, "observe_chat", []):
        driver.client.set_startup_phase("observer-chat")
        try:
            selected = driver.resolve_chat(target, credential_deadline=startup_deadline, page_timeout=30)
        except DriverError as error:
            if error.diagnostic_code != CREDENTIAL_STATE_MISSING_GROUP:
                raise
            raise DriverError(
                "Observer chat missing after exhausting main and archived chats. "
                "Ask the QA pool owner to verify the forum ID and tester membership."
            ) from error
        driver.client.set_startup_phase("observer-chat-access")
        driver.check_group_write_access(selected, tester["id"])
        selected_chats.add(selected)
    driver.client.set_startup_phase(None)
    write_ndjson(
        {
            "type": "ready",
            "chatId": chat_id,
            "user": public_user(tester),
        }
    )
    known_messages = {}
    while True:
        update = driver.client.next_update(timeout=0.1)
        if update and update_chat_id(update) in selected_chats:
            event = serve_update(update, driver.client, known_messages)
            if event:
                write_ndjson({"type": "update", "update": event})
        readable, _, _ = select.select([sys.stdin], [], [], 0)
        if not readable:
            continue
        line = sys.stdin.readline()
        if not line:
            return
        request_id = None
        try:
            request = json.loads(line)
            request_id = request.get("id")
            if not isinstance(request_id, str) or not request_id:
                raise DriverError("serve command requires a string id")
            method = request.get("method")
            if method == "cleanup-private-forum":
                result = cleanup_forum(driver, forum_manifest(False), False)
                write_ndjson({"type": "response", "id": request_id, "result": result})
                continue
            if method != "send":
                raise DriverError("serve command method must be send")
            text = request.get("text")
            if not isinstance(text, str) or not text:
                raise DriverError("serve send command requires text")
            reply_to = request.get("replyToMessageId")
            target = driver.resolve_chat(request["chatId"]) if "chatId" in request else chat_id
            if target not in selected_chats:
                driver.check_group_write_access(target, tester["id"])
                selected_chats.add(target)
            topic = request.get("forumTopicId")
            if topic is not None and (type(topic) is not int or topic <= 0):
                raise DriverError("serve forumTopicId must be a positive integer")
            sent = driver.send_text(target, text, reply_to=reply_to, forum_topic_id=topic)
            normalized = serve_message(sent, driver.client.users)
            known_messages[(normalized["chatId"], normalized["messageId"])] = normalized
            write_ndjson({"type": "response", "id": request_id, "result": normalized})
        except (DriverError, ValueError, TypeError) as error:
            write_ndjson(
                {
                    "type": "response",
                    "id": request_id,
                    "error": str(error),
                }
            )


def public_chat(chat, source):
    return {
        "id": chat.get("id"),
        "title": chat.get("title"),
        "type": (chat.get("type") or {}).get("@type"),
        "unreadCount": chat.get("unread_count"),
        "source": source,
    }


def add_common(parser):
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--output", default="")
    parser.add_argument("--timeout-ms", type=int, default=120000)


def main():
    parser = argparse.ArgumentParser(description="Telegram real-user E2E driver backed by TDLib.")
    sub = parser.add_subparsers(dest="command", required=True)

    def command_parser(name, func, common=True):
        command = sub.add_parser(name)
        if common:
            add_common(command)
        command.set_defaults(func=func)
        return command

    configure = command_parser("configure", command_configure, common=False)
    configure.add_argument("--api-id")
    configure.add_argument("--api-hash")
    configure.add_argument("--tdlib-path")
    configure.add_argument("--chat")
    configure.add_argument("--sut-username")
    configure.add_argument("--sut-id")

    doctor = command_parser("doctor", command_doctor, common=False)
    doctor.add_argument("--json", action="store_true")
    doctor.add_argument("--output", default="")

    login = command_parser("login", command_login)
    login.add_argument("--qr", action="store_true", default=True)
    login.add_argument("--phone", default="")
    login.add_argument("--code", default="")
    login.add_argument("--password", default="")
    login.add_argument("--first-name", default="")
    login.add_argument("--last-name", default="")

    status = command_parser("status", command_status)
    status.add_argument("--check-chat", default="")
    status.add_argument("--require-chat", default="")

    resolve_chat = command_parser("resolve-chat", command_resolve_chat)
    resolve_chat.add_argument("--chat", required=True)

    for name in ("prepare-group", "cleanup-group"):
        group = command_parser(name, command_test_group)
        group.add_argument("--chat", default="")

    for name in ("prepare-forum", "cleanup-forum", "prepare-private-forum", "cleanup-private-forum"):
        command_parser(name, command_forum)
    for name in ("prepare-dm-topic", "cleanup-dm-topic"):
        command_parser(name, command_dm_topic)


    confirm_qr = command_parser("confirm-qr", command_confirm_qr)
    confirm_qr.add_argument("--link", required=True)

    send = command_parser("send", command_send)
    send.add_argument("--chat", default="")
    send.add_argument("--text")
    send.add_argument("--photo", action="append", default=[])
    send.add_argument("--caption", default="")
    send.add_argument("--reply-to")
    send.add_argument("--thread-id", type=int, default=0)
    send.add_argument("--forum-topic-id", type=int)

    wait = command_parser("wait", command_wait)
    wait.add_argument("--chat", default="")
    wait.add_argument("--expect", action="append", default=[])
    wait.add_argument("--from-bot", default="")
    wait.add_argument("--reply-to")
    wait.add_argument("--thread-id", type=int, default=0)
    wait.add_argument("--after-message-id", type=int, default=0)

    probe = command_parser("probe", command_probe)
    probe.add_argument("--chat", default="")
    probe.add_argument("--text", default="@{sut} Reply exactly: USER-E2E-{run}")
    probe.add_argument("--photo", action="append", default=[])
    probe.add_argument("--caption", default="")
    probe.add_argument("--expect", action="append", default=[])
    probe.add_argument("--from-bot", default="")
    probe.add_argument("--reply-to")
    probe.add_argument("--thread-id", type=int, default=0)
    probe.add_argument("--require-reply", action="store_true", default=True)
    probe.add_argument("--any-sut-reply", dest="require_reply", action="store_false")

    transcript = command_parser("transcript", command_transcript)
    transcript.add_argument("--chat", default="")
    transcript.add_argument("--limit", type=int, default=20)

    chats = command_parser("chats", command_chats)
    chats.add_argument("--limit", type=int, default=50)

    serve = command_parser("serve", command_serve, common=False)
    serve.add_argument("--chat", default="")
    serve.add_argument("--observe-chat", action="append", default=[])
    serve.add_argument("--timeout-ms", type=int, default=120000)

    args = parser.parse_args()
    if args.command == "send" and not args.text and not args.photo:
        parser.error("send requires --text or at least one --photo")
    if args.command == "send" and args.text and args.photo:
        parser.error("send accepts --text or --photo, not both; use --caption with --photo")
    if args.command == "send" and args.caption and not args.photo:
        parser.error("--caption requires --photo")
    try:
        args.func(args)
    except DriverError as error:
        code = f"[{error.diagnostic_code}] " if error.diagnostic_code else ""
        print(f"{code}{error}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
