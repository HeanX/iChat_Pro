import json
import os
import socket
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.test import SimpleTestCase, TestCase

from chat.llm import (
    ANTHROPIC_DEFAULT_MODEL,
    AnthropicMessagesProvider,
    OpenAICompatibleProvider,
    _content_to_text,
    _provider_opener,
    _provider_url,
    normalize_chat_completions_endpoint,
)
from chat.models import UserLLMConfig


PUBLIC_ADDR_INFO = [
    (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443)),
]


class LlmEndpointNormalizationTests(SimpleTestCase):
    @patch.dict(os.environ, {"LLM_ALLOWED_HOSTS": ""})
    @patch("chat.llm._resolve_host", return_value=PUBLIC_ADDR_INFO)
    def test_public_provider_bases_and_explicit_paths(self, _resolve):
        for path, chat, catalog in (
            ("", "/v1/chat/completions", "/v1/models"),
            ("/v1", "/v1/chat/completions", "/v1/models"),
            ("/api/v1/", "/api/v1/chat/completions", "/api/v1/models"),
            ("/v1/chat/completions", "/v1/chat/completions", "/v1/models"),
            ("/v1/models", "/v1/chat/completions", "/v1/models"),
            ("/custom/chat", "/custom/chat", "/custom/chat/models"),
        ):
            root = "https://www.poke2api.com"
            with self.subTest(path=path):
                provider = OpenAICompatibleProvider(endpoint=root + path, api_key="test", model="demo")
                self.assertEqual(provider.endpoint, root + chat)
                self.assertEqual(_provider_url(root + path, catalog=True), root + catalog)
        for path in ("/v1", "/v1/messages"):
            provider = AnthropicMessagesProvider("test", "https://api.anthropic.com" + path)
            self.assertEqual(provider.url, "https://api.anthropic.com/v1/messages")

    @patch.dict(os.environ, {"LLM_ALLOWED_HOSTS": ""})
    @patch("chat.llm._resolve_host", return_value=PUBLIC_ADDR_INFO)
    @patch("chat.llm.socket.create_connection", side_effect=OSError("offline"))
    def test_provider_connection_dials_validated_address(self, connect, _resolve):
        from urllib.error import URLError

        with self.assertRaises(URLError):
            _provider_opener().open("https://provider.example/v1/models", timeout=5)
        connect.assert_called_once_with(("93.184.216.34", 443), 5, None)

    @patch("chat.llm._resolve_host", return_value=PUBLIC_ADDR_INFO)
    def test_explicit_operator_host_policy_is_preserved(self, _resolve):
        with patch.dict(os.environ, {"LLM_ALLOWED_HOSTS": "custom.example"}):
            normalize_chat_completions_endpoint("https://custom.example/v1")
            with self.assertRaises(ValueError):
                normalize_chat_completions_endpoint("https://unlisted.example/v1")

    @patch("chat.llm._resolve_host", return_value=PUBLIC_ADDR_INFO)
    def test_4router_preset_endpoint_is_allowed(self, _mock_getaddrinfo):
        endpoint = "https://4router.net/v1/chat/completions"

        self.assertEqual(normalize_chat_completions_endpoint(endpoint), endpoint)

    @patch("chat.llm._resolve_host", return_value=PUBLIC_ADDR_INFO)
    def test_openai_compatible_endpoint_path_is_preserved(self, _mock_getaddrinfo):
        endpoint = normalize_chat_completions_endpoint(
            "https://dashscope.aliyuncs.com/compatible-mode/v1"
        )

        self.assertEqual(
            endpoint,
            "https://dashscope.aliyuncs.com/compatible-mode/v1",
        )

    def test_stream_falls_back_when_provider_returns_no_content_deltas(self):
        provider = OpenAICompatibleProvider.__new__(OpenAICompatibleProvider)
        provider.model = "claude-test"
        provider.api_key = "sk-test"
        provider.endpoint = "https://4router.net/v1/chat/completions"
        provider._stream_request = lambda _payload: iter([
            {"choices": [{"delta": {"role": "assistant"}}]},
            {"choices": [{"finish_reason": "stop"}]},
        ])
        provider._request = lambda _payload: "fallback response"

        chunks = list(provider.stream(messages=[{"role": "user", "content": "hi"}]))

        self.assertEqual(chunks, ["fallback response"])

    def test_content_block_list_is_extracted_as_text(self):
        self.assertEqual(
            _content_to_text([
                {"type": "text", "text": "hello"},
                {"type": "text", "text": " world"},
            ]),
            "hello world",
        )


class AiConfigViewTests(TestCase):
    def setUp(self):
        self.user = get_user_model().objects.create_user(
            username="llm-user",
            password="test-pass",
        )
        self.client.login(username="llm-user", password="test-pass")

    @patch("chat.llm._resolve_host", return_value=PUBLIC_ADDR_INFO)
    @patch("chat.llm.urllib.request.build_opener")
    def test_model_preview_uses_draft_without_saving(self, build, _resolve):
        read = build.return_value.open.return_value.__enter__.return_value.read
        read.return_value = b'{"data":[{"id":"one","name":"One"},{"id":"one"},{},{"id":"two"}]}'
        response = self.client.post("/api/ai/models/", {
            "endpoint": "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
            "api_key": "draft-key",
        }, content_type="application/json")
        self.assertEqual(response.json()["models"], [
            {"id": "one", "name": "One"}, {"id": "two", "name": "two"},
        ])
        req = build.return_value.open.call_args.args[0]
        self.assertEqual(req.full_url, "https://dashscope.aliyuncs.com/compatible-mode/v1/models")
        self.assertEqual(req.get_header("Authorization"), "Bearer draft-key")
        self.assertFalse(UserLLMConfig.objects.exists())

    @patch("chat.llm._resolve_host", return_value=PUBLIC_ADDR_INFO)
    @patch("chat.llm.urllib.request.build_opener")
    def test_saved_catalog_is_bound_to_assistant_and_endpoint(self, build, _resolve):
        endpoint = "https://api.anthropic.com/v1/messages"
        config = UserLLMConfig.objects.create(user=self.user, api_url=endpoint)
        config.set_api_key("saved-key")
        config.save()
        for path, payload in [
            ("models", {"assistant_id": "other", "endpoint": endpoint}),
            ("models", {"endpoint": "https://api.openai.com/v1/chat/completions"}),
            ("config", {"endpoint": "https://api.openai.com/v1/chat/completions"}),
        ]:
            response = self.client.post(f"/api/ai/{path}/", payload, content_type="application/json")
            self.assertEqual(response.status_code, 400)
        build.assert_not_called()
        read = build.return_value.open.return_value.__enter__.return_value.read
        read.side_effect = [
            b'{"data":[{"id":"a","display_name":"A"}],"has_more":true,"last_id":"a"}',
            b'{"data":[{"id":"b"}]}',
        ]
        response = self.client.post("/api/ai/models/", {"endpoint": endpoint}, content_type="application/json")
        self.assertEqual(response.json()["models"], [{"id": "a", "name": "A"}, {"id": "b", "name": "b"}])
        req = build.return_value.open.call_args.args[0]
        self.assertEqual(req.full_url, "https://api.anthropic.com/v1/models?after_id=a")
        self.assertEqual(req.get_header("X-api-key"), "saved-key")

    @patch("chat.llm._resolve_host", return_value=PUBLIC_ADDR_INFO)
    @patch("chat.llm.urllib.request.build_opener")
    def test_catalog_failure_does_not_echo_upstream_errors(self, build, _resolve):
        read = build.return_value.open.return_value.__enter__.return_value.read
        read.side_effect = [b'{"error":"private details"}', b'not json', TimeoutError()]
        for _ in range(3):
            response = self.client.post("/api/ai/models/", {
                "endpoint": "https://api.openai.com/v1",
                "api_key": "draft-key",
            }, content_type="application/json")
            self.assertEqual(response.status_code, 502)
            self.assertEqual(response.json(), {"error": "models_unavailable"})

    def test_status_uses_the_effective_server_fallback_model(self):
        for anthropic_key, openai_key, model, mock_mode in (
            ("", "", "local-mock-llm", True),
            ("", "test-openai-key", "test-openai-model", False),
            ("test-anthropic-key", "test-openai-key", ANTHROPIC_DEFAULT_MODEL, False),
        ):
            with self.subTest(model=model), patch.dict(os.environ, {
                "ANTHROPIC_API_KEY": anthropic_key,
                "OPENAI_API_KEY": openai_key,
                "OPENAI_MODEL": "test-openai-model",
            }):
                response = self.client.post(
                    "/api/ai/status/",
                    {"model_config": {"model": "browser-preference"}},
                    content_type="application/json",
                )
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json()["mock_mode"], mock_mode)
                self.assertEqual(response.json()["active_model"], model)

    @patch.dict(os.environ, {"ANTHROPIC_API_KEY": "", "OPENAI_API_KEY": ""})
    def test_status_only_uses_saved_credentials_for_the_requested_assistant(self):
        config = UserLLMConfig.objects.create(
            user=self.user,
            assistant_id="configured-assistant",
            api_url="https://api.openai.com/v1/chat/completions",
        )
        config.set_api_key("test-key")
        config.save(update_fields=["api_key", "updated_at"])

        for assistant_id, model, mock_mode in (
            ("configured-assistant", "gpt-5.4", False),
            ("another-assistant", "local-mock-llm", True),
        ):
            with self.subTest(assistant_id=assistant_id):
                response = self.client.post(
                    "/api/ai/status/",
                    {"model_config": {"assistant_id": assistant_id, "model": "gpt-5.4"}},
                    content_type="application/json",
                )
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json()["mock_mode"], mock_mode)
                self.assertEqual(response.json()["active_model"], model)

    @patch("chat.llm._resolve_host", return_value=PUBLIC_ADDR_INFO)
    def test_save_config_stores_endpoint_without_changing_path(self, _mock_getaddrinfo):
        response = self.client.post(
            "/api/ai/config/",
            data=json.dumps({
                "endpoint": "https://dashscope.aliyuncs.com/compatible-mode/v1",
                "api_key": "sk-test",
            }),
            content_type="application/json",
        )

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual(
            payload["endpoint"],
            "https://dashscope.aliyuncs.com/compatible-mode/v1",
        )
        self.assertTrue(payload["has_api_key"])

        config = UserLLMConfig.objects.get(user=self.user)
        self.assertEqual(config.api_url, payload["endpoint"])
        self.assertEqual(config.assistant_id, "ai-assistant")
        self.assertEqual(config.get_api_key(), "sk-test")

    @patch("chat.llm._resolve_host", return_value=PUBLIC_ADDR_INFO)
    def test_configs_are_scoped_per_assistant(self, _mock_getaddrinfo):
        first = self.client.post(
            "/api/ai/config/",
            data=json.dumps({
                "assistant_id": "ai-assistant",
                "endpoint": "https://api.openai.com/v1/chat/completions",
                "api_key": "sk-first",
            }),
            content_type="application/json",
        )
        second = self.client.post(
            "/api/ai/config/",
            data=json.dumps({
                "assistant_id": "ai-assistant-2",
                "endpoint": "https://4router.net/v1/messages",
                "api_key": "sk-second",
            }),
            content_type="application/json",
        )

        self.assertEqual(first.status_code, 200)
        self.assertEqual(second.status_code, 200)
        self.assertEqual(UserLLMConfig.objects.filter(user=self.user).count(), 2)

        first_config = UserLLMConfig.objects.get(
            user=self.user,
            assistant_id="ai-assistant",
        )
        second_config = UserLLMConfig.objects.get(
            user=self.user,
            assistant_id="ai-assistant-2",
        )
        self.assertEqual(first_config.api_url, "https://api.openai.com/v1/chat/completions")
        self.assertEqual(first_config.get_api_key(), "sk-first")
        self.assertEqual(second_config.api_url, "https://4router.net/v1/messages")
        self.assertEqual(second_config.get_api_key(), "sk-second")

        clear_second = self.client.post(
            "/api/ai/config/",
            data=json.dumps({
                "assistant_id": "ai-assistant-2",
                "endpoint": "",
                "api_key": "",
            }),
            content_type="application/json",
        )

        self.assertEqual(clear_second.status_code, 200)
        self.assertTrue(
            UserLLMConfig.objects.filter(
                user=self.user,
                assistant_id="ai-assistant",
            ).exists()
        )
        self.assertFalse(
            UserLLMConfig.objects.filter(
                user=self.user,
                assistant_id="ai-assistant-2",
            ).exists()
        )

    def test_save_config_rejects_non_https_endpoint(self):
        response = self.client.post(
            "/api/ai/config/",
            data=json.dumps({
                "endpoint": "http://api.openai.com/v1",
                "api_key": "sk-test",
            }),
            content_type="application/json",
        )

        self.assertEqual(response.status_code, 400)
        self.assertFalse(UserLLMConfig.objects.filter(user=self.user).exists())

    @patch("chat.llm._resolve_host", return_value=PUBLIC_ADDR_INFO)
    def test_placeholder_api_key_does_not_replace_existing_key(self, _mock_getaddrinfo):
        config = UserLLMConfig.objects.create(
            user=self.user,
            assistant_id="ai-assistant",
            api_url="https://api.openai.com/v1/chat/completions",
        )
        config.set_api_key("sk-real")
        config.save(update_fields=["api_key", "updated_at"])

        response = self.client.post(
            "/api/ai/config/",
            data=json.dumps({
                "assistant_id": "ai-assistant",
                "endpoint": "https://api.openai.com/v1/chat/completions",
                "api_key": "********",
            }),
            content_type="application/json",
        )

        self.assertEqual(response.status_code, 200)
        config.refresh_from_db()
        self.assertEqual(config.get_api_key(), "sk-real")

    def test_placeholder_stored_api_key_is_reported_as_missing(self):
        config = UserLLMConfig.objects.create(
            user=self.user,
            assistant_id="ai-assistant",
            api_url="https://api.openai.com/v1/chat/completions",
        )
        config.set_api_key("********")
        config.save(update_fields=["api_key", "updated_at"])

        response = self.client.get("/api/ai/config/?assistant_id=ai-assistant")

        self.assertEqual(response.status_code, 200)
        self.assertFalse(response.json()["has_api_key"])
