/**
 * What a picture to keep needs beside the tracing of it: its size, and the
 * file. The tracing is the viewer's, which has the renderer and the pace.
 */
import type { Gpu } from '../gpu/context';

/** The size of a picture of a view `width` by `height`: its shape, `longEdge` along the longer side, within what a texture may be. */
export function pictureSize(width: number, height: number, longEdge: number, limit: number): [number, number] {
  const long = Math.max(1, Math.min(Math.round(longEdge), limit));
  if (!(width > 0) || !(height > 0)) return [long, long];
  const short = (a: number, b: number) => Math.max(1, Math.round((long * a) / b));
  return width >= height ? [long, short(height, width)] : [short(width, height), long];
}

/** Read a texture of the canvas's format back and make a PNG of it. It wants `COPY_SRC`. */
export async function pngOf({ device }: Gpu, texture: GPUTexture): Promise<Blob> {
  const { width, height } = texture;
  const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
  const buffer = device.createBuffer({ label: 'picture', size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  try {
    const encoder = device.createCommandEncoder({ label: 'picture' });
    encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [width, height]);
    device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const from = new Uint8Array(buffer.getMappedRange());
    const image = new ImageData(width, height), to = image.data;
    const [r, b] = texture.format.startsWith('bgra') ? [2, 0] : [0, 2];
    for (let y = 0; y < height; y++) {
      for (let i = y * bytesPerRow, o = y * width * 4, end = o + width * 4; o < end; i += 4, o += 4) {
        to[o] = from[i + r];
        to[o + 1] = from[i + 1];
        to[o + 2] = from[i + b];
        to[o + 3] = 255;
      }
    }
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext('2d')!.putImageData(image, 0, 0);
    return await canvas.convertToBlob({ type: 'image/png' });
  } finally {
    buffer.destroy();
  }
}
