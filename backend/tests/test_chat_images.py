import asyncio
import base64
from dataclasses import replace
from io import BytesIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient, MockTransport, Response
from PIL import Image
from pydantic import SecretStr
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from backend.app.api import documents, files
from backend.app.auth import get_current_user
from backend.app.chat import service
from backend.app.core.database import create_tables, get_db
from backend.app.files import service as file_service
from backend.app.models.chat import Chat
from backend.app.models.user import User
from backend.app.repositories.chat import create_message
from backend.app.repositories.resources import resolve_chat_files
from backend.app.llm.budget import estimate_input_tokens
from backend.app.llm.capabilities import ModelCapabilities
from backend.app.llm.connection import ModelConnection


class ChatImageTests(unittest.IsolatedAsyncioTestCase):
    async def test_image_upload_and_visual_followup_use_the_same_authorized_file(self):
        engine = create_async_engine('sqlite+aiosqlite:///:memory:')
        self.addAsyncCleanup(engine.dispose)
        sessions = async_sessionmaker(engine, expire_on_commit=False)
        await create_tables(engine)
        async with sessions() as db:
            db.add_all([User(id='owner', username='owner', name='Owner', password_hash='unused'),
                        User(id='other', username='other', name='Other', password_hash='unused')])
            await db.flush()
            db.add(Chat(id='chat', user_id='owner', title='截图排查'))
            await db.commit()

        app = FastAPI()
        app.include_router(files.router)
        app.include_router(documents.router)
        user_id = 'owner'

        async def database():
            async with sessions() as db:
                yield db

        async def user():
            async with sessions() as db:
                return await db.get(User, user_id)

        app.dependency_overrides[get_db] = database
        app.dependency_overrides[get_current_user] = user
        buffer = BytesIO()
        Image.new('RGB', (16, 16), 'green').save(buffer, 'PNG')
        png = buffer.getvalue()
        requests = []

        async def model(request):
            self.assertEqual(request.url.path, '/v1/chat/completions')
            payload = json.loads(request.content)
            requests.append(payload['messages'])
            await asyncio.sleep(0.025)
            return Response(200, json={'choices': [{'message': {'content': '已处理图片'}, 'finish_reason': 'stop'}]})

        def model_http_client(**kwargs):
            kwargs['transport'] = MockTransport(model)
            return AsyncClient(**kwargs)

        connection = ModelConnection('https://model.example/v1', 'vision-model', 10, SecretStr('test'),
                                     capabilities=ModelCapabilities(streaming=False))
        with TemporaryDirectory() as root, patch.object(file_service, 'UPLOAD_DIR', Path(root)), patch(
            'backend.app.llm.http.httpx.AsyncClient', model_http_client
        ):
            async with AsyncClient(transport=ASGITransport(app=app), base_url='http://test') as client:
                invalid = await client.post('/api/files', files={'file': ('fake.png', b'not an image', 'image/png')})
                self.assertEqual(invalid.status_code, 400)
                uploaded = await client.post('/api/files', files={'file': ('capture.png', png, 'application/octet-stream')})
                self.assertEqual(uploaded.status_code, 201, uploaded.text)
                file_id = uploaded.json()['id']
                self.assertEqual(uploaded.json()['index_status'], 'not_applicable')
                self.assertEqual((await client.post(f'/api/files/{file_id}/index')).status_code, 409)
                preview = await client.get(f'/api/files/{file_id}/original')
                self.assertEqual((preview.headers.get('content-type'), preview.content), ('image/png', png))
                user_id = 'other'
                self.assertEqual((await client.get(f'/api/files/{file_id}/original')).status_code, 404)
                user_id = 'owner'

                for question, attachments in [('截图里是什么？', [file_id]), ('它是什么颜色？', [])]:
                    async with sessions() as db:
                        await create_message(db, 'chat', 'user', question, file_ids=attachments)
                        self.assertEqual(await resolve_chat_files(db, 'chat'), set())
                        if attachments:
                            text_only = replace(connection, capabilities=ModelCapabilities(vision=False))
                            failure = [event async for event in service.stream_chat_history_events(db, 'chat', text_only)]
                            self.assertIn('图片输入已关闭', failure[-1])
                            self.assertEqual(requests, [])
                        events = [event async for event in service.stream_chat_history_events(db, 'chat', connection)]
                        self.assertTrue(events[-1].startswith('event: done'), events[-1])
                        details = next(json.loads(event.split('\ndata: ', 1)[1])
                                       for event in events if event.startswith('event: turn_details'))
                        timings = details['timings']
                        self.assertGreaterEqual(timings['first_model_output_ms'], 20)
                        self.assertGreaterEqual(timings['answer_first_text_ms'], timings['first_model_output_ms'])
                        self.assertGreaterEqual(timings['model_queue_ms'], 0)
                        self.assertGreaterEqual(timings['history_query_ms'], 0)
                for messages in requests:
                    visual = next(item['content'] for item in messages if isinstance(item['content'], list))
                    self.assertEqual(visual[0], {'type': 'text', 'text': '截图里是什么？'})
                    self.assertEqual(visual[1]['image_url']['url'], 'data:image/png;base64,' + base64.b64encode(png).decode())
                self.assertEqual(requests[-1][-1]['content'], '它是什么颜色？')

    def test_image_budget_depends_on_image_count_not_base64_length(self):
        def request(length):
            return [{'role': 'user', 'content': [{'type': 'text', 'text': '截图'},
                    {'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,' + 'A' * length}}]}]

        self.assertEqual(estimate_input_tokens(request(100)), estimate_input_tokens(request(500_000)))
