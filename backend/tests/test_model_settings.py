import asyncio
import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
import httpx
from pydantic import SecretStr
from backend.app.api import model_settings as api
from backend.app.core import model_secrets
from backend.app.llm import client as llm
from backend.app.models.model_setting import UserModelSetting
from backend.tests import test_auth as account_tests

class ModelSettingsTests(unittest.IsolatedAsyncioTestCase):  # 只验证密钥、隔离和真实聊天接线，不请求外部模型
    async def test_model_profiles_survive_quick_switch_and_apply_to_nonstream_requests(self):
        options = {'tools': False, 'vision': False, 'streaming': False, 'thinking': 'disabled', 'thinking_parameter': 'enable_thinking', 'reasoning_content': 'omit', 'max_output_tokens': 65536, 'output_token_parameter': 'max_completion_tokens', 'context_window': 131072}
        saved = await self.admin.put(self.url, json={**self.draft, 'capabilities': options})
        self.assertEqual(saved.status_code, 200, saved.text)
        await self.admin.patch(self.url + '/model', json={'base_url': self.draft['base_url'], 'model': 'other-model'})
        self.assertTrue((await self.admin.get(self.url)).json()['config']['capabilities']['tools'])
        self.assertTrue((await self.admin.get(self.url)).json()['config']['capabilities']['vision'])
        await self.admin.patch(self.url + '/model', json={'base_url': self.draft['base_url'], 'model': 'my-model'})
        self.assertEqual((await self.admin.get(self.url)).json()['config']['capabilities'], options)
        self.assertTrue((await self.other.get(self.url)).json()['config']['capabilities']['tools'])
        async with self.sessions() as session:
            connection = await api.get_user_model_connection(await session.get(api.User, self.admin_user['id']), session)
        seen = []
        def handler(request):
            seen.append(json.loads(request.content))
            return httpx.Response(200, json={'choices': [{'message': {'content': 'OK'}, 'finish_reason': 'stop'}]})
        real_client = httpx.AsyncClient
        with patch.object(llm.httpx, 'AsyncClient', side_effect=lambda **kwargs: real_client(transport=httpx.MockTransport(handler), **kwargs)):
            messages = [{'role': 'user', 'content': 'hello'}, {'role': 'assistant', 'tool_calls': [{'id': 't'}], 'reasoning_content': 'kept in history'}, {'role': 'tool', 'tool_call_id': 't', 'content': '{}'}]
            events = [event async for event in llm.stream_model_events(messages, [{'type': 'function'}], connection)]
        self.assertEqual(events, [{'type': 'text_delta', 'text': 'OK'}])
        self.assertFalse(seen[0]['stream'])
        self.assertEqual(seen[0]['max_completion_tokens'], 65536)
        self.assertNotIn('max_tokens', seen[0])
        self.assertFalse(seen[0]['enable_thinking'])
        self.assertNotIn('tools', seen[0])
        self.assertFalse(any(item['role'] == 'tool' or 'reasoning_content' in item for item in seen[0]['messages']))

    async def test_diagnostics_checks_tool_followup_without_saving_and_reports_protocol_error(self):
        seen = []
        def handler(request):
            payload = json.loads(request.content)
            seen.append(payload)
            if not payload.get('stream'):
                return httpx.Response(200, json={'choices': [{'message': {'content': 'OK'}, 'finish_reason': 'stop'}]})
            if payload.get('tools'):
                delta = {'reasoning_content': 'original reasoning', 'tool_calls': [{'index': 0, 'id': 'probe', 'type': 'function', 'function': {'name': 'diagnostic_echo', 'arguments': '{"value":"ok"}'}}]}
                reason = 'tool_calls'
            else:
                for message in payload['messages']:
                    if message.get('tool_calls') and message.get('reasoning_content') != 'original reasoning':
                        return httpx.Response(400, json={'error': {'message': 'private upstream details'}})
                delta, reason = {'content': 'OK'}, 'stop'
            return httpx.Response(200, text='data: ' + json.dumps({'choices': [{'delta': delta, 'finish_reason': reason}]}) + '\n\ndata: [DONE]\n\n')
        real_client = httpx.AsyncClient
        with patch.object(llm.httpx, 'AsyncClient', side_effect=lambda **kwargs: real_client(transport=httpx.MockTransport(handler), **kwargs)):
            response = await self.admin.post(self.url + '/diagnose', json=self.draft)
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual([check['status'] for check in response.json()['checks']], ['passed'] * 4)
            response = await self.admin.post(self.url + '/diagnose', json={**self.draft, 'capabilities': {'reasoning_content': 'omit'}})
            self.assertEqual(response.json()['checks'][-1]['code'], 'http_400')
            self.assertNotIn('private upstream details', response.text)
        self.assertTrue((await self.admin.get(self.url)).json()['inherited'])

    async def asyncSetUp(self):
        await account_tests.AccountTests.asyncSetUp(self)
        self.app.include_router(api.router)
        self.admin_user = await account_tests.AccountTests.signup(self, self.admin, first=True)
        self.other_user = await account_tests.AccountTests.signup(self, self.other)
        model_secrets.get_cipher.cache_clear()
        for current in [patch.object(model_secrets, "KEY_FILE", self.root / "private" / "model.key"), patch.object(model_secrets, "settings", SimpleNamespace(model_config_encryption_key=SecretStr(""))), patch.object(api, "settings", SimpleNamespace(llm_base_url="https://default.test/v1", llm_model="default-model", llm_timeout=60, llm_api_key=SecretStr("shared-server-key"), llm_context_window=32768, llm_max_output_tokens=4096, llm_context_margin=1024))]:
            current.start()
            self.addCleanup(current.stop)
        self.url = "/api/settings/model-service"
        self.draft = {"provider": "custom", "base_url": "https://personal.test/v1", "model": "my-model", "timeout": 30, "key_source": "personal", "api_key": "personal-test-key"}

    async def asyncTearDown(self):
        model_secrets.get_cipher.cache_clear()
        await account_tests.AccountTests.asyncTearDown(self)

    async def test_key_encrypted_and_never_returned_reused_on_same_address_and_reset(self):
        response = await self.admin.put(self.url, json=self.draft)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertNotIn(self.draft["api_key"], response.text)
        async with self.sessions() as session:
            row = await session.get(UserModelSetting, self.admin_user["id"])
            encrypted_before = row.encrypted_api_key
            self.assertNotIn(self.draft["api_key"], row.encrypted_api_key)
            model_secrets.get_cipher.cache_clear()  # 模拟重启后重新从独立主密钥文件读取
            self.assertEqual(model_secrets.decrypt_api_key(row.encrypted_api_key), self.draft["api_key"])
        response = await self.admin.patch(self.url + "/model", json={"model": "quick-model", "base_url": self.draft["base_url"]})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["config"]["model"], "quick-model")
        async with self.sessions() as session:
            self.assertEqual((await session.get(UserModelSetting, self.admin_user["id"])).encrypted_api_key, encrypted_before)
        self.assertEqual((await self.admin.patch(self.url + "/model", json={"model": "wrong", "base_url": "https://other.test/v1"})).status_code, 409)
        self.assertTrue((await self.other.get(self.url)).json()["inherited"])
        unchanged = {**self.draft, "api_key": None, "model": "another-model"}
        self.assertEqual((await self.admin.put(self.url, json=unchanged)).status_code, 200)
        self.assertEqual((await self.admin.put(self.url, json={**unchanged, "base_url": "https://changed.test/v1"})).status_code, 400)
        self.assertEqual((await self.admin.delete(self.url)).status_code, 204)
        self.assertTrue((await self.admin.get(self.url)).json()["inherited"])

    async def test_shared_key_cannot_be_sent_to_custom_address_or_overwrite_other_user(self):
        response = await self.other.put(self.url, json={**self.draft, "provider": "server", "key_source": "environment"})
        self.assertEqual(response.status_code, 400)
        response = await self.other.put(self.url, json={**self.draft, "user_id": self.admin_user["id"]})
        self.assertEqual(response.status_code, 422)
        self.assertTrue((await self.admin.get(self.url)).json()["inherited"])

    async def test_thinking_only_at_test_limit_is_reported_separately_from_text_or_invalid_response(self):
        draft = {**self.draft, "key_source": "none", "api_key": None}
        cases = [({"content": "", "reasoning": "internal reasoning"}, "length", 200, "limited"), ({"content": None, "reasoning_content": "internal reasoning"}, "length", 200, "limited"), ({"content": "OK"}, "stop", 200, "ok"), ({"content": ""}, "stop", 400, None)]
        for message, reason, expected, status in cases:
            with self.subTest(status=status, reason=reason), patch.object(api, "request_provider", AsyncMock(return_value={"choices": [{"message": message, "finish_reason": reason}]})):
                response = await self.admin.post(self.url + "/test", json=draft)
                self.assertEqual(response.status_code, expected, response.text)
                if status:
                    self.assertEqual(response.json()["status"], status)

    async def test_two_users_chat_with_own_models_and_keys_and_draft_checks_do_not_save(self):
        first = await self.admin.put(self.url, json=self.draft)
        self.assertEqual(first.status_code, 200, first.text)
        second = {**self.draft, "base_url": "https://second.test/v1", "model": "second-model", "api_key": "second-test-key"}
        self.assertEqual((await self.other.put(self.url, json=second)).status_code, 200)
        requests = []
        def handler(request):
            requests.append((str(request.url), request.headers.get("Authorization"), json.loads(request.content) if request.content else None))
            if request.method == "GET":
                return httpx.Response(200, json={"data": [{"id": "listed-model"}]})
            payload = json.loads(request.content)
            choice = {"message": {"content": "OK"}, "finish_reason": "stop"}
            if payload.get("stream"):
                data = json.dumps({"choices": [{"delta": {"content": "OK"}, "finish_reason": "stop"}]})
                return httpx.Response(200, text=f"data: {data}\n\ndata: [DONE]\n\n")
            return httpx.Response(200, json={"choices": [choice]})
        real_client = httpx.AsyncClient
        with patch.object(llm.httpx, "AsyncClient", side_effect=lambda **kwargs: real_client(transport=httpx.MockTransport(handler), **kwargs)):
            check = await self.admin.post(self.url + "/models", json={**self.draft, "api_key": None})
            self.assertEqual(check.json()["models"], ["listed-model"])
            check = await self.admin.post(self.url + "/test", json={**self.draft, "model": "unsaved-model", "api_key": None})
            self.assertEqual(check.status_code, 200, check.text)
            self.assertEqual((await self.admin.get(self.url)).json()["config"]["model"], "my-model")
            async def chat(client):
                record = (await client.post("/api/chats", json={"title": "配置验证"})).json()
                await client.post(f'/api/chats/{record["id"]}/messages', json={"content": "测试"})
                response = await client.post(f'/api/chats/{record["id"]}/respond')
                self.assertIn("event: done", response.text)
                messages = (await client.get(f'/api/chats/{record["id"]}/messages')).json()["items"]
                return messages[-1]["model"]
            self.assertEqual(await asyncio.gather(chat(self.admin), chat(self.other)), ["my-model", "second-model"])
        self.assertTrue(any(url == "https://personal.test/v1/chat/completions" and key == "Bearer personal-test-key" and body["model"] == "my-model" for url, key, body in requests))
        self.assertTrue(any(url == "https://second.test/v1/chat/completions" and key == "Bearer second-test-key" and body["model"] == "second-model" for url, key, body in requests))

    async def test_ollama_capabilities_hide_embeddings_keep_unknown_and_respect_proxy_prefix(self):
        requests = []
        unavailable = False
        names = ["nomic-embed-text", "qwen3:4b", "embed-looking-chat", "unknown"]
        def handler(request):
            requests.append(request.url.path)
            if request.url.path == "/proxy/v1/models":
                return httpx.Response(200, json={"data": [{"id": name, "owned_by": "library"} for name in names]})
            self.assertEqual(request.url.path, "/proxy/api/show")
            model = json.loads(request.content)["model"]
            if unavailable or model == "unknown":
                return httpx.Response(404)
            capabilities = ["embedding"] if model == "nomic-embed-text" else ["completion", "tools", "thinking"]
            return httpx.Response(200, json={"capabilities": capabilities})
        real_client = httpx.AsyncClient
        draft = {**self.draft, "provider": "ollama", "base_url": "http://local.test/proxy/v1", "key_source": "none", "api_key": None}
        with patch.object(llm.httpx, "AsyncClient", side_effect=lambda **kwargs: real_client(transport=httpx.MockTransport(handler), **kwargs)):
            response = await self.admin.post(self.url + "/models", json=draft)
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(set(response.json()["models"]), {"qwen3:4b", "embed-looking-chat", "unknown"})
            self.assertEqual(response.json()["excluded_models"][0]["id"], "nomic-embed-text")
            self.assertIn("tools", response.json()["capabilities"]["qwen3:4b"])
            unavailable = True
            response = await self.admin.post(self.url + "/models", json=draft)
            self.assertEqual(set(response.json()["models"]), set(names))
        self.assertNotIn("/proxy/v1/chat/completions", requests)
