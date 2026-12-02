"""Validate raster images and load authorized chat attachments for vision requests."""
import base64
from io import BytesIO
from pathlib import Path

import anyio
from PIL import Image
from sqlalchemy import select

from backend.app.files.formats import IMAGE_INDEX_STATUS, MAX_FILE_SIZE, image_type_for_filename
from backend.app.models.chat import Chat
from backend.app.models.file import File


class ImageInputError(ValueError):
    """A chat image could not be sent to the selected model."""


def verify_image(content: bytes, expected_type: str):
    formats = {'image/jpeg': 'JPEG', 'image/png': 'PNG', 'image/webp': 'WEBP', 'image/gif': 'GIF'}
    try:
        with Image.open(BytesIO(content), formats=[formats[expected_type]]) as image:
            if max(image.size) > 8192 or image.width * image.height > 24_000_000:
                raise ValueError('图片尺寸过大，请缩小图片后重试')
            image.verify()
        # Some decoders only detect truncated data when reading pixels.
        with Image.open(BytesIO(content), formats=[formats[expected_type]]) as image:
            image.load()
    except (OSError, SyntaxError, Image.DecompressionBombError):
        raise ValueError('图片损坏，或实际格式与文件扩展名不符') from None


async def load_chat_images(session, chat_id, history):
    from backend.app.files.service import UPLOAD_DIR

    # Bound both encoded payload bytes and image count across retained turns.
    refs = [(message.id, attachment.file_id)
            for message in reversed(history) if message.role == 'user' and message.status == 'completed'
            for attachment in getattr(message, 'attachments', [])
            if image_type_for_filename(attachment.filename) and not getattr(attachment, 'deleted', False)][:12]
    ids = {file_id for _, file_id in refs}
    if not ids:
        return {}
    owner = select(Chat.user_id).where(Chat.id == chat_id).scalar_subquery()
    records = (await session.execute(
        select(File.id, File.storage_path, File.content_type, File.size)
        .where(File.id.in_(ids), File.user_id == owner, File.status == 'completed',
               File.index_status == IMAGE_INDEX_STATUS)
    )).all()
    from backend.app.core.db_session import release_connection
    await release_connection(session)
    files = {row.id: row for row in records}
    root = UPLOAD_DIR.resolve()
    images, remaining = {}, MAX_FILE_SIZE * 3
    for message_id, file_id in refs:
        row = files.get(file_id)
        if row is None or not 0 < row.size <= min(remaining, MAX_FILE_SIZE):
            continue
        path = (root / row.storage_path).resolve()
        media_type = image_type_for_filename(Path(row.storage_path).name)
        if not path.is_relative_to(root) or not media_type or media_type != row.content_type:
            continue
        try:
            async with await anyio.open_file(path, 'rb') as image:
                data = await image.read(row.size + 1)
        except OSError:
            continue
        if len(data) == row.size:
            images[(message_id, file_id)] = f'data:{media_type};base64,' + base64.b64encode(data).decode('ascii')
            remaining -= len(data)
    return images
