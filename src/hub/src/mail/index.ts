export { MailServiceImpl, MAIL_COLLECTIONS } from './service';
export type {
  EmailHandler,
  EmailHandlerArgs,
  MailServiceOptions,
  OutgoingMessage,
} from './service';
export { nameProblem, parseRecipient, formatAddress, normalizeName } from './address';
export { planAttachments, isExecutableAttachment } from './attachments';
export type { InboundMail, OutboundMail, MailProvider, InboundSink } from './provider';
export { LocalMailProvider, DEV_AUTH_HEADER } from './providers/local';
export { GraphMailProvider, authenticationFromHeaders, GRAPH_SCOPE } from './providers/graph';
export { buildMime } from './mime';
export { mailRoutes } from './routes';
