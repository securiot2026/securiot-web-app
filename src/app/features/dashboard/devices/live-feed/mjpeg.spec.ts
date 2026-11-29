import { readMjpeg } from './mjpeg';

function splitStream(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += 3) {
        controller.enqueue(bytes.slice(offset, offset + 3));
      }
      controller.close();
    },
  });
}

describe('readMjpeg', () => {
  it('yields complete frames despite split headers and payloads', async () => {
    const stream = splitStream(
      '\r\n--frame\r\nContent-Length: 4\r\n\r\nABCD\r\n--frame\r\nContent-Length: 4\r\n\r\nEFGH',
    );
    const frames: string[] = [];
    for await (const frame of readMjpeg(stream)) frames.push(await frame.text());
    expect(frames).toEqual(['ABCD', 'EFGH']);
  });

  it('rejects an oversized frame before buffering its image', async () => {
    const frames = readMjpeg(splitStream('\r\n--frame\r\nContent-Length: 999999\r\n\r\n'));
    await expectAsync(frames.next()).toBeRejectedWithError('Invalid camera frame length');
  });
});
