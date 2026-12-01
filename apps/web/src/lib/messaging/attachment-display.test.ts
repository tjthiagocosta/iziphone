import { describe, expect, test } from 'vitest';
import { attachmentDisplay } from './attachment-display';

const MEDIA_URL = 'https://api.example.com/media/messaging/messages/media-1';

function attachment(
  mimeType: string,
  fileName: string | null = null,
  sizeBytes: number | null = 240 * 1024,
) {
  return { storageUrl: MEDIA_URL, mimeType, fileName, sizeBytes };
}

describe('attachmentDisplay', () => {
  test.each([
    ['image/jpeg', 'JPEG'],
    ['image/png', 'PNG'],
    ['image/gif', 'GIF'],
    ['image/webp', 'WebP'],
  ])('should draw a %s as a picture with a description', (mimeType, name) => {
    expect(attachmentDisplay(attachment(mimeType))).toEqual({
      label: `Attachment · ${name} · 240 KB`,
      picture: { url: MEDIA_URL, description: `Picture, ${name}, 240 KB` },
    });
  });

  test('should read a picture type whatever its case and parameters', () => {
    expect(
      attachmentDisplay(attachment('Image/JPEG; name=photo')).picture,
    ).not.toBeNull();
  });

  test('should label a PDF by its type and size, with no picture', () => {
    expect(attachmentDisplay(attachment('application/pdf'))).toEqual({
      label: 'Attachment · PDF · 240 KB',
      picture: null,
    });
  });

  test('should never draw an SVG', () => {
    expect(attachmentDisplay(attachment('image/svg+xml'))).toEqual({
      label: 'Attachment · SVG · 240 KB',
      picture: null,
    });
  });

  test('should never draw a file named as an SVG, whatever its type says', () => {
    expect(
      attachmentDisplay(attachment('image/png', 'drawing.svg')).picture,
    ).toBeNull();
    expect(
      attachmentDisplay(attachment('image/png', 'drawing.SVGZ')).picture,
    ).toBeNull();
  });

  test('should name a file by the name it was sent with', () => {
    expect(attachmentDisplay(attachment('image/png', 'receipt.png'))).toEqual({
      label: 'receipt.png · PNG · 240 KB',
      picture: {
        url: MEDIA_URL,
        description: 'Picture: receipt.png, PNG, 240 KB',
      },
    });
  });

  test("should not take a provider's id for a name", () => {
    const display = attachmentDisplay(
      attachment('image/jpeg', 'ME0123456789abcdef0123456789abcdef'),
    );

    expect(display.label).toBe('Attachment · JPEG · 240 KB');
    expect(display.picture?.description).toBe('Picture, JPEG, 240 KB');
  });

  test('should keep a name with no extension that is not an id', () => {
    expect(
      attachmentDisplay(attachment('application/pdf', 'Invoice')).label,
    ).toBe('Invoice · PDF · 240 KB');
  });

  test('should leave out a size that is not known', () => {
    expect(
      attachmentDisplay(attachment('application/pdf', null, null)),
    ).toEqual({ label: 'Attachment · PDF', picture: null });
  });

  test.each([
    [512, '512 B'],
    [1024, '1 KB'],
    [240 * 1024, '240 KB'],
    [1024 * 1024 - 1, '1.0 MB'],
    [Math.round(1.5 * 1024 * 1024), '1.5 MB'],
  ])('should give %i bytes as %s', (sizeBytes, size) => {
    expect(
      attachmentDisplay(attachment('application/pdf', null, sizeBytes)).label,
    ).toBe(`Attachment · PDF · ${size}`);
  });

  test('should name an unlisted type by its kind, or not at all', () => {
    expect(attachmentDisplay(attachment('video/3gpp')).label).toBe(
      'Attachment · Video · 240 KB',
    );
    expect(
      attachmentDisplay(attachment('application/octet-stream')).label,
    ).toBe('Attachment · 240 KB');
  });
});
