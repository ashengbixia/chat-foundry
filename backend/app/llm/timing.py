"""Collect durations for a single model request without adding stream events."""
from contextvars import ContextVar
from dataclasses import dataclass
from time import monotonic


def elapsed_ms(start, end=None):
    return round(((monotonic() if end is None else end) - start) * 1000)


@dataclass
class ModelTiming:
    queue_ms: int | None = None
    http_start: float | None = None
    first_output: float | None = None
    first_text: float | None = None

    async def next_event(self, stream):
        # The chat generator yields to the caller between events. Unbind before yielding.
        token = current_model_timing.set(self)
        try:
            event = await anext(stream)
            if self.first_output is None and event['type'] in ('reasoning_delta', 'text_delta', 'tool_call_delta'):
                self.first_output = monotonic()
            if self.first_text is None and event['type'] == 'text_delta' and event.get('text'):
                self.first_text = monotonic()
            return event
        finally:
            current_model_timing.reset(token)


current_model_timing: ContextVar[ModelTiming | None] = ContextVar('current_model_timing', default=None)
