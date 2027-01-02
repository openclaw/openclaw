import importlib.util
import io
import itertools
import json
import sys
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch


DRIVER_PATH = Path(__file__).with_name("user-driver.py")
SPEC = importlib.util.spec_from_file_location("tg_user_driver_test_target", DRIVER_PATH)
driver = importlib.util.module_from_spec(SPEC)
sys.modules["tg_user_driver_test_target"] = driver
SPEC.loader.exec_module(driver)


def observation_client(users=None):
    return SimpleNamespace(
        users=users or {},
        set_startup_phase=Mock(),
        request=Mock(side_effect=AssertionError("unexpected TDLib request")),
    )


def rich_content(text, full=True):
    return {
        "@type": "messageRichMessage",
        "message": {
            "@type": "richMessage", "is_full": full, "is_rtl": False,
            "blocks": [{"@type": "pageBlockParagraph", "text": {
                "@type": "richTextPlain", "text": text,
            }}],
        },
    }


def native_message(content, chat_id=-1001, message_id=42 << 20, sender_id=101):
    return {
        "id": message_id, "chat_id": chat_id, "sender_id": {"user_id": sender_id},
        "date": 123, "reply_to": {"message_id": 7}, "content": content,
    }


def td_error(code, message):
    return driver.TdRequestError(f"create failed ({code}): {message}", tdlib_code=code, tdlib_message=message)


class CreationRefusedTest(unittest.TestCase):
    def test_only_final_telegram_answers_count_as_refusals(self):
        for error, refused in (
            (td_error(429, "Too Many Requests: retry after 60"), True),
            # TDLib's own backoff after repeated 5xx answers or lost connections.
            (td_error(429, "Too Many Requests: retry after 32"), False),
            (td_error(403, "Forbidden: BOT_FORUM_CREATE_FORBIDDEN"), True),
            (td_error(400, "Bad Request: chat is not a forum"), True),
            (td_error(400, "Invalid result received"), False),
            (td_error(400, "RANDOM_ID_DUPLICATE"), False),
            (td_error(500, "Request aborted"), False),
            (driver.DriverError("Timed out", tdlib_timed_out=True), False),
        ):
            with self.subTest(str(error)):
                self.assertEqual(driver.creation_refused(error), refused)


class DmTopicTest(unittest.TestCase):
    def instance(self, *, fail_create=False, fail_delete=False):
        def request(payload, timeout=20):
            kind = payload["@type"]
            if kind == "getMe":
                return {"id": 123}
            if kind == "searchPublicChat":
                return {"id": 42}
            if kind == "getUserFullInfo":
                return {"@type": "userFullInfo"}
            if kind == "createForumTopic":
                if isinstance(fail_create, Exception):
                    raise fail_create
                if fail_create:
                    raise driver.DriverError("Timed out after creation")
                return {"forum_topic_id": 777}
            if kind == "getForumTopics":
                return {"topics": [{"info": {"name": payload["query"], "forum_topic_id": 777}}]}
            if kind == "deleteForumTopic":
                if fail_delete:
                    raise driver.DriverError("Deletion denied")
                return {"@type": "ok"}
            raise AssertionError(f"Unexpected native method: {kind}")
        instance = driver.UserDriver.__new__(driver.UserDriver)
        instance.config = {"testDc": True, "testerUserId": "123"}
        instance.bot_config = {}
        instance.client = SimpleNamespace(request=Mock(side_effect=request))
        return instance

    def test_mini_app_url_is_private_and_removed_even_when_the_browser_fails(self):
        secret_url = "https://example.invalid/?tgWebAppData=synthetic-private-session"
        for code in (0, 1):
            with self.subTest(code=code), tempfile.TemporaryDirectory() as root:
                native = Mock(side_effect=[
                    {"id": 900, "type": {"user_id": 900}}, {"url": secret_url},
                ])
                instance = SimpleNamespace(client=SimpleNamespace(request=native))
                def browser(argv, **_options):
                    url_file = Path(argv[2])
                    self.assertEqual(url_file.parent, Path(root))
                    self.assertEqual(url_file.stat().st_mode & 0o777, 0o600)
                    self.assertEqual(url_file.read_text(), secret_url)
                    self.assertNotIn(secret_url, argv)
                    return SimpleNamespace(
                        returncode=code, stdout='{"before":false,"after":true}',
                        stderr=f"{secret_url}\nBotFather Threaded Mode could not be confirmed.\n",
                    )
                with patch.dict(driver.os.environ, {"TMPDIR": root}), \
                     patch.object(driver.subprocess, "run", side_effect=browser):
                    if code:
                        with self.assertRaisesRegex(driver.DriverError, "^BotFather Threaded Mode could not be confirmed\\.$"):
                            driver.set_bot_threaded_mode(instance, {"sutUsername": "leased_bot"}, True)
                    else:
                        self.assertTrue(driver.set_bot_threaded_mode(instance, {"sutUsername": "leased_bot"}, True)["after"])
                self.assertEqual(list(Path(root).iterdir()), [])
                self.assertEqual([call.args[0]["@type"] for call in native.call_args_list],
                                 ["searchPublicChat", "getMainWebApp"])

    def test_run_owned_dm_topic_is_deleted_and_threaded_mode_is_restored(self):
        instance = self.instance()
        mode = Mock(side_effect=lambda _driver, _identity, enabled: {"before": not enabled, "after": enabled})
        with tempfile.TemporaryDirectory() as root, \
             patch.object(driver, "resolve_sut", return_value={"id": "42", "username": "leased_bot"}), \
             patch.object(driver, "set_bot_threaded_mode", mode):
            manifest = Path(root) / "dm-topic.json"
            self.assertEqual(driver.prepare_dm_topic(instance, manifest)["forumTopicId"], 777)
            with patch.object(driver, "resolve_sut", return_value={"id": "99", "username": "another_bot"}):
                with self.assertRaisesRegex(driver.DriverError, "different identity"):
                    driver.cleanup_dm_topic(instance, manifest)
            self.assertEqual(mode.call_count, 1, "foreign cleanup must not change BotFather settings")
            restored = driver.cleanup_dm_topic(instance, manifest)
            self.assertEqual(restored["status"], "restored")
            self.assertFalse(restored["threadedMode"]["after"])
            driver.cleanup_dm_topic(instance, manifest)
            self.assertEqual([call.args[2] for call in mode.call_args_list], [True, False])
            deletes = [call.args[0] for call in instance.client.request.call_args_list
                       if call.args[0]["@type"] == "deleteForumTopic"]
            self.assertEqual(deletes, [{"@type": "deleteForumTopic", "chat_id": 42, "forum_topic_id": 777}])

    def test_delete_failure_disables_mode_and_recovery_reenables_only_for_pending_deletion(self):
        instance = self.instance()
        native_request = instance.client.request.side_effect
        threaded = False
        first_delete = True
        def switch(_driver, _identity, enabled):
            nonlocal threaded
            before = threaded
            threaded = enabled
            return {"before": before, "after": threaded}
        def request(payload, timeout=20):
            nonlocal first_delete
            if payload["@type"] == "deleteForumTopic":
                if not threaded:
                    raise driver.DriverError("Topics disabled")
                if first_delete:
                    first_delete = False
                    raise driver.DriverError("Deletion denied")
            return native_request(payload)
        instance.client.request.side_effect = request
        mode = Mock(side_effect=switch)
        with tempfile.TemporaryDirectory() as root, \
             patch.object(driver, "resolve_sut", return_value={"id": "42", "username": "leased_bot"}), \
             patch.object(driver, "set_bot_threaded_mode", mode):
            manifest = Path(root) / "dm-topic.json"
            driver.prepare_dm_topic(instance, manifest)
            with self.assertRaisesRegex(driver.DriverError, "Deletion denied"):
                driver.cleanup_dm_topic(instance, manifest)
            self.assertFalse(threaded)
            self.assertEqual(driver.read_json(manifest)["status"], "mode-disabled")
            self.assertFalse(driver.read_json(manifest)["ok"])
            self.assertEqual(driver.cleanup_dm_topic(instance, manifest)["status"], "restored")
            self.assertFalse(threaded)
            self.assertEqual([call.args[2] for call in mode.call_args_list], [True, False, True, False])

    def test_retrying_mode_restoration_does_not_repeat_a_confirmed_deletion(self):
        instance = self.instance()
        mode = Mock(side_effect=[
            {"before": False, "after": True},
            driver.DriverError("Browser unavailable"),
            {"before": True, "after": False},
        ])
        with tempfile.TemporaryDirectory() as root, \
             patch.object(driver, "resolve_sut", return_value={"id": "42", "username": "leased_bot"}), \
             patch.object(driver, "set_bot_threaded_mode", mode):
            manifest = Path(root) / "dm-topic.json"
            driver.prepare_dm_topic(instance, manifest)
            with self.assertRaisesRegex(driver.DriverError, "Browser unavailable"):
                driver.cleanup_dm_topic(instance, manifest)
            self.assertTrue(driver.read_json(manifest)["topicDeleted"])
            self.assertEqual(driver.cleanup_dm_topic(instance, manifest)["status"], "restored")
            deletes = [call for call in instance.client.request.call_args_list
                       if call.args[0]["@type"] == "deleteForumTopic"]
            self.assertEqual(len(deletes), 1)

    def test_definite_creation_rejection_restores_mode_without_searching_for_a_nonexistent_topic(self):
        for refusal in (td_error(400, "Bad Request: chat is not a forum"),):
            instance = self.instance(fail_create=refusal)
            mode = Mock(side_effect=lambda _driver, _identity, enabled: {"before": not enabled, "after": enabled})
            with self.subTest(str(refusal)), tempfile.TemporaryDirectory() as root, \
                 patch.object(driver, "resolve_sut", return_value={"id": "42", "username": "leased_bot"}), \
                 patch.object(driver, "set_bot_threaded_mode", mode):
                manifest = Path(root) / "dm-topic.json"
                with self.assertRaisesRegex(driver.TdRequestError, refusal.tdlib_message):
                    driver.prepare_dm_topic(instance, manifest)
                cleaned = driver.cleanup_dm_topic(instance, manifest)
                self.assertEqual((cleaned["ok"], cleaned["status"]), (True, "restored"))
                self.assertEqual(cleaned["creationError"], str(refusal))
                methods = [call.args[0]["@type"] for call in instance.client.request.call_args_list]
                self.assertNotIn("getForumTopics", methods)
                self.assertNotIn("deleteForumTopic", methods)
                self.assertFalse(mode.call_args.args[2])

    def test_refused_topic_is_looked_up_before_it_counts_as_not_created(self):
        for created, refusal in itertools.product((False, True), (
            td_error(429, "Too Many Requests: retry after 60"),
            td_error(403, "Forbidden: BOT_FORUM_CREATE_FORBIDDEN"),
        )):
            instance = self.instance(fail_create=refusal)
            native_request = instance.client.request.side_effect

            def request(payload, timeout=20):
                if payload["@type"] == "getForumTopics":
                    info = {"name": payload["query"], "forum_topic_id": 777}
                    return {"topics": [{"info": info}] if created else []}
                return native_request(payload, timeout)

            instance.client.request.side_effect = request
            mode = Mock(side_effect=lambda _driver, _identity, enabled: {"before": not enabled, "after": enabled})
            with self.subTest(created=created, refusal=str(refusal)), tempfile.TemporaryDirectory() as root, \
                 patch.object(driver, "resolve_sut", return_value={"id": "42", "username": "leased_bot"}), \
                 patch.object(driver, "set_bot_threaded_mode", mode):
                manifest = Path(root) / "dm-topic.json"
                with self.assertRaisesRegex(driver.TdRequestError, refusal.tdlib_message):
                    driver.prepare_dm_topic(instance, manifest)
                self.assertEqual(driver.cleanup_dm_topic(instance, manifest)["status"], "restored")
                methods = [call.args[0]["@type"] for call in instance.client.request.call_args_list]
                self.assertEqual(methods.count("getForumTopics"), 1)
                self.assertEqual(methods.count("deleteForumTopic"), int(created))

    def test_topic_found_after_a_rate_limit_outlives_a_later_empty_lookup(self):
        for ids in ([777], [777, 778]):
            instance = self.instance(fail_create=td_error(429, "Too Many Requests: retry after 60"))
            native_request = instance.client.request.side_effect
            lookups = [ids, []]
            fail_delete = True

            def request(payload, timeout=20):
                if payload["@type"] == "getForumTopics":
                    return {"topics": [{"info": {"name": payload["query"], "forum_topic_id": topic}}
                                       for topic in lookups.pop(0)]}
                if payload["@type"] == "deleteForumTopic" and fail_delete:
                    raise driver.DriverError("Delete failed")
                return native_request(payload, timeout)

            instance.client.request.side_effect = request
            mode = Mock(side_effect=lambda _driver, _identity, enabled: {"before": not enabled, "after": enabled})
            with self.subTest(ids=ids), tempfile.TemporaryDirectory() as root, \
                 patch.object(driver, "resolve_sut", return_value={"id": "42", "username": "leased_bot"}), \
                 patch.object(driver, "set_bot_threaded_mode", mode):
                manifest = Path(root) / "dm-topic.json"
                with self.assertRaisesRegex(driver.TdRequestError, "retry after 60"):
                    driver.prepare_dm_topic(instance, manifest)
                for _ in range(2):
                    with self.assertRaisesRegex(driver.DriverError, "Delete failed|remains uncertain"):
                        driver.cleanup_dm_topic(instance, manifest)
                fail_delete = False
                if len(ids) == 1:
                    self.assertEqual(driver.cleanup_dm_topic(instance, manifest)["status"], "restored")
                    deleted = [call.args[0]["forum_topic_id"] for call in instance.client.request.call_args_list
                               if call.args[0]["@type"] == "deleteForumTopic"]
                    self.assertEqual(deleted, [777, 777, 777])

    def test_failed_topic_lookup_after_a_refusal_does_not_release(self):
        instance = self.instance(fail_create=td_error(403, "Forbidden: BOT_FORUM_CREATE_FORBIDDEN"))
        native_request = instance.client.request.side_effect

        def request(payload, timeout=20):
            if payload["@type"] == "getForumTopics":
                raise driver.DriverError("Lookup failed")
            return native_request(payload, timeout)

        instance.client.request.side_effect = request
        mode = Mock(side_effect=lambda _driver, _identity, enabled: {"before": not enabled, "after": enabled})
        with tempfile.TemporaryDirectory() as root, \
             patch.object(driver, "resolve_sut", return_value={"id": "42", "username": "leased_bot"}), \
             patch.object(driver, "set_bot_threaded_mode", mode):
            manifest = Path(root) / "dm-topic.json"
            with self.assertRaisesRegex(driver.TdRequestError, "BOT_FORUM_CREATE_FORBIDDEN"):
                driver.prepare_dm_topic(instance, manifest)
            for _ in range(2):
                with self.assertRaisesRegex(driver.DriverError, "Lookup failed"):
                    driver.cleanup_dm_topic(instance, manifest)
                self.assertNotIn("creationRejected", driver.read_json(manifest))

    def test_ambiguous_creation_answer_keeps_the_topic_uncertain(self):
        instance = self.instance(fail_create=td_error(500, "Request aborted"))
        native_request = instance.client.request.side_effect
        instance.client.request.side_effect = lambda payload, timeout=20: (
            {"topics": []} if payload["@type"] == "getForumTopics" else native_request(payload, timeout))
        mode = Mock(side_effect=lambda _driver, _identity, enabled: {"before": not enabled, "after": enabled})
        with tempfile.TemporaryDirectory() as root, \
             patch.object(driver, "resolve_sut", return_value={"id": "42", "username": "leased_bot"}), \
             patch.object(driver, "set_bot_threaded_mode", mode):
            manifest = Path(root) / "dm-topic.json"
            with self.assertRaisesRegex(driver.TdRequestError, "Request aborted"):
                driver.prepare_dm_topic(instance, manifest)
            for _ in range(2):
                with self.assertRaisesRegex(driver.DriverError, "remains uncertain.*500.*Request aborted"):
                    driver.cleanup_dm_topic(instance, manifest)

    def test_uncertain_creation_reconciles_only_its_recorded_topic(self):
        instance = self.instance(fail_create=True)
        mode = Mock(side_effect=lambda _driver, _identity, enabled: {"before": not enabled, "after": enabled})
        with tempfile.TemporaryDirectory() as root, \
             patch.object(driver, "resolve_sut", return_value={"id": "42", "username": "leased_bot"}), \
             patch.object(driver, "set_bot_threaded_mode", mode):
            manifest = Path(root) / "dm-topic.json"
            with self.assertRaisesRegex(driver.DriverError, "Timed out"):
                driver.prepare_dm_topic(instance, manifest)
            title = driver.read_json(manifest)["topicTitle"]
            self.assertEqual(driver.cleanup_dm_topic(instance, manifest)["status"], "restored")
            listed = [call.args[0] for call in instance.client.request.call_args_list
                      if call.args[0]["@type"] == "getForumTopics"]
            self.assertEqual(listed[0]["query"], title)


class AuthorizationTest(unittest.TestCase):
    def test_registers_a_new_test_user_with_explicit_names(self):
        class Client:
            def __init__(self):
                self.requests = []
                self.updates = [
                    {
                        "@type": "updateAuthorizationState",
                        "authorization_state": {
                            "@type": "authorizationStateWaitRegistration",
                        },
                    },
                    {
                        "@type": "updateAuthorizationState",
                        "authorization_state": {"@type": "authorizationStateReady"},
                    },
                ]

            def execute(self, payload):
                self.requests.append(payload)

            def send(self, payload):
                self.requests.append(payload)

            def receive(self, _timeout):
                return self.updates.pop(0)

        instance = driver.UserDriver.__new__(driver.UserDriver)
        instance.client = Client()
        instance.printed_qr_link = None
        instance.config = {}
        instance.bot_config = {}
        instance.authorize(
            SimpleNamespace(
                timeout_ms=1000,
                phone="",
                qr=False,
                code="",
                password="",
                first_name="OpenClaw",
                last_name="Guest",
            ),
        )
        self.assertIn(
            {
                "@type": "registerUser",
                "first_name": "OpenClaw",
                "last_name": "Guest",
            },
            instance.client.requests,
        )


class OwnedGroupTest(unittest.TestCase):
    def fixture(self):
        class Client:
            def __init__(self):
                self.requests = []
                self.members = set()
                self.creation_error = None
                self.can_delete = True

            def request(self, payload, timeout=20):
                self.requests.append(payload)
                kind = payload["@type"]
                if kind == "getMe":
                    return {"id": 123}
                if kind == "searchPublicChat":
                    return {"type": {"@type": "chatTypePrivate", "user_id": 42}}
                if kind == "createNewBasicGroupChat":
                    if self.creation_error:
                        raise self.creation_error
                    self.members = {123, *payload["user_ids"]}
                    return {"@type": "createdBasicGroupChat", "chat_id": -2042, "failed_to_add_members": {"failed_to_add_members": []}}
                if kind == "getChat":
                    return {"type": {"@type": "chatTypeBasicGroup"}, "can_be_deleted_for_all_users": self.can_delete}
                if kind == "getChatMember":
                    return {"status": {"@type": "chatMemberStatusMember" if payload["member_id"]["user_id"] in self.members else "chatMemberStatusLeft"}}
                if kind == "addChatMember":
                    self.members.add(payload["user_id"])
                    return {"@type": "failedToAddMembers", "failed_to_add_members": []}
                if kind == "deleteChat":
                    self.members.clear()
                    return {"@type": "ok"}
                raise AssertionError(kind)

        instance = driver.UserDriver.__new__(driver.UserDriver)
        instance.config = {"testDc": True, "testerUserId": 123, "sutId": 42, "sutUsername": "sut_bot"}
        instance.bot_config = {}
        instance.client = Client()
        return instance

    def test_pinned_creation_shape_and_deletion_remove_all_members(self):
        instance = self.fixture()
        with tempfile.TemporaryDirectory() as root:
            manifest = Path(root) / "owned-test-group.json"
            created = driver.prepare_owned_group(instance, manifest)
            self.assertEqual(created["groupId"], "-2042")
            self.assertEqual(instance.client.members, {123, 42})
            deleted = driver.cleanup_owned_group(instance, manifest)
            self.assertEqual(deleted["status"], "deleted")
            self.assertEqual(instance.client.members, set())
            self.assertEqual(driver.read_json(manifest)["deletion"], {"@type": "ok"})

    def test_production_identity_cannot_create_a_group(self):
        instance = self.fixture()
        instance.config["testDc"] = False
        with tempfile.TemporaryDirectory() as root:
            with self.assertRaisesRegex(driver.DriverError, "Test Server"):
                driver.prepare_owned_group(instance, Path(root) / "group.json")
        self.assertEqual(instance.client.requests, [])

    def forum_fixture(self, test_server):
        instance = self.fixture()
        instance.config["testDc"] = test_server

        def request(payload, timeout=20):
            instance.client.requests.append(payload)
            kind = payload["@type"]
            if kind == "getMe":
                return {"id": 123, "username": "leased_primary"}
            if kind == "createNewBasicGroupChat":
                self.assertEqual(payload["user_ids"], [])
                return {"chat_id": -2042, "failed_to_add_members": {"failed_to_add_members": []}}
            if kind == "upgradeBasicGroupChatToSupergroupChat":
                self.assertEqual(payload["chat_id"], -2042)
                return {"id": -1002042, "type": {"@type": "chatTypeSupergroup", "supergroup_id": 2042, "is_channel": False}}
            if kind == "setChatMemberStatus":
                self.assertEqual(payload["chat_id"], -1002042)
                self.assertEqual(payload["member_id"]["user_id"], 42)
                self.assertEqual(payload["status"]["@type"], "chatMemberStatusMember")
                self.assertEqual(payload["status"]["member_until_date"], 0)
                return {"@type": "ok"}
            if kind == "toggleSupergroupIsForum":
                self.assertEqual(payload, {"@type": kind, "supergroup_id": 2042, "is_forum": True, "has_forum_tabs": True})
                return {"@type": "ok"}
            if kind == "createForumTopic":
                self.assertEqual(payload["chat_id"], -1002042)
                return {"forum_topic_id": 777, "name": payload["name"]}
            if kind == "createChatInviteLink":
                return {"invite_link": "https://example.invalid/private-invite"}
            if kind == "getChat":
                return {
                    "id": -1002042,
                    "type": {"@type": "chatTypeSupergroup", "is_channel": False},
                    # The server can lag this projection immediately after creation.
                    "can_be_deleted_for_all_users": False,
                }
            if kind == "getChatMember":
                return {"status": {"@type": "chatMemberStatusCreator"}}
            if kind == "deleteChat":
                return {"@type": "ok"}
            raise AssertionError(kind)

        instance.client.request = request
        return instance

    def test_private_production_forum_is_owned_and_deleted(self):
        instance = self.forum_fixture(test_server=False)
        with tempfile.TemporaryDirectory() as root:
            manifest = Path(root) / "private-forum.json"
            prepared = driver.prepare_forum(instance, manifest, False)
            self.assertEqual(prepared["groupId"], "-1002042")
            self.assertEqual(prepared["forumTopicId"], 777)
            self.assertNotIn("inviteLink", prepared)
            self.assertIn("inviteLink", driver.read_json(manifest))

            cleaned = driver.cleanup_forum(instance, manifest, False)
            self.assertEqual(cleaned["status"], "deleted")
            self.assertNotIn("inviteLink", driver.read_json(manifest))

        self.assertEqual(
            [request["@type"] for request in instance.client.requests],
            [
                "getMe",
                "createNewBasicGroupChat",
                "upgradeBasicGroupChatToSupergroupChat",
                "setChatMemberStatus",
                "toggleSupergroupIsForum",
                "createForumTopic",
                "createChatInviteLink",
                "getMe",
                "getChat",
                "getChatMember",
                "deleteChat",
            ],
        )

    def test_test_server_forum_is_owned_and_deleted_without_an_invite(self):
        instance = self.forum_fixture(test_server=True)
        with tempfile.TemporaryDirectory() as root:
            manifest = Path(root) / "owned-test-forum.json"
            prepared = driver.prepare_forum(instance, manifest, True)
            self.assertEqual(prepared, {
                "ok": True, "status": "ready", "groupId": "-1002042", "forumTopicId": 777,
                "title": prepared["title"], "topicTitle": prepared["topicTitle"],
            })
            self.assertNotIn("inviteLink", driver.read_json(manifest))
            self.assertEqual(driver.cleanup_forum(instance, manifest, True)["status"], "deleted")

        kinds = [request["@type"] for request in instance.client.requests]
        self.assertNotIn("createChatInviteLink", kinds)
        self.assertEqual(kinds[-1], "deleteChat")

    def test_uncertain_forum_creation_is_reconciled_or_retained(self):
        for outcome in ("deleted", "missing", "search-timeout", "readback-present", "readback-error", "noncreator", "wrong-identity"):
            with self.subTest(outcome=outcome), tempfile.TemporaryDirectory() as root:
                instance = self.forum_fixture(test_server=True)
                original = instance.client.request
                title = "OpenClaw QA forum test-owned"
                settled = False

                def request(payload, timeout=20):
                    kind = payload["@type"]
                    if settled and kind in ("getChat", "getChatMember", "deleteChat"):
                        raise AssertionError("Verification must not reopen or re-delete the group")
                    if kind == "createNewBasicGroupChat":
                        raise driver.DriverError("Timed out waiting for createNewBasicGroupChat")
                    if kind == "searchChatsOnServer":
                        instance.client.requests.append(payload)
                        if outcome == "search-timeout":
                            raise driver.DriverError("Timed out waiting for searchChatsOnServer")
                        return {"chat_ids": [] if settled or outcome == "missing" else [-2042, -2043]}
                    if kind == "getChat":
                        return {"id": payload["chat_id"],
                                "title": title if payload["chat_id"] == -2042 else title + " other",
                                "type": {"@type": "chatTypeBasicGroup", "basic_group_id": 2042}}
                    if kind == "getBasicGroup":
                        if outcome == "readback-error":
                            raise driver.DriverError("Timed out waiting for getBasicGroup")
                        return {"is_active": outcome == "readback-present"}
                    if kind == "getChatMember" and outcome == "noncreator":
                        return {"status": {"@type": "chatMemberStatusMember"}}
                    return original(payload, timeout)

                instance.client.request = request
                manifest = Path(root) / "owned-test-forum.json"
                with patch.object(driver.secrets, "token_hex", return_value="test-owned"):
                    with self.assertRaisesRegex(driver.DriverError, "Timed out"):
                        driver.prepare_forum(instance, manifest, True)
                if outcome == "wrong-identity":
                    record = driver.read_json(manifest)
                    record["testerUserId"] = "999"
                    driver.write_json_private(manifest, record)
                if outcome in ("noncreator", "wrong-identity"):
                    with self.assertRaises(driver.DriverError):
                        driver.cleanup_forum(instance, manifest, True)
                    self.assertFalse(any(p["@type"] == "deleteChat" for p in instance.client.requests))
                    continue
                result = driver.cleanup_forum(instance, manifest, True)
                self.assertEqual(result["title"], title)
                self.assertEqual(result["testerUserId"], "123")
                self.assertTrue(result["createdAt"])
                pending = outcome in ("readback-present", "readback-error")
                self.assertEqual(result["status"], "deleted" if outcome == "deleted" else
                                 "deletion-pending-verification" if pending else "uncertain-creation")
                self.assertEqual(result["ok"], outcome == "deleted")
                if outcome == "deleted":
                    self.assertTrue(result["deletionReadback"])
                deletes = [p for p in instance.client.requests if p["@type"] == "deleteChat"]
                self.assertEqual(len(deletes), int(outcome in ("deleted", "readback-present", "readback-error")))
                if deletes:
                    self.assertEqual(deletes[0]["chat_id"], -2042)
                if pending:
                    self.assertEqual(result["deletion"], {"@type": "ok"})
                    persisted = driver.read_json(manifest)
                    self.assertEqual(persisted["status"], "deletion-pending-verification")
                    self.assertEqual(persisted["deletion"], result["deletion"])
                    settled = True
                    retried = driver.cleanup_forum(instance, manifest, True)
                    self.assertEqual(retried["status"], "deleted")
                    self.assertTrue(retried["deletionReadback"])
                    self.assertEqual(retried["deletion"], result["deletion"])
                    self.assertEqual(sum(p["@type"] == "deleteChat" for p in instance.client.requests), 1)

    def test_refused_forum_creation_is_released_and_an_ambiguous_one_is_kept(self):
        for error, released in ((td_error(429, "Too Many Requests: retry after 60"), True),
                                (td_error(400, "CHANNELS_TOO_MUCH"), True),
                                (td_error(500, "Request aborted"), False)):
            instance = self.forum_fixture(True)
            original = instance.client.request

            def request(payload, timeout=20):
                if payload["@type"] == "createNewBasicGroupChat":
                    raise error
                if payload["@type"] == "searchChatsOnServer":
                    return {"chat_ids": []}
                return original(payload, timeout)

            instance.client.request = request
            with self.subTest(str(error)), tempfile.TemporaryDirectory() as root:
                manifest = Path(root) / "owned-test-forum.json"
                with self.assertRaisesRegex(driver.TdRequestError, error.tdlib_message):
                    driver.prepare_forum(instance, manifest, True)
                for _ in range(2):
                    result = driver.cleanup_forum(instance, manifest, True)
                    self.assertEqual((result["ok"], result["status"]),
                                     (True, "not-created") if released else (False, "uncertain-creation"))
                    self.assertEqual(result["creationError"], str(error))
                if not released:
                    self.assertIn(str(error), result["error"])

    def test_forum_commands_refuse_the_other_environment(self):
        for test_server in (True, False):
            instance = self.forum_fixture(test_server=not test_server)
            with tempfile.TemporaryDirectory() as root:
                with self.assertRaisesRegex(driver.DriverError, "Test Server" if test_server else "production"):
                    driver.prepare_forum(instance, Path(root) / "forum.json", test_server)
                self.assertFalse((Path(root) / "forum.json").exists())
            self.assertEqual(instance.client.requests, [])

    def test_private_forum_cleanup_deletes_an_interrupted_basic_group(self):
        instance = self.fixture()
        instance.config["testDc"] = False
        instance.client.members = {123}
        request = instance.client.request

        def request_as_creator(payload, timeout=20):
            if payload["@type"] == "getChatMember":
                instance.client.requests.append(payload)
                return {"status": {"@type": "chatMemberStatusCreator"}}
            return request(payload, timeout)

        instance.client.request = request_as_creator
        with tempfile.TemporaryDirectory() as root:
            manifest = Path(root) / "private-forum.json"
            driver.write_json_private(
                manifest,
                {
                    "basicGroupId": "-2042",
                    "status": "basic-group-created",
                    "sutBotId": "42",
                    "testerUserId": "123",
                },
            )
            cleaned = driver.cleanup_forum(instance, manifest, False)
            self.assertEqual(cleaned["status"], "deleted")

        self.assertEqual(
            [request["@type"] for request in instance.client.requests],
            ["getMe", "getChat", "getChatMember", "deleteChat"],
        )

    def test_existing_group_membership_is_repaired_and_only_added_bot_leaves(self):
        instance = self.fixture()
        instance.client.members = {123, 777}
        def bot_request(token, method, payload=None, test_dc=False):
            self.assertEqual(token, "synthetic-file-token")
            self.assertTrue(test_dc)
            if method == "getMe":
                return {"id": 42}
            self.assertEqual(method, "leaveChat")
            self.assertEqual(payload, {"chat_id": "-3000"})
            instance.client.members.remove(42)
            return True
        with tempfile.TemporaryDirectory() as root, patch.dict(driver.os.environ, {}, clear=True), patch.object(driver, "telegram_bot", side_effect=bot_request):
            credentials_path = Path(root) / "credentials.local.json"
            driver.write_json_private(credentials_path, {"sutBotToken": "synthetic-file-token"})
            with patch.object(driver, "STATE_DIR", Path(root) / "user-driver"), patch.object(driver, "CONFIG_PATH", Path(root) / "user-driver/config.local.json"), patch.object(driver, "BOT_CREDENTIALS_PATH", credentials_path):
                _, instance.bot_config = driver.load_config()
            self.assertEqual(credentials_path.stat().st_mode & 0o777, 0o600)
            manifest = Path(root) / "owned-test-group.json"
            result = driver.prepare_owned_group(instance, manifest, "-3000")
            self.assertEqual(result["status"], "membership-added")
            self.assertEqual(instance.client.members, {123, 777, 42})
            self.assertEqual(driver.cleanup_owned_group(instance, manifest)["status"], "membership-removed")
            self.assertEqual(instance.client.members, {123, 777})
            self.assertFalse(any(p["@type"] in {"deleteChat", "createNewBasicGroupChat"} for p in instance.client.requests))
            self.assertNotIn("synthetic-file-token", manifest.read_text())

    def test_existing_bot_membership_is_preserved(self):
        instance = self.fixture()
        instance.client.members = {123, 42, 777}
        with tempfile.TemporaryDirectory() as root:
            manifest = Path(root) / "owned-test-group.json"
            self.assertEqual(driver.prepare_owned_group(instance, manifest, "-3000")["status"], "existing")
            self.assertEqual(driver.cleanup_owned_group(instance, manifest)["status"], "not-created")
        self.assertEqual(instance.client.members, {123, 42, 777})

    def test_refused_group_is_released_only_when_the_server_has_no_such_chat(self):
        for created, refusal in itertools.product((False, True), (
            td_error(429, "Too Many Requests: retry after 60"), td_error(400, "CHANNELS_TOO_MUCH"),
        )):
            instance = self.fixture()
            instance.client.creation_error = refusal
            original = instance.client.request
            with self.subTest(created=created, refusal=str(refusal)), tempfile.TemporaryDirectory() as root:
                manifest = Path(root) / "group.json"
                with self.assertRaisesRegex(driver.TdRequestError, refusal.tdlib_message):
                    driver.prepare_owned_group(instance, manifest)
                title = driver.read_json(manifest)["title"]

                def request(payload, timeout=20):
                    if payload["@type"] == "searchChatsOnServer":
                        return {"chat_ids": [-7] if created else []}
                    if payload["@type"] == "getChat" and payload["chat_id"] == -7:
                        return {"id": -7, "title": title}
                    return original(payload, timeout)

                instance.client.request = request
                if created:
                    with self.assertRaisesRegex(driver.DriverError, f"unconfirmed.*{refusal.tdlib_message}"):
                        driver.cleanup_owned_group(instance, manifest)
                    created = False
                    with self.assertRaisesRegex(driver.DriverError, f"unconfirmed.*{refusal.tdlib_message}"):
                        driver.cleanup_owned_group(instance, manifest)
                else:
                    self.assertTrue(driver.cleanup_owned_group(instance, manifest)["ok"])

    def test_failed_search_after_a_rate_limit_keeps_the_group_lease(self):
        instance = self.fixture()
        instance.client.creation_error = td_error(429, "Too Many Requests: retry after 60")
        original = instance.client.request

        def request(payload, timeout=20):
            if payload["@type"] == "searchChatsOnServer":
                raise driver.DriverError("Search failed")
            return original(payload, timeout)

        instance.client.request = request
        with tempfile.TemporaryDirectory() as root:
            manifest = Path(root) / "group.json"
            with self.assertRaisesRegex(driver.TdRequestError, "retry after 60"):
                driver.prepare_owned_group(instance, manifest)
            for _ in range(2):
                with self.assertRaisesRegex(driver.DriverError, "Search failed"):
                    driver.cleanup_owned_group(instance, manifest)
                self.assertEqual(driver.read_json(manifest)["status"], "create-refused")

    def test_unfinished_search_after_a_rate_limit_outlives_a_later_empty_search(self):
        # -7 has the run's title; -9 cannot be read.
        for ids in ([-7, -9], [-9]):
            for forum in (True, False):
                instance = self.forum_fixture(True) if forum else self.fixture()
                original = instance.client.request

                def request(payload, timeout=20):
                    if payload["@type"] == "createNewBasicGroupChat":
                        raise td_error(429, "Too Many Requests: retry after 60")
                    if payload["@type"] == "searchChatsOnServer":
                        return {"chat_ids": found}
                    if payload["@type"] == "getChat" and payload["chat_id"] == -7:
                        return {"id": -7, "title": title}
                    if payload["@type"] == "getChat" and payload["chat_id"] == -9:
                        raise driver.DriverError("Read failed")
                    return original(payload, timeout)

                instance.client.request = request
                with self.subTest(ids=ids, forum=forum), tempfile.TemporaryDirectory() as root:
                    manifest = Path(root) / "record.json"
                    with self.assertRaisesRegex(driver.TdRequestError, "retry after 60"):
                        if forum:
                            driver.prepare_forum(instance, manifest, True)
                        else:
                            driver.prepare_owned_group(instance, manifest)
                    title = driver.read_json(manifest)["title"]
                    for found in (ids, []):
                        if forum:
                            result = driver.cleanup_forum(instance, manifest, True)
                            self.assertEqual((result["ok"], result["status"]), (False, "uncertain-creation"))
                        else:
                            with self.assertRaises(driver.DriverError):
                                driver.cleanup_owned_group(instance, manifest)

    def test_forum_matches_after_a_rate_limit_outlive_a_later_empty_search(self):
        instance = self.forum_fixture(True)
        original = instance.client.request
        found = [-7, -8]

        def request(payload, timeout=20):
            if payload["@type"] == "createNewBasicGroupChat":
                raise td_error(429, "Too Many Requests: retry after 60")
            if payload["@type"] == "searchChatsOnServer":
                return {"chat_ids": found}
            if payload["@type"] == "getChat" and payload["chat_id"] in (-7, -8):
                return {"id": payload["chat_id"], "title": title}
            return original(payload, timeout)

        instance.client.request = request
        with tempfile.TemporaryDirectory() as root:
            manifest = Path(root) / "owned-test-forum.json"
            with self.assertRaisesRegex(driver.TdRequestError, "retry after 60"):
                driver.prepare_forum(instance, manifest, True)
            title = driver.read_json(manifest)["title"]
            for found in ([-7, -8], []):
                result = driver.cleanup_forum(instance, manifest, True)
                self.assertEqual((result["ok"], result["status"]), (False, "uncertain-creation"))

    def test_failed_search_after_a_rate_limit_keeps_the_forum_uncertain(self):
        instance = self.forum_fixture(True)
        original = instance.client.request

        def request(payload, timeout=20):
            if payload["@type"] == "createNewBasicGroupChat":
                raise td_error(429, "Too Many Requests: retry after 60")
            if payload["@type"] == "searchChatsOnServer":
                raise driver.DriverError("Search failed")
            return original(payload, timeout)

        instance.client.request = request
        with tempfile.TemporaryDirectory() as root:
            manifest = Path(root) / "owned-test-forum.json"
            with self.assertRaisesRegex(driver.TdRequestError, "retry after 60"):
                driver.prepare_forum(instance, manifest, True)
            for _ in range(2):
                result = driver.cleanup_forum(instance, manifest, True)
                self.assertEqual((result["ok"], result["status"]), (False, "uncertain-creation"))
                self.assertIn("Search failed", result["error"])

    def test_uncertain_creation_is_not_retried_or_released_as_clean(self):
        for error in (driver.DriverError("Timed out"), td_error(500, "Timed out")):
            with self.subTest(str(error)):
                self.assert_uncertain_group_is_retained(error)

    def assert_uncertain_group_is_retained(self, error):
        instance = self.fixture()
        instance.client.creation_error = error
        with tempfile.TemporaryDirectory() as root:
            manifest = Path(root) / "group.json"
            with self.assertRaisesRegex(driver.DriverError, "Timed out"):
                driver.prepare_owned_group(instance, manifest)
            self.assertEqual(driver.read_json(manifest)["status"], "creating")
            with self.assertRaisesRegex(driver.DriverError, "reconcile"):
                driver.prepare_owned_group(instance, manifest)
            with self.assertRaisesRegex(driver.DriverError, "unconfirmed"):
                driver.cleanup_owned_group(instance, manifest)
        self.assertEqual(sum(p["@type"] == "createNewBasicGroupChat" for p in instance.client.requests), 1)

    def test_delete_permission_failure_preserves_created_group_record(self):
        instance = self.fixture()
        with tempfile.TemporaryDirectory() as root:
            manifest = Path(root) / "group.json"
            driver.prepare_owned_group(instance, manifest)
            instance.client.can_delete = False
            with self.assertRaisesRegex(driver.DriverError, "cannot delete"):
                driver.cleanup_owned_group(instance, manifest)
            self.assertEqual(driver.read_json(manifest)["status"], "created")
            self.assertEqual(instance.client.members, {123, 42})


class TdlibCacheTest(unittest.TestCase):
    def test_confined_host_cache_still_allows_the_configured_library(self):
        with tempfile.TemporaryDirectory() as directory:
            configured = Path(directory) / "configured"
            configured.touch()
            with patch.dict(driver.os.environ, {
                "TELEGRAM_USER_DRIVER_TDLIB_READ_CACHE_DIR": str(Path(directory) / "host"),
                "TELEGRAM_USER_DRIVER_TDLIB_PATH": "",
            }), patch.object(driver, "ensure_prebuilt_tdjson", side_effect=PermissionError) as probe:
                self.assertEqual(driver.find_tdjson({"tdlibPath": str(configured)}), configured)
            probe.assert_called_once_with(read_only_cache=Path(directory) / "host")

    def test_explicit_then_interpreter_cache_then_config(self):
        with tempfile.TemporaryDirectory() as directory:
            host = Path(directory) / "host"
            configured = Path(directory) / "configured"
            configured.touch()
            config = {"tdlibPath": str(configured)}
            with patch.dict(driver.os.environ, {
                "TELEGRAM_USER_DRIVER_TDLIB_READ_CACHE_DIR": str(host),
                "TELEGRAM_USER_DRIVER_TDLIB_PATH": "",
            }):
                for (system, machine), (package, library) in driver.TDLIB_PLATFORMS.items():
                    with self.subTest(system=system, machine=machine), \
                            patch.object(driver.platform, "system", return_value=system), \
                            patch.object(driver.platform, "machine", return_value=machine):
                        locked = json.loads(driver.TDLIB_LOCK_PATH.read_text())["packages"][
                            f"node_modules/@prebuilt-tdlib/{package}"
                        ]
                        url, name, digest = driver.pinned_tdlib_archive()
                        self.assertEqual((url, name), (locked["resolved"], library))
                        self.assertEqual("sha512-" + driver.base64.b64encode(bytes.fromhex(digest)).decode(),
                                         locked["integrity"])
                        lib = host / digest[:16] / "package" / library
                        self.assertEqual(driver.find_tdjson(config), configured)
                        lib.parent.mkdir(parents=True)
                        lib.touch()
                        self.assertEqual(driver.find_tdjson(config), lib)
                        explicit = Path(directory) / "explicit"
                        explicit.touch()
                        with patch.dict(driver.os.environ, {"TELEGRAM_USER_DRIVER_TDLIB_PATH": str(explicit)}):
                            self.assertEqual(driver.find_tdjson(config), explicit)
                with patch.object(driver.platform, "machine", return_value="unsupported"):
                    self.assertEqual(driver.find_tdjson(config), configured)

    def test_host_cache_miss_installs_only_in_the_private_cache(self):
        archive = io.BytesIO()
        with driver.tarfile.open(fileobj=archive, mode="w:gz") as tar:
            data = b"offline TDLib fixture"
            item = driver.tarfile.TarInfo("package/libtdjson.so")
            item.size = len(data)
            tar.addfile(item, io.BytesIO(data))
        digest = driver.hashlib.sha512(archive.getvalue()).hexdigest()
        archive.seek(0)
        with tempfile.TemporaryDirectory() as directory:
            host = Path(directory) / "host"
            private = Path(directory) / "private"
            pin = ("https://example.invalid/fixture.tgz", "libtdjson.so", digest)
            with patch.dict(driver.os.environ, {
                "TELEGRAM_USER_DRIVER_TDLIB_PATH": "",
                "TELEGRAM_USER_DRIVER_TDLIB_READ_CACHE_DIR": str(host),
            }), patch.object(driver, "TDLIB_CACHE_ROOT", private), \
                    patch.object(driver, "pinned_tdlib_archive", return_value=pin), \
                    patch.object(driver.urllib.request, "urlopen", return_value=archive) as download:
                lib = driver.find_tdjson({})
            download.assert_called_once_with(pin[0], timeout=120)
            self.assertEqual(lib, private / digest[:16] / "package" / "libtdjson.so")
            self.assertEqual(lib.read_bytes(), data)
            self.assertFalse(host.exists())


class PrivateStateTest(unittest.TestCase):
    def test_load_config_keeps_later_tdlib_files_private(self):
        previous = driver.os.umask(0o022)
        try:
            with tempfile.TemporaryDirectory() as root:
                state = Path(root) / "user-driver"
                with patch.object(driver, "STATE_DIR", state), \
                     patch.object(driver, "CONFIG_PATH", state / "config.local.json"), \
                     patch.object(driver, "BOT_CREDENTIALS_PATH", Path(root) / "credentials.local.json"):
                    driver.load_config()
                # Stand-in for TDLib's own database writes after authorization starts.
                (state / "db").mkdir()
                (state / "db" / "db_test.sqlite").write_bytes(b"synthetic")
                self.assertEqual((state / "db").stat().st_mode & 0o777, 0o700)
                self.assertEqual((state / "db" / "db_test.sqlite").stat().st_mode & 0o777, 0o600)
        finally:
            driver.os.umask(previous)


class ForwardBurstTest(unittest.TestCase):
    def make_driver(self, responses):
        instance = driver.UserDriver.__new__(driver.UserDriver)
        instance.config = {}
        instance.bot_config = {}
        instance.client = SimpleNamespace(request=Mock(side_effect=responses), updates=[])
        instance.client.next_update = lambda timeout: instance.client.updates.pop(0)
        return instance

    def test_bot_posts_dm_sources_directly_then_forwards_with_qa_ids(self):
        from email import policy
        from email.parser import BytesParser

        pending = [{"id": -index, "sending_state": {"@type": "messageSendingStatePending"}}
                   for index in (1, 2)]
        forwarded = [{"id": message_id, "forward_info": {"@type": "messageForwardInfo"}}
                     for message_id in (30, 40)]
        instance = self.make_driver([{"id": 101}, {"messages": pending}])
        instance.config = {"testDc": True}
        instance.bot_config = {"sutBotToken": "fixture-token"}
        unrelated = {"@type": "updateChatTitle", "chat_id": 999, "title": "fixture"}
        confirmations = [{"@type": "updateMessageSendSucceeded", "old_message_id": -index,
                          "message": message}
                         for index, message in enumerate(forwarded, start=1)]
        instance.client.updates = [unrelated, confirmations[1], confirmations[0]]
        requests = []
        def urlopen(request, timeout):
            instance.client.request.assert_called_once_with({"@type": "getMe"})
            requests.append(request)
            self.assertEqual(timeout, 15)
            # Bot API receipt IDs deliberately differ from QA-side TDLib IDs.
            return io.BytesIO(b'{"ok": true, "result": {"message_id": 999}}')
        photo_bytes = b"synthetic photo bytes\x00\r\n"
        with tempfile.NamedTemporaryFile(suffix=".png") as photo, \
             patch.object(driver.urllib.request, "urlopen", side_effect=urlopen), \
             patch.object(driver.time, "time", return_value=0):
            photo.write(photo_bytes)
            photo.flush()
            self.assertIsNone(instance.post_forward_sources("burst text", photo.name))
            result = instance.forward_messages(4242, 4242, [10, 20])
        self.assertEqual([r.full_url for r in requests], [
            "https://api.telegram.org/botfixture-token/test/sendMessage",
            "https://api.telegram.org/botfixture-token/test/sendPhoto",
        ])
        self.assertEqual([r.method for r in requests], ["POST", "POST"])
        self.assertEqual(requests[0].get_header("Content-type"), "application/json")
        self.assertEqual(driver.json.loads(requests[0].data), {
            "chat_id": 101, "text": "burst text", "disable_notification": True,
        })
        multipart = BytesParser(policy=policy.default).parsebytes(
            ("Content-Type: " + requests[1].get_header("Content-type") + "\r\n\r\n").encode()
            + requests[1].data
        )
        self.assertEqual(multipart.get_content_type(), "multipart/form-data")
        parts = list(multipart.iter_parts())
        self.assertEqual([(part.get_param("name", header="content-disposition"),
                           part.get_payload(decode=True)) for part in parts], [
            ("chat_id", b"101"), ("disable_notification", b"true"), ("photo", photo_bytes),
        ])
        self.assertEqual(parts[2].get_filename(), "upload")
        self.assertEqual(parts[2].get_content_type(), "application/octet-stream")
        self.assertEqual(instance.client.request.call_args_list, [
            unittest.mock.call({"@type": "getMe"}),
            unittest.mock.call({"@type": "forwardMessages", "chat_id": 4242, "topic_id": None,
                                "from_chat_id": 4242, "message_ids": [10, 20],
                                "options": {"@type": "messageSendOptions", "disable_notification": True,
                                            "from_background": False, "scheduling_state": None},
                                "send_copy": False, "remove_caption": False}, timeout=30),
        ])
        self.assertEqual(result, forwarded)
        self.assertEqual(instance.client.updates, [unrelated])

    def test_bot_request_errors_never_expose_token_for_json_or_multipart(self):
        token = "fixture-token"
        with tempfile.NamedTemporaryFile() as photo:
            for files in (None, {"photo": photo.name}):
                for failure in ("transport", "json", "api"):
                    with self.subTest(files=bool(files), failure=failure):
                        response = io.BytesIO(b"invalid json" if failure == "json" else
                                              driver.json.dumps({"ok": False, "description": token}).encode())
                        with patch.object(driver.urllib.request, "urlopen", return_value=response,
                                          side_effect=OSError("https://api.telegram.org/bot" + token)
                                          if failure == "transport" else None):
                            with self.assertRaises(driver.DriverError) as raised:
                                driver.telegram_bot(token, "sendPhoto", {"chat_id": 101}, test_dc=True, files=files)
                        self.assertNotIn(token, str(raised.exception))
                        self.assertEqual(str(raised.exception), "<redacted>" if failure == "api"
                                         else "Telegram Bot API sendPhoto request failed")

    def test_rejects_partial_forward_receipts_and_missing_forward_origin(self):
        valid = {"id": 30, "forward_info": {"@type": "messageForwardInfo"}}
        for messages, error in [
            ([], "every forwarded message"),
            ([valid], "every forwarded message"),
            ([valid, None], "every forwarded message"),
            ([valid, valid, valid], "every forwarded message"),
            ([valid, {"id": 40}], "no forward origin"),
        ]:
            with self.subTest(messages=messages):
                instance = self.make_driver([{"messages": messages}])
                with self.assertRaisesRegex(driver.DriverError, error):
                    instance.forward_messages(4242, 102, [10, 20])
                self.assertEqual(instance.client.request.call_count, 1)

    def test_missing_photo_fails_before_any_request(self):
        instance = self.make_driver([])
        with tempfile.TemporaryDirectory() as directory, patch.object(driver.urllib.request, "urlopen") as http:
            with self.assertRaisesRegex(driver.DriverError, "Photo file not found"):
                instance.post_forward_sources("burst text", str(Path(directory) / "missing.png"))
        instance.client.request.assert_not_called()
        http.assert_not_called()


class PhotoContentTest(unittest.TestCase):
    def lookup_driver(self, *steps):
        pending = list(steps)
        requests = []

        def request(payload, timeout=20):
            requests.append((payload, timeout))
            self.assertTrue(pending, f"Unexpected TDLib request: {payload}")
            expected, result = pending.pop(0)
            method = payload["@type"]
            if method == "loadChats":
                method = payload["chat_list"]["@type"]
            self.assertEqual(method, expected)
            if isinstance(result, driver.DriverError):
                raise result
            return result

        instance = driver.UserDriver.__new__(driver.UserDriver)
        instance.client = SimpleNamespace(request=request, requests=requests)
        self.addCleanup(self.assertEqual, pending, [])
        return instance

    def lookup_error(self, method="getChat", code=400, message="Chat not found", error_type=driver.TdRequestError):
        return error_type(
            f"{method} failed ({code}): {message}",
            tdlib_code=code, tdlib_message=message, tdlib_method=method,
        )

    def test_text_photo_and_album_preserve_forum_topic_and_reply_with_pinned_api(self):
        class Transport:
            def __init__(self):
                self.requests = []
            def request(self, payload, timeout=20):
                self.requests.append(payload)
                return {"messages": [{"id": 2}]} if payload["@type"] == "sendMessageAlbum" else {"id": 2}
        instance = driver.UserDriver.__new__(driver.UserDriver)
        instance.config = {}
        instance.bot_config = {}
        instance.client = Transport()
        with tempfile.NamedTemporaryFile(suffix=".jpg") as photo:
            instance.send_text(-10042, "topic text", reply_to=7, forum_topic_id=12)
            instance.send_photos(-10042, [photo.name], reply_to=7, forum_topic_id=12)
            instance.send_photos(-10042, [photo.name, photo.name], reply_to=7, forum_topic_id=12)
        self.assertEqual(len(instance.client.requests), 3)
        for request in instance.client.requests:
            self.assertEqual(request["topic_id"], {"@type": "messageTopicForum", "forum_topic_id": 12})
            self.assertEqual(request["reply_to"]["message_id"], 7)
            self.assertEqual(request["reply_to"]["@type"], "inputMessageReplyToMessage")
            self.assertNotIn("message_thread_id", request)
            self.assertNotIn("reply_to_message_id", request)
        content = instance.client.requests[1]["input_message_content"]
        self.assertEqual(content["@type"], "inputMessagePhoto")
        self.assertEqual(content["photo"]["@type"], "inputPhoto")
        self.assertEqual(content["photo"]["photo"]["@type"], "inputFileLocal")
        self.assertEqual(content["show_caption_above_media"], False)
        self.assertIsNone(content["self_destruct_type"])
        self.assertEqual(content["has_spoiler"], False)
        self.assertNotIn("ttl", content)

    def test_rejects_unsafe_prebuilt_archive_members(self):
        class FakeTar:
            extracted = False

            def getmembers(self):
                return [driver.tarfile.TarInfo("../escape")]

            def extractall(self, _destination):
                self.extracted = True

        archive = FakeTar()
        with self.assertRaisesRegex(driver.DriverError, "unsafe member"):
            driver.extract_prebuilt_archive(archive, tempfile.gettempdir())
        self.assertFalse(archive.extracted)

    def test_uses_test_dc_for_test_session(self):
        instance = driver.UserDriver.__new__(driver.UserDriver)
        instance.config = {
            "apiId": 123,
            "apiHash": "api-hash",
            "databaseEncryptionKey": "database-key",
            "testDc": True,
        }
        params = instance.td_params()
        self.assertEqual(params["parameters"]["use_test_dc"], True)
        current = instance.td_params_current()
        self.assertEqual(current["use_test_dc"], True)
        self.assertEqual(current["database_encryption_key"], "database-key")

    def test_credential_check_accepts_chat_found_after_bounded_list_refresh(self):
        instance = self.lookup_driver(
            ("getChat", self.lookup_error(error_type=driver.DriverError)),
            ("chatListMain", {"@type": "ok"}),
            ("getChat", {"id": -1001}),
        )
        self.assertEqual(
            instance.resolve_chat("-1001", credential_deadline=driver.time.monotonic() + 20),
            -1001,
        )
        self.assertEqual(
            [payload["@type"] for payload, _timeout in instance.client.requests],
            ["getChat", "loadChats", "getChat"],
        )
        self.assertLessEqual(instance.client.requests[1][1], 10)

    def test_credential_check_classifies_exhausted_chat_list(self):
        exhausted = self.lookup_error("loadChats", 404, "Not Found")
        instance = self.lookup_driver(
            ("getChat", self.lookup_error()),
            ("chatListMain", exhausted),
            ("chatListArchive", exhausted),
        )
        with self.assertRaisesRegex(driver.DriverError, "exhausting") as raised:
            instance.resolve_chat("-1001", credential_deadline=driver.time.monotonic() + 20)
        self.assertEqual(
            raised.exception.diagnostic_code, driver.CREDENTIAL_STATE_MISSING_GROUP
        )

    def test_credential_check_loads_archived_chat_before_classifying_absence(self):
        instance = self.lookup_driver(
            ("getChat", self.lookup_error()),
            ("chatListMain", self.lookup_error("loadChats", 404, "Not Found")),
            ("chatListArchive", {"@type": "ok"}),
            ("getChat", {"id": -1001}),
        )
        self.assertEqual(
            instance.resolve_chat("-1001", credential_deadline=driver.time.monotonic() + 20),
            -1001,
        )
        self.assertEqual(
            [payload["@type"] for payload, _timeout in instance.client.requests],
            ["getChat", "loadChats", "loadChats", "getChat"],
        )

    def test_credential_check_preserves_list_load_timeout(self):
        list_timeout = driver.DriverError(
            "Timed out waiting for loadChats",
            tdlib_method="loadChats",
            tdlib_timed_out=True,
        )

        instance = self.lookup_driver(
            ("getChat", self.lookup_error()),
            ("chatListMain", list_timeout),
        )
        with self.assertRaises(driver.DriverError) as raised:
            instance.resolve_chat("-1001", credential_deadline=driver.time.monotonic() + 20)
        self.assertIs(raised.exception, list_timeout)
        self.assertEqual(raised.exception.diagnostic_code, "")

    def test_serve_cold_chat_timeout_has_bounded_private_startup_diagnostics(self):
        client = driver.TdClient.__new__(driver.TdClient)
        client.client, client.users, client.updates = 1, {}, []
        now = 0
        responses = [
            {"@type": "error", "@extra": "1", "code": 400, "message": "Chat not found"},
            {"@type": "updateConnectionState", "state": {"@type": "connectionStateConnecting"}},
        ]
        def receive(*_args):
            nonlocal now
            if responses:
                return driver.json.dumps(responses.pop(0)).encode()
            now = 30
            return None
        client.lib = SimpleNamespace(td_json_client_receive=receive)
        client.send = Mock(side_effect=["1", "2"])
        client.request = Mock(wraps=client.request)
        instance = driver.UserDriver.__new__(driver.UserDriver)
        instance.config, instance.bot_config, instance.client = {}, {}, client
        instance.authorize = Mock()
        events, stderr = Mock(), io.StringIO()
        with patch.object(driver, "load_config", return_value=({"apiHash": "private-config"}, {})), \
             patch.object(driver, "UserDriver", return_value=instance), \
             patch.object(driver, "write_ndjson", events), \
             patch.object(driver.time, "time", side_effect=lambda: now), \
             patch.object(driver.time, "monotonic", side_effect=lambda: now), \
             patch.object(driver.sys, "stderr", stderr):
            with self.assertRaises(driver.DriverError) as raised:
                driver.command_serve(SimpleNamespace(chat="-100987654321", timeout_ms=120000))
        self.assertEqual(str(raised.exception), "Timed out waiting for loadChats")
        self.assertEqual(raised.exception.tdlib_method, "loadChats")
        self.assertTrue(raised.exception.tdlib_timed_out)
        self.assertEqual(raised.exception.diagnostic_code, "")
        events.assert_not_called()
        self.assertEqual([call.kwargs["timeout"] for call in client.request.call_args_list], [10, 30])
        diagnostics = [driver.json.loads(line) for line in stderr.getvalue().splitlines()]
        self.assertEqual([entry["phase"] for entry in diagnostics[:2]], ["authorize", "selected-chat"])
        self.assertEqual(diagnostics[-2]["outcome"], "chat-not-found")
        self.assertEqual(diagnostics[-1], {
            "type": "startup", "phase": "selected-chat", "method": "loadChats",
            "outcome": "timeout", "elapsedMs": 30000,
            "connectionState": "connectionStateConnecting",
        })
        self.assertNotIn("-100987654321", stderr.getvalue())
        self.assertNotIn("private-config", stderr.getvalue())

    def test_serve_requires_observer_access_after_main_list_exhaustion(self):
        for archived in (True, False):
            with self.subTest(archived=archived):
                exhausted = self.lookup_error("loadChats", 404, "Not Found")
                instance = self.lookup_driver(
                    ("getChat", {"id": -1001}), ("getMe", {"id": 303}),
                    ("getChat", self.lookup_error()), ("chatListMain", exhausted),
                    ("chatListArchive", {"@type": "ok"} if archived else exhausted),
                    *([("getChat", {"id": -2002})] if archived else []),
                )
                instance.authorize = Mock()
                instance.client.set_startup_phase = Mock()
                instance.check_group_write_access = Mock(return_value=True)
                args = SimpleNamespace(chat="-1001", observe_chat=["-2002"], timeout_ms=120000 if archived else 5000)
                with patch.object(driver.time, "monotonic", return_value=100), \
                        patch.object(driver, "load_config", return_value=({}, {})), \
                        patch.object(driver, "UserDriver", return_value=instance), \
                        patch.object(driver, "write_ndjson", side_effect=StopIteration) as ready:
                    if archived:
                        with self.assertRaises(StopIteration):
                            driver.command_serve(args)
                        self.assertEqual(ready.call_args.args[0]["type"], "ready")
                        self.assertEqual(instance.check_group_write_access.call_args.args, (-2002, 303))
                    else:
                        with self.assertRaisesRegex(driver.DriverError, "exhausting"):
                            driver.command_serve(args)
                        ready.assert_not_called()
                pages = [timeout for payload, timeout in instance.client.requests if payload["@type"] == "loadChats"]
                self.assertEqual(pages, [30, 30] if archived else [5, 5])

    def test_ordinary_numeric_chat_refreshes_the_main_chat_list(self):
        instance = self.lookup_driver(
            ("getChat", self.lookup_error(error_type=driver.DriverError)),
            ("chatListMain", {"@type": "ok"}),
            ("getChat", {"id": -1001}),
        )
        self.assertEqual(instance.resolve_chat("-1001"), -1001)
        self.assertEqual(
            [payload["@type"] for payload, _timeout in instance.client.requests],
            ["getChat", "loadChats", "getChat"],
        )

    def test_numeric_chat_propagates_unrelated_tdlib_failures(self):
        failure = driver.DriverError("Timed out waiting for getChat")
        instance = self.lookup_driver(("getChat", failure))
        with self.assertRaises(driver.DriverError) as raised:
            instance.resolve_chat("-1001")
        self.assertIs(raised.exception, failure)
        self.assertEqual(raised.exception.diagnostic_code, "")

    def test_marks_sut_mentions_and_commands_with_utf16_entities(self):
        instance = driver.UserDriver.__new__(driver.UserDriver)
        instance.config = {"sutUsername": "sut_bot", "sutId": 101}
        instance.bot_config = {}
        formatted = instance.formatted_text("😀 @sut_bot hi /status@sut_bot")
        self.assertEqual(
            [entity["type"]["@type"] for entity in formatted["entities"]],
            ["textEntityTypeMention", "textEntityTypeBotCommand"],
        )
        self.assertEqual(formatted["entities"][0]["offset"], 3)
        self.assertEqual(formatted["entities"][0]["length"], 8)

    def test_normalizes_serve_messages_and_edits(self):
        known = {}
        message_id = 42 << 20
        text = "😀 a   b x"
        entities = [
            {"offset": 3, "length": 5, "type": {"@type": "textEntityTypeCode"}},
            {
                "offset": 9,
                "length": 1,
                "type": {"@type": "textEntityTypeTextUrl", "url": "https://example.com/qa"},
            },
        ]
        message = native_message({
            "@type": "messageText",
            "text": {"@type": "formattedText", "text": text, "entities": entities},
        }, message_id=message_id)
        client = observation_client({101: {"username": "sut_bot"}})
        created = driver.serve_update(
            {"@type": "updateNewMessage", "message": message}, client, known
        )
        self.assertEqual(created["kind"], "message")
        self.assertEqual(created["botApiMessageId"], 42)
        self.assertEqual(created["senderUsername"], "sut_bot")
        self.assertEqual(created["replyToMessageId"], 7)
        self.assertEqual(created["timestamp"], 123000)
        self.assertEqual(created["contentType"], "messageText")
        self.assertEqual(created["text"], text)
        self.assertEqual(created["entities"], entities)

        for edited_text, edited_entities in [
            (text, [{"offset": 3, "length": 5, "type": {"@type": "textEntityTypeBold"}}]),
            (text, []),
            ("final", [{"offset": 0, "length": 5, "type": {"@type": "textEntityTypePre"}}]),
        ]:
            with self.subTest(text=edited_text, entities=edited_entities):
                edited = driver.serve_update(
                    {
                        "@type": "updateMessageContent",
                        "chat_id": -1001,
                        "message_id": message_id,
                        "new_content": {
                            "@type": "messageText",
                            "text": {
                                "@type": "formattedText",
                                "text": edited_text,
                                "entities": edited_entities,
                            },
                        },
                    },
                    client,
                    known,
                )
                self.assertEqual(edited["kind"], "edit")
                self.assertEqual(edited["contentType"], "messageText")
                self.assertEqual(edited["text"], edited_text)
                self.assertEqual(edited["entities"], edited_entities)
                self.assertEqual(edited["senderId"], 101)
                self.assertEqual(known[(-1001, message_id)]["entities"], edited_entities)

    def test_preserves_native_content_type_and_caption_entities_in_messages_and_edits(self):
        entities = [{"offset": 3, "length": 5, "type": {"@type": "textEntityTypeCode"}}]
        message = {
            "id": 43 << 20,
            "chat_id": -1001,
            "sender_id": {"user_id": 101},
            "date": 123,
            "content": {
                "@type": "messagePhoto",
                "caption": {"@type": "formattedText", "text": "😀 a   b", "entities": entities},
            },
        }
        known = {}
        client = observation_client()
        created = driver.serve_update(
            {"@type": "updateNewMessage", "message": message}, client, known
        )
        normalized = driver.normalize_message(message)
        self.assertEqual(created["contentType"], "messagePhoto")
        self.assertEqual(created["text"], "😀 a   b")
        self.assertEqual(created["entities"], entities)
        self.assertEqual(normalized["entities"], entities)
        self.assertIs(normalized["raw"], message)
        edited = driver.serve_update(
            {
                "@type": "updateMessageContent",
                "chat_id": -1001,
                "message_id": message["id"],
                "new_content": {
                    "@type": "messageVideo",
                    "caption": {"@type": "formattedText", "text": "😀 a   b", "entities": []},
                },
            },
            client,
            known,
        )
        self.assertEqual(edited["contentType"], "messageVideo")
        self.assertEqual(known[(-1001, message["id"])]["contentType"], "messageVideo")
        self.assertEqual(edited["text"], "😀 a   b")
        self.assertEqual(edited["entities"], [])

    def test_requires_explicit_entity_vectors_for_text_and_captions(self):
        for content_type, field in [("messageText", "text"), ("messagePhoto", "caption")]:
            for kind in ("message", "edit"):
                with self.subTest(content_type=content_type, kind=kind):
                    formatted = {"@type": "formattedText", "text": "plain", "entities": []}
                    content = {"@type": content_type, field: formatted}
                    message = {
                        "id": 44 << 20,
                        "chat_id": -1001,
                        "sender_id": {"user_id": 101},
                        "content": content,
                    }
                    known = {}
                    client = observation_client()
                    created = driver.serve_update(
                        {"@type": "updateNewMessage", "message": message}, client, known
                    )
                    self.assertEqual(created["text"], "plain")
                    self.assertEqual(created["entities"], [])

                    del formatted["entities"]
                    update = (
                        {"@type": "updateNewMessage", "message": message}
                        if kind == "message"
                        else {
                            "@type": "updateMessageContent",
                            "chat_id": -1001,
                            "message_id": message["id"],
                            "new_content": content,
                        }
                    )
                    with self.assertRaisesRegex(KeyError, "entities"):
                        driver.serve_update(update, client, known)
                    self.assertEqual(known[(-1001, message["id"])]["entities"], [])

    def test_ignores_unknown_edit_in_serve_mode(self):
        event = driver.serve_update(
            {
                "@type": "updateMessageContent",
                "chat_id": -1001,
                "message_id": 99,
                "new_content": {},
            },
            observation_client(),
            {},
        )

        self.assertIsNone(event)

    def test_preserves_rich_tree_revisions_and_clears_it_on_plain_replacement(self):
        known = {}
        client = observation_client()
        message_id = 45 << 20
        rich = {
            "@type": "richMessage", "is_full": True, "is_rtl": False,
            "blocks": [{"@type": "pageBlockParagraph", "text": {
                "@type": "richTextUrl", "url": "https://example.com/qa", "is_cached": False,
                "text": {"@type": "richTextSpoiler", "text": {
                    "@type": "richTextMathematicalExpression", "expression": "x",
                }},
            }}],
        }
        content = {"@type": "messageRichMessage", "message": rich}
        created = driver.serve_update({"@type": "updateNewMessage", "message": {
            "id": message_id, "chat_id": -1001, "sender_id": {"user_id": 101},
            "content": content,
        }}, client, known)
        self.assertEqual(created["richMessage"], rich)
        self.assertEqual(created["text"], "x")
        self.assertEqual(created["entities"], [])
        replacement = {**rich, "blocks": [{
            "@type": "pageBlockParagraph", "text": {
                "@type": "richTextCustomEmoji", "custom_emoji_id": "5368324170671202286",
                "alternative_text": "😀",
            },
        }]}
        for next_content, expected_text, expected_rich in [
            ({"@type": "messageRichMessage", "message": replacement}, "😀", replacement),
            ({"@type": "messageText", "text": {"text": "final", "entities": []}}, "final", None),
            ({"@type": "messageUnsupported"}, "", None),
        ]:
            with self.subTest(content_type=next_content["@type"]):
                edited = driver.serve_update({
                    "@type": "updateMessageContent", "chat_id": -1001,
                    "message_id": message_id,
                    "new_content": next_content,
                }, client, known)
                self.assertEqual(edited["richMessage"], expected_rich)
                self.assertEqual(edited["text"], expected_text)
                self.assertEqual(edited["botApiMessageId"], 45)
                self.assertEqual(known[(-1001, message_id)]["richMessage"], expected_rich)


class RichObservationTest(unittest.TestCase):
    def test_serve_hydrates_selected_chat_messages_and_edits_before_emitting(self):
        partial = rich_content("preview", full=False)
        plain = {"@type": "messageText", "text": {"text": "plain replacement", "entities": []}}
        updates = [
            {"@type": "updateNewMessage", "message": native_message(partial, chat_id=-2002)},
            {"@type": "updateNewMessage", "message": native_message(partial)},
            {"@type": "updateMessageContent", "chat_id": -1001,
             "message_id": 42 << 20, "new_content": partial},
            {"@type": "updateMessageContent", "chat_id": -1001,
             "message_id": 42 << 20, "new_content": plain},
        ]
        raw_updates = deepcopy(updates)
        pending = list(updates)
        full = [rich_content(text)["message"] for text in ("full send", "full edit")]
        client = observation_client({101: {"username": "sut_bot"}})
        responses = iter(full)

        def request(payload, timeout=20):
            if payload["@type"] == "getMe":
                return {"id": 303}
            self.assertEqual(payload, {
                "@type": "getFullRichMessage", "chat_id": -1001, "message_id": 42 << 20,
            })
            return next(responses)

        client.request.side_effect = request
        client.next_update = lambda timeout: pending.pop(0) if pending else None
        instance = SimpleNamespace(
            client=client, authorize=lambda *_: None, resolve_chat=lambda *_: -1001,
            check_group_write_access=Mock(return_value=True),
        )
        events = []
        with patch.object(driver, "load_config", return_value=({}, {})), \
                patch.object(driver, "UserDriver", return_value=instance), \
                patch.object(driver, "write_ndjson", side_effect=events.append), \
                patch.object(driver.sys, "stdin", io.StringIO("")), \
                patch.object(driver.select, "select", side_effect=lambda *_: (
                    [] if pending else [driver.sys.stdin], [], []
                )):
            driver.command_serve(SimpleNamespace(chat="-1001", timeout_ms=1000))

        observed = [event["update"] for event in events if event["type"] == "update"]
        self.assertEqual([event["kind"] for event in observed], ["message", "edit", "edit"])
        self.assertEqual([event["text"] for event in observed], ["full send", "full edit", "plain replacement"])
        self.assertEqual([event["richMessage"] for event in observed], [*full, None])
        for event in observed:
            self.assertEqual((event["chatId"], event["messageId"], event["senderId"]), (-1001, 42 << 20, 101))
            self.assertEqual(event["senderUsername"], "sut_bot")
            self.assertEqual(event["replyToMessageId"], 7)
        self.assertEqual([call.args[0]["@type"] for call in client.request.call_args_list],
                         ["getMe", "getFullRichMessage", "getFullRichMessage"])
        self.assertEqual(updates, raw_updates)

    def test_same_message_id_in_different_chats_keeps_its_own_edit_and_fetch(self):
        client = observation_client()
        known = {}
        for chat_id, sender_id in [(-1001, 101), (-2002, 202)]:
            driver.serve_update({
                "@type": "updateNewMessage",
                "message": native_message(rich_content(str(chat_id)), chat_id=chat_id, sender_id=sender_id),
            }, client, known)
        other = deepcopy(known[(-2002, 42 << 20)])
        full = rich_content("updated first chat")["message"]
        client.request.side_effect = None
        client.request.return_value = full
        edited = driver.serve_update({
            "@type": "updateMessageContent", "chat_id": -1001, "message_id": 42 << 20,
            "new_content": rich_content("preview", full=False),
        }, client, known)

        client.request.assert_called_once_with({
            "@type": "getFullRichMessage", "chat_id": -1001, "message_id": 42 << 20,
        })
        self.assertEqual((edited["kind"], edited["chatId"], edited["senderId"]), ("edit", -1001, 101))
        self.assertEqual(edited["richMessage"], full)
        self.assertEqual(known[(-1001, 42 << 20)]["text"], "updated first chat")
        self.assertEqual(known[(-2002, 42 << 20)], other)

    def test_failed_or_incomplete_fetch_does_not_commit_a_partial_observation(self):
        for kind in ("message", "edit"):
            for outcome in ("request-error", "incomplete", "wrong-type"):
                with self.subTest(kind=kind, outcome=outcome):
                    client = observation_client()
                    known = {}
                    if kind == "edit":
                        driver.serve_update({"@type": "updateNewMessage", "message": native_message(
                            rich_content("previous complete content"),
                        )}, client, known)
                    before = deepcopy(known)
                    if outcome == "request-error":
                        client.request.side_effect = driver.DriverError("synthetic lookup failure")
                    else:
                        client.request.side_effect = None
                        client.request.return_value = (
                            rich_content("still partial", full=False)["message"]
                            if outcome == "incomplete" else {"@type": "ok"}
                        )
                    partial = rich_content("preview", full=False)
                    update = (
                        {"@type": "updateNewMessage", "message": native_message(partial)}
                        if kind == "message" else {
                            "@type": "updateMessageContent", "chat_id": -1001,
                            "message_id": 42 << 20, "new_content": partial,
                        }
                    )
                    with self.assertRaises(driver.DriverError):
                        driver.serve_update(update, client, known)
                    self.assertEqual(known, before)
                    self.assertFalse(partial["message"]["is_full"])

    def test_full_fetch_preserves_native_update_fifo_on_success_and_failure(self):
        for failed in (False, True):
            with self.subTest(failed=failed):
                client = driver.TdClient.__new__(driver.TdClient)
                client.users = {}
                earlier = {"@type": "updateChatAction", "chat_id": -1001}
                other = {"@type": "updateNewMessage", "message": native_message(
                    rich_content("other chat"), chat_id=-2002, sender_id=202,
                )}
                later = {
                    "@type": "updateMessageContent", "chat_id": -1001,
                    "message_id": 42 << 20, "new_content": {
                        "@type": "messageText", "text": {"text": "later plain edit", "entities": []},
                    },
                }
                client.updates = [earlier]
                client.send = Mock(return_value="full-request")
                response = (
                    {"@type": "error", "code": 400, "message": "synthetic lookup failure"}
                    if failed else rich_content("fetched snapshot")["message"]
                )
                client.receive = Mock(side_effect=[other, later, {**response, "@extra": "full-request"}])
                known = {}
                driver.serve_update({"@type": "updateNewMessage", "message": native_message(
                    rich_content("original"),
                )}, client, known)
                partial_edit = {
                    "@type": "updateMessageContent", "chat_id": -1001,
                    "message_id": 42 << 20, "new_content": rich_content("preview", full=False),
                }
                if failed:
                    with self.assertRaisesRegex(driver.DriverError, "synthetic lookup failure"):
                        driver.serve_update(partial_edit, client, known)
                    self.assertEqual(known[(-1001, 42 << 20)]["text"], "original")
                else:
                    event = driver.serve_update(partial_edit, client, known)
                    self.assertEqual((event["kind"], event["text"]), ("edit", "fetched snapshot"))
                client.send.assert_called_once_with({
                    "@type": "getFullRichMessage", "chat_id": -1001, "message_id": 42 << 20,
                })
                for expected in (earlier, other, later):
                    update = client.next_update()
                    self.assertIs(update, expected)
                    driver.serve_update(update, client, known)
                self.assertEqual(client.updates, [])
                self.assertEqual(known[(-1001, 42 << 20)]["text"], "later plain edit")
                self.assertIsNone(known[(-1001, 42 << 20)]["richMessage"])
                self.assertEqual(known[(-2002, 42 << 20)]["senderId"], 202)


class ServeTargetTest(unittest.TestCase):
    def test_serves_dm_group_and_forum_without_losing_observed_topic(self):
        client = observation_client()
        client.request.side_effect = None
        client.request.return_value = {"id": 303}
        client.next_update = lambda timeout: None
        def send(chat_id, text, reply_to=None, forum_topic_id=None):
            message = native_message({"@type": "messageText", "text": {"text": text, "entities": []}}, chat_id=chat_id, sender_id=303)
            if forum_topic_id is not None:
                message["topic_id"] = {"@type": "messageTopicForum", "forum_topic_id": forum_topic_id}
            return message
        instance = SimpleNamespace(client=client, authorize=lambda *_: None,
            resolve_chat=lambda value, *, credential_deadline=None, page_timeout=10: int(value), check_group_write_access=Mock(return_value=True),
            send_text=Mock(side_effect=send))
        commands = [
            {"id": "1", "method": "send", "text": "dm", "chatId": "200"},
            {"id": "2", "method": "send", "text": "group"},
            {"id": "3", "method": "send", "text": "forum", "chatId": "-2002", "forumTopicId": 42},
            {"id": "4", "method": "cleanup-private-forum"},
            {"id": "5", "method": "send", "text": "invalid", "forumTopicId": True},
        ]
        events = []
        with patch.object(driver, "load_config", return_value=({}, {})), \
                patch.object(driver, "UserDriver", return_value=instance), \
                patch.object(driver, "cleanup_forum", return_value={"ok": True, "status": "deleted"}) as cleanup, \
                patch.object(driver, "write_ndjson", side_effect=events.append), \
                patch.object(driver.sys, "stdin", io.StringIO("\n".join(driver.json.dumps(value) for value in commands))), \
                patch.object(driver.select, "select", side_effect=lambda *_: ([driver.sys.stdin], [], [])):
            driver.command_serve(SimpleNamespace(chat="-1001", observe_chat=["-2002"], timeout_ms=1000))
        sent = [event["result"] for event in events if "result" in event and "chatId" in event["result"]]
        self.assertEqual([value["chatId"] for value in sent], [200, -1001, -2002])
        self.assertEqual([value["senderId"] for value in sent], [303, 303, 303])
        self.assertEqual(sent[-1]["forumTopicId"], 42)
        self.assertIn("positive integer", events[-1]["error"])
        self.assertEqual(instance.send_text.call_count, 3)
        cleanup.assert_called_once_with(instance, driver.STATE_DIR / "owned-private-forum.json", False)
        self.assertEqual([call.args[0] for call in instance.check_group_write_access.call_args_list], [-1001, -2002, 200])


class GroupWriteAccessTest(unittest.TestCase):
    def make_driver(self, status, default=True, boosts=None, kind="chatTypeSupergroup", active=True):
        instance = driver.UserDriver.__new__(driver.UserDriver)
        requests = []
        class Client:
            users = {}

            def next_update(self, timeout):
                return None

            def request(self, payload, timeout=20):
                requests.append(payload)
                return {
                    "getChat": {"type": {"@type": kind, "supergroup_id": 1, "basic_group_id": 1, "is_channel": False}, "permissions": {"can_send_basic_messages": default}},
                    "getChatMember": {"status": status},
                    "getSupergroupFullInfo": boosts or {},
                    "getBasicGroup": {"is_active": active},
                    "getMe": {"id": 123},
                }[payload["@type"]]
        instance.client = Client()
        return instance, requests

    def test_effective_group_text_permissions(self):
        cases = [
            ({"@type": "chatMemberStatusMember"}, True, None, True),
            ({"@type": "chatMemberStatusMember"}, False, None, False),
            ({"@type": "chatMemberStatusMember"}, None, None, False),
            ({"@type": "chatMemberStatusLeft"}, True, None, False),
            ({"@type": "chatMemberStatusBanned"}, True, None, False),
            ({"@type": "chatMemberStatusCreator", "is_member": False}, True, None, False),
            ({"@type": "chatMemberStatusCreator", "is_member": True}, False, None, True),
            ({"@type": "chatMemberStatusAdministrator"}, False, None, True),
            ({"@type": "chatMemberStatusRestricted", "is_member": False, "permissions": {"can_send_basic_messages": True}}, True, None, False),
            ({"@type": "chatMemberStatusRestricted", "is_member": True, "permissions": {}}, True, None, False),
            ({"@type": "chatMemberStatusRestricted", "is_member": True, "permissions": {"can_send_basic_messages": False}}, True, None, False),
            ({"@type": "chatMemberStatusRestricted", "is_member": True, "permissions": {"can_send_basic_messages": True}}, True, None, True),
            ({"@type": "chatMemberStatusRestricted", "is_member": True, "permissions": {"can_send_basic_messages": True}}, False, None, False),
            ({"@type": "chatMemberStatusMember"}, False, {"unrestrict_boost_count": 2, "my_boost_count": 2}, True),
            ({"@type": "chatMemberStatusMember"}, False, {"unrestrict_boost_count": 2, "my_boost_count": 1}, False),
            ({"@type": "chatMemberStatusMember"}, False, {"unrestrict_boost_count": 0, "my_boost_count": 0}, False),
        ]
        for status, default, boosts, allowed in cases:
            with self.subTest(status=status, default=default, boosts=boosts):
                instance, requests = self.make_driver(status, default, boosts)
                if allowed:
                    self.assertTrue(instance.check_group_write_access(-1001, 123))
                else:
                    with self.assertRaisesRegex(driver.DriverError, "credential pool owner"):
                        instance.check_group_write_access(-1001, 123)
                self.assertTrue(all(p["@type"].startswith("get") for p in requests))

    def test_inactive_basic_group_is_not_writable_even_for_creator(self):
        instance, _ = self.make_driver({"@type": "chatMemberStatusCreator", "is_member": True}, kind="chatTypeBasicGroup", active=False)
        with self.assertRaisesRegex(driver.DriverError, "inactive"):
            instance.check_group_write_access(-1001, 123)

    def test_private_chat_does_not_claim_group_permission(self):
        instance, requests = self.make_driver({}, kind="chatTypePrivate")
        self.assertFalse(instance.check_group_write_access(123, 123))
        self.assertEqual(len(requests), 1)

    def test_denied_tester_never_announces_ready_or_sends(self):
        from unittest.mock import patch
        import argparse
        import io
        instance, requests = self.make_driver({"@type": "chatMemberStatusLeft"})
        instance.authorize = lambda args: None
        instance.client.set_startup_phase = Mock()
        instance.resolve_chat = lambda chat: -1001
        emitted = []
        with patch.object(driver, "load_config", return_value=({}, {})), patch.object(driver, "UserDriver", return_value=instance), patch.object(driver, "write_ndjson", side_effect=emitted.append), patch.object(driver.sys, "stdin", io.StringIO("")), patch.object(driver.select, "select", return_value=([driver.sys.stdin], [], [])):
            with self.assertRaisesRegex(driver.DriverError, "not an active member"):
                driver.command_serve(argparse.Namespace(timeout_ms=1000, chat="-1001"))
        self.assertEqual(emitted, [])
        self.assertNotIn("sendMessage", [p["@type"] for p in requests])

class TextQuoteTest(unittest.TestCase):
    def test_rich_source_quotes_through_rich_texts_with_source_bold(self):
        quote = driver.UserDriver.input_text_quote("Linen, 4890", 24, [(0, 5)], True)
        self.assertEqual(quote["text"]["text"], "")
        self.assertEqual(quote["position"], 24)
        self.assertEqual(quote["rich_texts"], [{"@type": "richTexts", "texts": [
            {"@type": "richTextBold", "text": {"@type": "richTextPlain", "text": "Linen"}},
            {"@type": "richTextPlain", "text": ", 4890"},
        ]}])

    def test_plain_source_quotes_text_with_bold_entities(self):
        quote = driver.UserDriver.input_text_quote("Linen, 4890", 3, [(0, 5)], False)
        self.assertEqual(quote["text"]["text"], "Linen, 4890")
        self.assertEqual(quote["text"]["entities"][0]["type"], {"@type": "textEntityTypeBold"})
        self.assertNotIn("rich_texts", quote)

    def test_plain_quote_bold_offsets_are_utf16_units(self):
        quote = driver.UserDriver.input_text_quote("\U0001F600Linen", 0, [(1, 5)], False)
        self.assertEqual(quote["text"]["entities"][0]["offset"], 2)
        self.assertEqual(quote["text"]["entities"][0]["length"], 5)


if __name__ == "__main__":
    unittest.main()
