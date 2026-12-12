/** Detect actual assistant output, excluding role, usage and terminal markers. */
export function hasResponseContent(value) {
  if (!value || typeof value !== "object") return false;
  if (value.response && hasResponseContent(value.response)) return true;
  if (typeof value.delta === "string" && value.delta.length > 0) return true;
  if (value.delta && hasResponseContent(value.delta)) return true;
  if (value.message && hasResponseContent(value.message)) return true;
  if (value.content_block?.type === "tool_use") return true;
  if (value.item && hasResponseContent(value.item)) return true;
  if (["function_call", "custom_tool_call", "tool_use"].includes(value.type)) return true;
  for (const key of ["text", "thinking", "reasoning_content", "reasoning", "partial_json"]) {
    if (typeof value[key] === "string" && value[key].length > 0) return true;
  }
  if (typeof value.content === "string" && value.content.length > 0) return true;
  if (value.tool_calls?.length || value.functionCall) return true;
  for (const key of ["choices", "content", "output", "summary", "candidates", "parts"]) {
    if (Array.isArray(value[key]) && value[key].some(hasResponseContent)) return true;
  }
  return false;
}

/** Observe bytes without teeing, buffering or changing upstream backpressure. */
export function observeResponseBody(response, { onChunk, onDone, onError, onCancel } = {}) {
  if (!response.body) {
    onDone?.();
    return response;
  }
  const reader = response.body.getReader();
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          onDone?.();
          controller.close();
        } else {
          if (value?.byteLength) onChunk?.();
          controller.enqueue(value);
        }
      } catch (error) {
        onError?.(error);
        controller.error(error);
      }
    },
    async cancel(reason) {
      onCancel?.(reason);
      await reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
