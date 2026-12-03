import {
  type CallSettings,
  CallSettingsSchema,
  type ContactListQuery,
  type ContactListResponse,
  ContactListResponseSchema,
  type MessageConversation,
  type MessageConversationListQuery,
  type MessageConversationListResponse,
  MessageConversationListResponseSchema,
  MessageConversationSchema,
  type MessageListQuery,
  type MessageListResponse,
  MessageListResponseSchema,
  type MessageSendersResponse,
  MessageSendersResponseSchema,
  type MessageUnreadSummary,
  MessageUnreadSummarySchema,
  type OutboundCallLinesResponse,
  OutboundCallLinesResponseSchema,
  type SendSms,
  type SendSmsResponse,
  SendSmsResponseSchema,
  type TeammatesResponse,
  TeammatesResponseSchema,
  type UpdateCallSettings,
  type UserDepartmentsResponse,
  UserDepartmentsResponseSchema,
} from '@repo/dto';
import { requestApi, withQuery } from './client';

/* Routes under `/api/user`, open to every signed-in user. */

export function getUserDepartments(): Promise<UserDepartmentsResponse> {
  return requestApi('/api/user/departments', {
    schema: UserDepartmentsResponseSchema,
  });
}

/** Everyone the user can hand a call to; it does not say who is online. */
export function getTeammates(): Promise<TeammatesResponse> {
  return requestApi('/api/user/teammates', {
    schema: TeammatesResponseSchema,
  });
}

/** The signed-in user's own call settings. */
export function getCallSettings(): Promise<CallSettings> {
  return requestApi('/api/user/call-settings', { schema: CallSettingsSchema });
}

/** Changes the signed-in user's own call settings; nobody else's can be. */
export function updateCallSettings(
  data: UpdateCallSettings,
): Promise<CallSettings> {
  return requestApi('/api/user/call-settings', {
    method: 'PATCH',
    body: data,
    schema: CallSettingsSchema,
  });
}

/** The numbers the user may send messages from. */
export function getMessageSenders(): Promise<MessageSendersResponse> {
  return requestApi('/api/user/message-senders', {
    schema: MessageSendersResponseSchema,
  });
}

/** The numbers the user may place calls from. */
export function getCallLines(): Promise<OutboundCallLinesResponse> {
  return requestApi('/api/user/call-lines', {
    schema: OutboundCallLinesResponseSchema,
  });
}

/** Everyone the caller has a conversation with, alphabetically. */
export function listContacts(
  query: Partial<ContactListQuery> = {},
): Promise<ContactListResponse> {
  return requestApi(withQuery('/api/user/contacts', query), {
    schema: ContactListResponseSchema,
  });
}

export function listMessageConversations(
  query: Partial<MessageConversationListQuery> = {},
): Promise<MessageConversationListResponse> {
  return requestApi(withQuery('/api/user/message-conversations', query), {
    schema: MessageConversationListResponseSchema,
  });
}

/** How many conversations the reader has unread, everywhere they can see. */
export function getUnreadMessageSummary(): Promise<MessageUnreadSummary> {
  return requestApi('/api/user/message-conversations/unread', {
    schema: MessageUnreadSummarySchema,
  });
}

export function getMessageConversation(
  conversationId: string,
): Promise<MessageConversation> {
  return requestApi(
    `/api/user/message-conversations/${encodeURIComponent(conversationId)}`,
    { schema: MessageConversationSchema },
  );
}

/** Newest first; pass `beforeMessageId` to page back in time. */
export function getConversationMessages(
  conversationId: string,
  query: Partial<MessageListQuery> = {},
): Promise<MessageListResponse> {
  return requestApi(
    withQuery(
      `/api/user/message-conversations/${encodeURIComponent(conversationId)}/messages`,
      query,
    ),
    { schema: MessageListResponseSchema },
  );
}

export function markMessageConversationRead(
  conversationId: string,
): Promise<void> {
  return requestApi(
    `/api/user/message-conversations/${encodeURIComponent(conversationId)}/read`,
    { method: 'POST' },
  );
}

export function sendSms(input: SendSms): Promise<SendSmsResponse> {
  return requestApi('/api/user/messages', {
    method: 'POST',
    body: input,
    schema: SendSmsResponseSchema,
  });
}
