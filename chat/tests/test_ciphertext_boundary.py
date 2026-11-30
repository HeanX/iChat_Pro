"""P4 Test T07 (#188) — server-side ciphertext boundary audit, as executable checks.

Acceptance criterion: **no message plaintext, private key, or file-key plaintext
ever reaches server storage, API responses, or logs.**

The audit report (``docs/phase4/ciphertext-boundary-audit.md``) describes the
test scope and the checks still needed in a representative environment.

Four boundaries are covered:

1. **Storage** — a sensitive-name check covers declared chat and account model
   fields, with structural assertions for selected message, key and file models.
2. **API** — selected HTTP endpoints are checked for ciphertext, public key
   material and recipient-scoped wrapped file keys.
3. **Logs** — captured records cover the selected validation and provider failures.
4. **Media** — Django's debug URLconf serves avatars and leaves file downloads
   to the authenticated API.

Run::

    .\\.venv\\Scripts\\python.exe manage.py test chat.tests.test_ciphertext_boundary
"""

import base64
import json
import logging

from django.contrib.auth import get_user_model
from django.test import Client, SimpleTestCase, TestCase

from accounts.models import UserPublicKey
from chat.models import (
    Conversation,
    ConversationMember,
    EncryptedFile,
    EncryptedFileChunk,
    EncryptedFileKey,
    EncryptedMessage,
    GroupMessage,
    GroupMessageRecipient,
    UserLLMConfig,
)

User = get_user_model()

B64_12 = "AAAAAAAAAAAAAAAA"
B64_16 = "AAAAAAAAAAAAAAAAAAAAAA=="
CT = "Y2lwaGVydGV4dA=="  # base64("ciphertext")


def _b64(text):
    return base64.b64encode(text.encode()).decode()


# ---------------------------------------------------------------------------
# Boundary 1 — storage schema
# ---------------------------------------------------------------------------
#
# Every column is listed with the reason it is allowed to exist. A column that
# is not listed here (or is listed as forbidden-but-present) fails the audit.
# The categories:
#
#   non_secret   routing / metadata / enum / counters / timestamps
#   ciphertext   AES-GCM ciphertext, base64 text
#   nonce        AES-GCM nonce, base64 text
#   auth_tag     AES-GCM authentication tag, base64 text
#   public_key   ECDH/ECIES public key material (not secret by definition)
#   fingerprint  SHA-256 of a public key
#   wrapped_key  per-holder file key wrapped with the holder's public key
#   opaque_ref   server-side storage path / handle, no content
#   user_input   operator- or user-authored prose stored for non-E2EE purposes
#                (supporting docs: see report §4 "residual plaintext surface")
#
# Field-name fragments that must NEVER appear in a model field name.
FORBIDDEN_FIELD_FRAGMENTS = (
    "plaintext",
    "cleartext",
    "private_key",
    "secret_key",
    "identity_private",
)

MESSAGE_MODELS = (
    EncryptedMessage,
    GroupMessage,
    GroupMessageRecipient,
)

FILE_MODELS = (
    EncryptedFile,
    EncryptedFileChunk,
    EncryptedFileKey,
)

EXPECTED_FORBIDDEN_ABSENT = {
    EncryptedMessage: {"plaintext", "text", "content", "body", "message", "decrypted"},
    GroupMessage: {"plaintext", "ciphertext", "nonce", "auth_tag", "text", "content", "body"},
    GroupMessageRecipient: {"plaintext", "text", "content", "body", "decrypted"},
    EncryptedFile: {"plaintext", "file_key", "key", "filename", "name", "content"},
    EncryptedFileChunk: {"plaintext", "key", "content", "data"},
    EncryptedFileKey: {"plaintext", "file_key", "key", "raw_key"},
    UserPublicKey: {"private_key", "identity_private_key", "secret"},
}


def _field_names(model):
    return {f.name for f in model._meta.get_fields() if getattr(f, "concrete", False)}


class StorageSchemaBoundaryTests(TestCase):
    """Check the declared schema for fields that can hold raw key or message material."""

    def test_no_forbidden_field_fragment_in_any_chat_or_accounts_model(self):
        from accounts import models as accounts_models
        from chat import models as chat_models

        offenders = []
        for module in (chat_models, accounts_models):
            for name in dir(module):
                candidate = getattr(module, name)
                meta = getattr(candidate, "_meta", None)
                if meta is None or not hasattr(meta, "fields"):
                    continue
                for field in meta.get_fields():
                    if not getattr(field, "concrete", False):
                        continue
                    lowered = field.name.lower()
                    for fragment in FORBIDDEN_FIELD_FRAGMENTS:
                        if fragment in lowered:
                            offenders.append(
                                f"{module.__name__}.{name}.{field.name} matches {fragment!r}"
                            )
        self.assertEqual(offenders, [], "Plaintext/private-key shaped columns found")

    def test_message_and_file_models_have_no_free_text_content_column(self):
        discovered = []
        for model in MESSAGE_MODELS + FILE_MODELS + (UserPublicKey,):
            names = _field_names(model)
            forbidden = EXPECTED_FORBIDDEN_ABSENT.get(model, set())
            discovered.extend(
                f"{model.__name__}.{name}" for name in sorted(names & forbidden)
            )
        self.assertEqual(
            discovered,
            [],
            "Model exposes a column that could hold message/file plaintext",
        )

    def test_group_message_holds_no_ciphertext_itself(self):
        """Ciphertext lives only on GroupMessageRecipient (one row per member)."""
        names = _field_names(GroupMessage)
        self.assertNotIn("ciphertext", names)
        self.assertNotIn("nonce", names)
        self.assertNotIn("auth_tag", names)
        self.assertIn("ciphertext", _field_names(GroupMessageRecipient))

    def test_encrypted_file_key_is_wrapped_per_holder_not_shared(self):
        """The key column holds one wrapped key per holder, never a shared raw key.

        Asserted structurally -- the unique constraint and the per-holder
        foreign key -- rather than by reading the model's docstring, which
        would let a comment edit turn this test red or green without any
        change in what the database actually enforces.
        """
        field = EncryptedFileKey._meta.get_field("encrypted_file_key")
        self.assertTrue(field.name.startswith("encrypted_"), field.name)
        self.assertNotIn("raw", field.name)

        holder = EncryptedFileKey._meta.get_field("holder")
        self.assertTrue(holder.many_to_one)  # FK to the holder, not a shared blob

        constraints = {
            c.name: c for c in EncryptedFileKey._meta.constraints
        }
        self.assertIn("unique_file_key_per_holder", constraints)
        unique = constraints["unique_file_key_per_holder"]
        self.assertEqual(
            [f for f in unique.fields], ["file", "holder"],
            "a shared raw key would not need one row per (file, holder)",
        )

    def test_user_public_key_stores_no_private_material(self):
        names = _field_names(UserPublicKey)
        self.assertIn("identity_public_key", names)
        self.assertNotIn("private_key", names)
        self.assertNotIn("identity_private_key", names)


# ---------------------------------------------------------------------------
# Boundary 2 — API responses
# ---------------------------------------------------------------------------


def _create_private_pair():
    alice = User.objects.create_user(username="alice", password="pw")
    bob = User.objects.create_user(username="bob", password="pw")
    conversation = Conversation.objects.create(type=Conversation.Type.SINGLE)
    ConversationMember.objects.create(conversation=conversation, user=alice)
    ConversationMember.objects.create(conversation=conversation, user=bob)
    return alice, bob, conversation


def _assert_no_secret_material(testcase, payload, forbidden_values):
    """Assert none of ``forbidden_values`` appears anywhere in ``payload``."""
    if isinstance(payload, (dict, list)):
        serialized = json.dumps(payload, ensure_ascii=False)
    else:
        serialized = str(payload)
    for needle in forbidden_values:
        testcase.assertNotIn(needle, serialized)


class ApiResponseBoundaryTests(TestCase):
    """Check HTTP ciphertext and wrapped file-key response boundaries."""

    def setUp(self):
        self.alice, self.bob, self.conversation = _create_private_pair()
        self.client = Client()
        self.client.force_login(self.alice)

    def _private_message(self, plaintext_marker):
        return EncryptedMessage.objects.create(
            conversation=self.conversation,
            sender=self.alice,
            receiver=self.bob,
            message_type=EncryptedMessage.MessageType.TEXT,
            ciphertext=_b64(plaintext_marker),  # already-encrypted stand-in
            nonce=B64_12,
            auth_tag=B64_16,
            algorithm="AES-256-GCM",
            sender_key_version=1,
            receiver_key_version=1,
            client_message_id="client-1",
        )

    def test_message_history_returns_ciphertext_and_no_plaintext_field(self):
        message = self._private_message("TOP-SECRET-HISTORY")
        response = self.client.get(f"/api/conversations/{self.conversation.pk}/messages/")
        self.assertEqual(response.status_code, 200)
        body = response.json()
        texts = json.dumps(body, ensure_ascii=False)
        # The server only ever relays the stored ciphertext column.
        self.assertNotIn("TOP-SECRET-HISTORY", texts)
        self.assertNotIn("plaintext", texts)
        returned = body["messages"][0]
        self.assertEqual(returned["ciphertext"], message.ciphertext)

    def test_file_metadata_exposes_wrapped_key_not_raw_key(self):
        ef = EncryptedFile.objects.create(
            upload_id="00000000-0000-0000-0000-000000000101",
            client_file_id="boundary-file-1",
            owner=self.alice,
            conversation=self.conversation,
            message_kind=EncryptedFile.MessageKind.FILE,
            status=EncryptedFile.Status.AVAILABLE,
            total_size_bytes=32,
            chunk_count=1,
        )
        EncryptedFileKey.objects.create(
            file=ef,
            holder=self.bob,
            sender=self.alice,
            encrypted_file_key="WRAPPED-FOR-BOB",
            nonce=B64_12,
            auth_tag=B64_16,
            algorithm="AES-256-GCM",
        )
        EncryptedFileKey.objects.create(
            file=ef,
            holder=self.alice,
            sender=self.alice,
            encrypted_file_key="WRAPPED-FOR-ALICE",
            nonce=B64_12,
            auth_tag=B64_16,
            algorithm="AES-256-GCM",
        )

        response = self.client.get(f"/api/files/{ef.pk}/")
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual(
            body["encrypted_file_key"]["encrypted_file_key"], "WRAPPED-FOR-ALICE"
        )
        # The requester must never receive another holder's wrapped key.
        # ("raw_file_key" was a needle that existed only in this assertion, so
        # it could never fail; the other holder's key is the real distinguisher.)
        _assert_no_secret_material(self, body, ["WRAPPED-FOR-BOB"])

    def test_file_key_endpoint_isolates_holders(self):
        """A holder's wrapped key is scoped to that holder, not shared."""
        ef = EncryptedFile.objects.create(
            upload_id="00000000-0000-0000-0000-000000000102",
            client_file_id="boundary-file-2",
            owner=self.alice,
            conversation=self.conversation,
            message_kind=EncryptedFile.MessageKind.FILE,
            status=EncryptedFile.Status.AVAILABLE,
            total_size_bytes=32,
            chunk_count=1,
        )
        EncryptedFileKey.objects.create(
            file=ef, holder=self.alice, sender=self.alice,
            encrypted_file_key="ALICE-ONLY", nonce=B64_12, auth_tag=B64_16,
        )
        EncryptedFileKey.objects.create(
            file=ef, holder=self.bob, sender=self.alice,
            encrypted_file_key="BOB-ONLY", nonce=B64_12, auth_tag=B64_16,
        )

        bob_client = Client()
        bob_client.force_login(self.bob)
        body = bob_client.get(f"/api/files/{ef.pk}/").json()
        self.assertEqual(body["encrypted_file_key"]["encrypted_file_key"], "BOB-ONLY")
        _assert_no_secret_material(self, body, ["ALICE-ONLY"])

    def test_public_key_api_exposes_public_material_only(self):
        key_bytes = b"\x04" + b"A" * 64
        UserPublicKey.objects.create(
            user=self.alice,
            identity_public_key=base64.b64encode(key_bytes).decode(),
            key_fingerprint="F" * 64,
            key_version=1,
        )
        response = self.client.get(f"/api/keys/{self.alice.pk}/")
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertIn("identity_public_key", body["key"])
        _assert_no_secret_material(
            self, body, ["private_key", "identity_private_key", "session_key"]
        )

    def test_ai_config_response_never_echoes_api_key(self):
        """The config endpoint reports *whether* a key is set, never its value.

        Read it back with GET. A POST with an empty body would hit the
        "clear the config" branch, delete the row, and answer
        ``configured: false`` -- which can never contain the key and would
        therefore pass no matter how the view is written. That is a
        tautology, not a test.
        """
        UserLLMConfig.objects.create(
            user=self.alice,
            assistant_id="ai-assistant",
            api_url="https://api.example.test/v1/chat/completions",
            api_key="sk-live-must-not-leak",
        )

        response = self.client.get("/api/ai/config/?assistant_id=ai-assistant")

        self.assertEqual(response.status_code, 200)
        body = response.json()
        # The row still exists and is reported as configured, so the response
        # path really ran instead of short-circuiting on a missing row.
        self.assertTrue(UserLLMConfig.objects.filter(user=self.alice).exists())
        self.assertTrue(body["configured"])
        self.assertTrue(body["has_api_key"])
        self.assertEqual(
            body["endpoint"], "https://api.example.test/v1/chat/completions"
        )
        # ...and the secret itself is nowhere in the body.
        self.assertNotIn("sk-live-must-not-leak", response.content.decode())
        _assert_no_secret_material(self, body, ["sk-live-must-not-leak", "fernet:"])

    def test_ai_config_stores_api_key_encrypted(self):
        config = UserLLMConfig.objects.create(
            user=self.alice,
            assistant_id="ai-assistant",
            api_url="https://api.example.test/v1/chat/completions",
            api_key="sk-live-must-not-leak",
        )
        config.refresh_from_db()
        self.assertTrue(config.api_key.startswith(UserLLMConfig.ENCRYPTED_PREFIX))
        self.assertNotIn("sk-live-must-not-leak", config.api_key)
        self.assertEqual(config.get_api_key(), "sk-live-must-not-leak")

    def test_config_api_encrypts_raw_keys_with_the_storage_prefix(self):
        from unittest.mock import patch

        fixture_key = "fernet:provider-fixture-key"
        address_info = [(None, None, None, "", ("93.184.216.34", 443))]
        with patch("chat.llm._resolve_host", return_value=address_info):
            response = self.client.post(
                "/api/ai/config/",
                data={"endpoint": "https://api.openai.com/v1/chat/completions", "api_key": fixture_key},
                content_type="application/json",
            )
        self.assertEqual(response.status_code, 200, response.content)
        self.assertTrue(response.json()["configured"])
        config = UserLLMConfig.objects.get(user=self.alice)
        self.assertNotIn(fixture_key, config.api_key)
        self.assertEqual(config.get_api_key(), fixture_key)


# ---------------------------------------------------------------------------
# Boundary 3 — logs
# ---------------------------------------------------------------------------


class LogBoundaryTests(TestCase):
    """Check log output along the covered payload and provider paths.

    An earlier revision asserted only that ``PayloadError.message`` does not
    echo the payload, and checked one provider's *source text*. Neither looks
    at a log record, so inserting ``logger.error("rejected: %s", data)`` into
    the service, or adding ``headers`` to the Anthropic branch's logger call,
    left every test green. These versions attach a real handler and fail on
    any record that contains the secret.
    """

    @staticmethod
    def _capture_all():
        """Attach a capturing handler to the root logger for the test scope."""
        handler = _CaptureHandler()
        root = logging.getLogger()
        root.addHandler(handler)
        previous = root.level
        root.setLevel(logging.DEBUG)
        return handler, root, previous

    def test_ws_rejection_does_not_log_ciphertext(self):
        """Rejecting a bad payload must not put the payload into any log record.

        Asserts on the captured *log records*, not on the exception text: the
        exception text is what the client sees, which is a different boundary.
        """
        from chat.errors import PayloadError
        from chat.services import messaging

        handler, root, previous = self._capture_all()
        self.addCleanup(root.removeHandler, handler)
        self.addCleanup(root.setLevel, previous)

        with self.assertRaises(PayloadError) as raised:
            messaging.validate_private_message(
                {
                    "conversation_id": 1,
                    "receiver_id": 2,
                    "client_message_id": "x",
                    "message_type": "text",
                    "ciphertext": "LEAK-ME-NOT",
                    "nonce": B64_12,
                    "auth_tag": B64_16,
                    "algorithm": "AES-256-GCM",
                    "sender_key_version": 1,
                    "receiver_key_version": 1,
                }
            )

        # Client-facing text names the field, never its value.
        self.assertNotIn("LEAK-ME-NOT", raised.exception.message)
        self.assertNotIn("LEAK-ME-NOT", raised.exception.code)
        # ...and nothing reached a logger.
        self.assertNotIn("LEAK-ME-NOT", handler.text)

    def test_valid_message_validation_does_not_log_the_payload(self):
        """The success path is logged as noisily as the failure path: not at all."""
        from chat.services import messaging

        handler, root, previous = self._capture_all()
        self.addCleanup(root.removeHandler, handler)
        self.addCleanup(root.setLevel, previous)

        marker = _b64("PLAINTEXT-MARKER-IN-CIPHERTEXT")
        messaging.validate_private_message(
            {
                "conversation_id": 1,
                "receiver_id": 2,
                "client_message_id": "x",
                "message_type": "text",
                "ciphertext": marker,
                "nonce": B64_12,
                "auth_tag": B64_16,
                "algorithm": "AES-256-GCM",
                "sender_key_version": 1,
                "receiver_key_version": 1,
            }
        )
        self.assertNotIn(marker, handler.text)

    def test_no_logger_call_in_chat_passes_credentials_or_payloads(self):
        """Every ``logger.*`` call in chat/ must not interpolate a secret.

        Covers all 12 call sites in ``chat/llm.py`` -- including the
        ``AnthropicMessagesProvider`` branch and the non-HTTP-error branches
        that a provider-specific test would miss -- plus the 5 in
        ``chat/views.py``. Checks the variables named in the call rather than
        the module they live in.
        """
        import inspect
        import re

        from chat import llm, views

        forbidden_args = (
            "headers",
            "self.api_key",
            "api_key",
            "data",
            "payload",
            "request.body",
            "response.content",
        )
        offenders = []
        for module in (llm, views):
            source = inspect.getsource(module)
            for lineno, line in enumerate(source.splitlines(), start=1):
                if "logger." not in line:
                    continue
                for needle in forbidden_args:
                    # Match the identifier, not a substring of a longer name.
                    if re.search(rf"\b{re.escape(needle)}\b", line):
                        offenders.append(
                            f"{module.__name__}:{lineno} interpolates {needle!r}: "
                            f"{line.strip()}"
                        )
        self.assertEqual(offenders, [], "logger call interpolates sensitive data")

    def test_provider_http_error_logs_only_status(self):
        from io import BytesIO
        from unittest.mock import patch
        from urllib.error import HTTPError

        from chat import llm

        openai = llm.OpenAICompatibleProvider.__new__(llm.OpenAICompatibleProvider)
        openai.endpoint = "https://api.example.test/v1/chat/completions"
        anthropic = llm.AnthropicMessagesProvider.__new__(llm.AnthropicMessagesProvider)
        anthropic.url = "https://api.example.test/v1/messages"
        for provider, url in ((openai, openai.endpoint), (anthropic, anthropic.url)):
            provider.api_key = "test-provider-key"
            provider.model = "test-model"
            for method in ("complete", "stream"):
                with self.subTest(provider=type(provider).__name__, method=method):
                    def provider_error(*args, **kwargs):
                        raise HTTPError(
                            url, 502, "Bad Gateway", {},
                            BytesIO(b"diagnostic from test upstream"),
                        )

                    with patch.object(llm.urllib.request, "urlopen", side_effect=provider_error):
                        with self.assertLogs(llm.__name__, level="ERROR") as logs:
                            with self.assertRaisesRegex(RuntimeError, "502"):
                                result = getattr(provider, method)(messages=[])
                                if method == "stream":
                                    list(result)
                    self.assertTrue(any("502" in line for line in logs.output))
                    self.assertFalse(any("diagnostic from test upstream" in line for line in logs.output))
                    self.assertFalse(any(provider.api_key in line for line in logs.output))


    def test_ai_view_logs_provider_failure_type_without_diagnostics(self):
        from unittest.mock import Mock, patch

        from asgiref.sync import async_to_sync

        # Exercise the view and streaming adapter with a local provider double.
        fixture_detail = "diagnostic text from the local provider fixture"
        provider = Mock()
        provider.complete.side_effect = ValueError(fixture_detail)

        def failing_stream(**kwargs):
            yield "first fixture chunk"
            raise RuntimeError(fixture_detail)

        provider.stream.side_effect = failing_stream
        self.client.force_login(get_user_model().objects.create_user(username="log-view-fixture"))

        async def stream_bytes(response):
            return b"".join([chunk async for chunk in response.streaming_content])

        with patch("chat.llm.get_llm_provider", return_value=provider):
            for streaming, status, exception in (
                (False, 500, "ValueError"),
                (True, 200, "RuntimeError"),
            ):
                with self.subTest(streaming=streaming):
                    with self.assertLogs("chat.views", level="ERROR") as logs:
                        response = self.client.post(
                            "/api/ai/chat/",
                            data={"message": "fixture prompt", "stream": streaming},
                            content_type="application/json",
                        )
                        self.assertEqual(response.status_code, status)
                        body = async_to_sync(stream_bytes)(response) if streaming else response.content
                    self.assertIn(b"AI assistant service failed.", body)
                    if streaming:
                        self.assertIn(b"first fixture chunk", body)
                    self.assertNotIn(fixture_detail.encode(), body)
                    self.assertIn(exception, logs.output[0])
                    self.assertNotIn(fixture_detail, "\n".join(logs.output))
                    self.assertTrue(all(record.exc_info is None for record in logs.records))


class MediaRouteBoundaryTests(SimpleTestCase):
    """Development and production keep private uploads on the authenticated API."""

    def _public_media_routes(self, *, debug):
        from importlib.util import module_from_spec, spec_from_file_location

        from django.views.static import serve

        from ichat_pro import urls

        # Load a separate URLconf since DEBUG is read when the patterns are built.
        spec = spec_from_file_location("ichat_pro._test_media_urls", urls.__file__)
        config = module_from_spec(spec)
        with self.settings(DEBUG=debug, MEDIA_URL="/media/"):
            spec.loader.exec_module(config)
        return [pattern for pattern in config.urlpatterns
                if getattr(pattern, "callback", None) is serve]

    def test_debug_serves_only_avatar_media(self):
        from pathlib import Path

        from django.conf import settings

        routes = self._public_media_routes(debug=True)
        self.assertEqual(len(routes), 1)
        resolved = routes[0].resolve("media/avatars/avatar.png")
        self.assertIsNotNone(resolved)
        self.assertEqual(Path(resolved.kwargs["document_root"]), Path(settings.MEDIA_ROOT) / "avatars")
        self.assertIsNone(routes[0].resolve("media/uploads/fixture.bin"))

    def test_production_has_no_django_media_route(self):
        self.assertEqual(self._public_media_routes(debug=False), [])


class _CaptureHandler(logging.Handler):
    def __init__(self):
        super().__init__()
        self.records = []

    @property
    def text(self):
        return "\n".join(record.getMessage() for record in self.records)

    def emit(self, record):
        self.records.append(record)
