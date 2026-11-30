const MAX_FRAME_BYTES = 512 * 1024;
const MAX_HEADER_BYTES = 1024;
const decoder = new TextDecoder();

function headerEnd(bytes: Uint8Array): number {
  for (let i = 0; i < bytes.length - 3; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) return i;
  }
  return -1;
}

// Each part carries Content-Length. Never look for JPEG markers inside image data.
export async function* readMjpeg(stream: ReadableStream<Uint8Array>): AsyncGenerator<Blob> {
  const reader = stream.getReader();
  let pending = new Uint8Array(0);
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      const joined = new Uint8Array(pending.length + value.length);
      joined.set(pending);
      joined.set(value, pending.length);
      pending = joined;
      while (pending.length) {
        if (!length) {
          const end = headerEnd(pending);
          if (end < 0 && pending.length <= MAX_HEADER_BYTES) break;
          if (end < 0 || end > MAX_HEADER_BYTES) throw new Error('Invalid camera part header');
          const header = decoder.decode(pending.subarray(0, end));
          length = Number(/^Content-Length:\s*(\d+)\r?$/im.exec(header)?.[1]);
          if (!Number.isInteger(length) || length < 4 || length > MAX_FRAME_BYTES) {
            throw new Error('Invalid camera frame length');
          }
          pending = pending.subarray(end + 4);
        }
        if (pending.length < length) break;
        const frame = pending.subarray(0, length);
        pending = pending.subarray(length);
        length = 0;
        yield new Blob([frame], { type: 'image/jpeg' });
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // A disconnected stream is already closed.
    } finally {
      reader.releaseLock();
    }
  }
}
