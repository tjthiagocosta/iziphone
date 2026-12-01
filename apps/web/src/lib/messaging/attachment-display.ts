import type { MessageMedia } from '@repo/dto';

/**
 * How a message's attachment is shown in the thread. Every attachment has a
 * label; a picture is also drawn, and falls back to its label when the file
 * cannot be fetched.
 */
export interface AttachmentDisplay {
  label: string;
  picture: { url: string; description: string } | null;
}

type Attachment = Pick<
  MessageMedia,
  'storageUrl' | 'mimeType' | 'fileName' | 'sizeBytes'
>;

/*
 * The types the API serves as pictures. Anything else it hands over as a
 * download, which an image element cannot draw anyway.
 */
const PICTURE_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
]);

const TYPE_NAMES: Record<string, string> = {
  'image/jpeg': 'JPEG',
  'image/png': 'PNG',
  'image/gif': 'GIF',
  'image/webp': 'WebP',
  'image/heic': 'HEIC',
  'image/svg+xml': 'SVG',
  'application/pdf': 'PDF',
  'text/vcard': 'Contact card',
  'text/x-vcard': 'Contact card',
  'text/plain': 'Text',
};

const KIND_NAMES: Record<string, string> = {
  image: 'Image',
  video: 'Video',
  audio: 'Audio',
};

/*
 * A stored name that is only a provider's id for the file (two letters and 32
 * hex digits, no extension) was never the sender's name for it. Rows received
 * before names stopped being stored that way still carry one.
 */
const PROVIDER_ID = /^[A-Z]{2}[0-9a-f]{32}$/i;

export function attachmentDisplay(attachment: Attachment): AttachmentDisplay {
  const type = essenceOf(attachment.mimeType);
  const name = meaningfulName(attachment.fileName);
  const typeName = TYPE_NAMES[type] ?? KIND_NAMES[type.split('/')[0] ?? ''];
  const size =
    attachment.sizeBytes === null
      ? undefined
      : formatSize(attachment.sizeBytes);

  const label = [name ?? 'Attachment', typeName, size]
    .filter((part) => part !== undefined)
    .join(' · ');

  // A file named as a vector drawing is never drawn, whatever its type says.
  const isPicture = PICTURE_TYPES.has(type) && !isVectorName(name);

  return {
    label,
    picture: isPicture
      ? {
          url: attachment.storageUrl,
          description: [`Picture${name ? `: ${name}` : ''}`, typeName, size]
            .filter((part) => part !== undefined)
            .join(', '),
        }
      : null,
  };
}

function meaningfulName(fileName: string | null): string | undefined {
  const name = fileName?.trim();
  if (!name || PROVIDER_ID.test(name)) {
    return undefined;
  }
  return name;
}

function isVectorName(name: string | undefined): boolean {
  return name !== undefined && /\.svgz?$/i.test(name);
}

/** `Image/JPEG; name=x` and `image/jpeg` are the same type. */
function essenceOf(mediaType: string): string {
  const [essence = ''] = mediaType.split(';');
  return essence.trim().toLowerCase();
}

function formatSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const kilobytes = Math.round(bytes / 1024);
  if (kilobytes < 1024) {
    return `${kilobytes} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
