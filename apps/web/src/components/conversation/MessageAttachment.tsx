'use client';

import type { MessageMedia } from '@repo/dto';
import { useState } from 'react';
import { attachmentDisplay } from '@/lib/messaging/attachment-display';

/**
 * One attachment of a message: a picture drawn in the bubble, which opens at
 * full size in a new tab, or a label naming the file. A picture whose file
 * cannot be fetched shows its label instead of a broken image.
 */
export function MessageAttachment({
  attachment,
}: {
  attachment: MessageMedia;
}) {
  const { label, picture } = attachmentDisplay(attachment);
  const [unavailable, setUnavailable] = useState(false);

  if (picture === null || unavailable) {
    return <p className="text-xs text-muted-foreground">{label}</p>;
  }

  return (
    /*
     * The box has its height before the picture arrives, since the thread
     * does not know the picture's size, so nothing below it moves when it
     * loads. The picture fits inside it, never wider than the bubble.
     */
    <a
      href={picture.url}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`${picture.description}, opens in a new tab`}
      title="Open the full picture in a new tab"
      className="mt-2 block h-64 w-full overflow-hidden rounded-md first:mt-0"
    >
      {/* biome-ignore lint/performance/noImgElement: the optimizer would have the web server fetch every received picture from the API, which resizing is not worth. */}
      <img
        src={picture.url}
        alt={picture.description}
        decoding="async"
        className="h-full w-full object-scale-down object-left"
        onError={() => setUnavailable(true)}
      />
    </a>
  );
}
