import { imageSize } from './image-size';

const png = (width: number, height: number) => {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'ascii');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
};

describe('imageSize', () => {
  it('lit la largeur et la hauteur d’un PNG, y compris une image-bombe de 40 000 px', () => {
    expect(imageSize(png(640, 480), 'image/png')).toEqual({ width: 640, height: 480 });
    expect(imageSize(png(40_000, 40_000), 'image/png')).toEqual({ width: 40_000, height: 40_000 });
  });

  it('lit un JPEG après ses segments APP, en sautant les octets de remplissage', () => {
    const jpeg = Buffer.from([
      0xff, 0xd8,
      0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
      0xff, 0xff, 0xc2, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x03, 0x00, 0x00, 0x00,
    ]);
    expect(imageSize(jpeg, 'image/jpeg')).toEqual({ width: 640, height: 480 });
  });

  it('lit les trois variantes de WebP', () => {
    const webp = (chunk: string, fill: (bytes: Buffer) => void) => {
      const bytes = Buffer.alloc(30);
      bytes.write('RIFF', 0, 'ascii');
      bytes.write('WEBP', 8, 'ascii');
      bytes.write(chunk, 12, 'ascii');
      fill(bytes);
      return bytes;
    };
    expect(imageSize(webp('VP8 ', (b) => { b.writeUInt16LE(640, 26); b.writeUInt16LE(480, 28); }), 'image/webp')).toEqual({ width: 640, height: 480 });
    expect(imageSize(webp('VP8L', (b) => b.writeUInt32LE((640 - 1) | ((480 - 1) << 14), 21)), 'image/webp')).toEqual({ width: 640, height: 480 });
    expect(imageSize(webp('VP8X', (b) => { b.writeUIntLE(640 - 1, 24, 3); b.writeUIntLE(480 - 1, 27, 3); }), 'image/webp')).toEqual({ width: 640, height: 480 });
  });

  it('renvoie null sans en-tête de dimensions', () => {
    const fakeJpeg = Buffer.alloc(2_000, 0);
    fakeJpeg.set([0xff, 0xd8, 0xff, 0xe0]);
    expect(imageSize(fakeJpeg, 'image/jpeg')).toBeNull();
    expect(imageSize(Buffer.alloc(10), 'image/png')).toBeNull();
  });
});
