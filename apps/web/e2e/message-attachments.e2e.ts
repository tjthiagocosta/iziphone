import {
  MessageConversationSchema,
  MessageListResponseSchema,
  type MessageMedia,
} from '@repo/dto';
import { API_URL } from './addresses';
import { department, expect, failure, ok, picture, test } from './app';

const CONVERSATION = '/api/user/message-conversations/conversation-1';

/** A 32 by 24 JPEG of one colour. */
const PHOTO = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABQODxIPDRQSEBIXFRQYHjIhHhwcHj0sLiQySUBMS0dARkVQWnNiUFVtVkVGZIhlbXd7gYKBTmCNl4x9lnN+gXz/2wBDARUXFx4aHjshITt8U0ZTfHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHz/wAARCAAYACADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCYBUTQAAAAAH//2Q==',
  'base64',
);

/** The id the provider gave a file, which threads received earlier carry as its name. */
const PROVIDER_MEDIA_ID = 'ME0123456789abcdef0123456789abcdef';

function mediaPath(id: string): string {
  return `/media/messaging/messages/${id}`;
}

function received(
  id: string,
  mimeType: string,
  sizeBytes: number,
  fileName: string | null = null,
): MessageMedia {
  return {
    id,
    storageUrl: `${API_URL}${mediaPath(id)}`,
    originalUrl: null,
    mimeType,
    fileName,
    sizeBytes,
    createdAt: '2026-01-05T15:04:00.000Z',
  };
}

const conversationLoaded = ok(MessageConversationSchema, {
  id: 'conversation-1',
  contact: {
    id: 'contact-1',
    name: 'Jordan Vale',
    phoneNumber: '+15550100123',
  },
  sourcePhoneNumber: {
    id: 'line-support',
    phoneNumber: department.line,
    label: 'Main line',
  },
  owner: null,
  unreadCount: 0,
  lastReadAt: null,
  lastMessageAt: '2026-01-05T15:04:00.000Z',
  lastMessagePreview: 'Here it is',
  lastMessageDirection: 'INBOUND',
  lastMessageStatus: 'RECEIVED',
  lastMessageFailureCode: null,
  isSuppressed: false,
  createdAt: '2026-01-05T15:04:00.000Z',
  updatedAt: '2026-01-05T15:04:00.000Z',
});

/** A thread whose one message, "Here it is", came with `attachments`. */
function threadWith(...attachments: MessageMedia[]) {
  return ok(MessageListResponseSchema, {
    messages: [
      {
        id: 'message-1',
        conversationId: 'conversation-1',
        direction: 'INBOUND',
        channel: 'MMS',
        status: 'RECEIVED',
        body: 'Here it is',
        from: '+15550100123',
        to: department.line,
        failureCode: null,
        failureReason: null,
        sentAt: null,
        deliveredAt: null,
        failedAt: null,
        createdAt: '2026-01-05T15:04:00.000Z',
        attachments,
      },
    ],
    hasMore: false,
  });
}

test.beforeEach(({ api }) => {
  api.answer(`GET ${CONVERSATION}`, conversationLoaded);
  api.answer(`POST ${CONVERSATION}/read`, { status: 204 });
});

test('a picture texted to a line shows as a picture that opens at full size', async ({
  page,
  api,
}) => {
  const photo = received('media-photo', 'image/jpeg', PHOTO.byteLength);
  api.answer(`GET ${CONVERSATION}/messages`, threadWith(photo));
  api.answer(`GET ${mediaPath(photo.id)}`, picture('image/jpeg', PHOTO));
  await page.goto('/app/conversations/conversation-1');

  const shown = page.getByRole('img', { name: 'Picture, JPEG, 292 B' });

  await expect(shown).toBeVisible();
  // Drawn, not only placed: a picture the browser refused has no width.
  await expect
    .poll(() => shown.evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBeGreaterThan(0);
  const fullSize = page.getByRole('link', {
    name: 'Picture, JPEG, 292 B, opens in a new tab',
  });
  await expect(fullSize).toHaveAttribute('href', photo.storageUrl);
  await expect(fullSize).toHaveAttribute('target', '_blank');
});

test('a PDF texted to a line shows as a label, with nothing to open', async ({
  page,
  api,
}) => {
  api.answer(
    `GET ${CONVERSATION}/messages`,
    threadWith(received('media-pdf', 'application/pdf', 240 * 1024)),
  );
  await page.goto('/app/conversations/conversation-1');

  await expect(page.getByText('Attachment · PDF · 240 KB')).toBeVisible();
  await expect(page.getByRole('link', { name: /PDF/ })).toHaveCount(0);
  await expect(page.getByRole('img', { name: /Picture/ })).toHaveCount(0);
});

test("a file received before names were dropped does not show the provider's id", async ({
  page,
  api,
}) => {
  const photo = received(
    'media-photo',
    'image/jpeg',
    PHOTO.byteLength,
    PROVIDER_MEDIA_ID,
  );
  const pdf = received(
    'media-pdf',
    'application/pdf',
    240 * 1024,
    PROVIDER_MEDIA_ID,
  );
  api.answer(`GET ${CONVERSATION}/messages`, threadWith(photo, pdf));
  api.answer(`GET ${mediaPath(photo.id)}`, picture('image/jpeg', PHOTO));
  await page.goto('/app/conversations/conversation-1');

  await expect(
    page.getByRole('img', { name: 'Picture, JPEG, 292 B' }),
  ).toBeVisible();
  await expect(page.getByText('Attachment · PDF · 240 KB')).toBeVisible();
  await expect(page.getByText(PROVIDER_MEDIA_ID)).toHaveCount(0);
  await expect(
    page.getByRole('img', { name: new RegExp(PROVIDER_MEDIA_ID) }),
  ).toHaveCount(0);
});

test('a picture whose file cannot be fetched shows its label instead', async ({
  page,
  api,
}) => {
  const photo = received('media-photo', 'image/jpeg', PHOTO.byteLength);
  api.answer(`GET ${CONVERSATION}/messages`, threadWith(photo));
  api.answer(`GET ${mediaPath(photo.id)}`, failure(404, 'Not Found'));
  await page.goto('/app/conversations/conversation-1');

  await expect(page.getByText('Attachment · JPEG · 292 B')).toBeVisible();
  await expect(page.getByRole('img', { name: /Picture/ })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /JPEG/ })).toHaveCount(0);
});
