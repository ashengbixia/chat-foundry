import json
from typing import Any

def format_sse(event_type: str, data: dict[str, Any]) -> str:
    """将事件名称和数据编码成一条 SSE 消息。"""

    payload = json.dumps(data, ensure_ascii=False)#python字典转json字符串

    return f"event: {event_type}\ndata: {payload}\n\n"


def public_turn_details(metadata):
    fields = ('duration_ms', 'model_duration_ms', 'model_request_count', 'tool_call_count',
              'tool_call_iterations', 'termination', 'answer_sources', 'unavailable_citations',
              'visible_source_count', 'limited_source_count', 'timings')
    details = {field: metadata[field] for field in fields if field in metadata}
    if 'error_info' in metadata:
        details['error_stage'] = metadata['error_info'].get('phase')
    return details
