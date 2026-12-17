import {
  textHistoryMessageSchema,
  textMessageSendBodySchema,
  type TextHistoryMessage,
  type TextMessageSendBody,
  directMessageSendBodySchema,
} from '@colearnia/contracts';

export type OutgoingText = {
  payload: TextMessageSendBody;
  createdAt?: string | undefined;
  status: 'sending' | 'failed';
  attachmentNames?: readonly string[];
  error?: string;
};

export function newTextIntent(
  text: string,
  attachments: readonly { fileId: string; originalName: string }[] = [],
  direct = false,
  rootMessageId?: string,
): OutgoingText {
  return {
    createdAt: new Date().toISOString(),
    payload: (direct ? directMessageSendBodySchema : textMessageSendBodySchema).parse({
      clientMessageId: crypto.randomUUID(),
      text,
      ...(rootMessageId && { rootMessageId }),
      ...(attachments.length && { attachmentIds: attachments.map((file) => file.fileId) }),
    }),
    status: 'sending',
    ...(attachments.length && { attachmentNames: attachments.map((file) => file.originalName) }),
  };
}

export function matchesTextIntent(message: TextHistoryMessage, intent: TextMessageSendBody) {
  const ids = intent.attachmentIds ?? [];
  const attachments = message.attachments ?? [];
  return (
    message.clientMessageId === intent.clientMessageId &&
    message.rootMessageId === (intent.rootMessageId ?? null) &&
    message.text === intent.text &&
    ids.length === attachments.length &&
    attachments.every((file, index) => file.fileId === ids[index])
  );
}

export function mergeTextMessage(
  messages: TextHistoryMessage[],
  incoming: TextHistoryMessage,
): TextHistoryMessage[] {
  const parsed = textHistoryMessageSchema.parse(incoming);
  return [...messages.filter((message) => message.id !== parsed.id), parsed].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
}
