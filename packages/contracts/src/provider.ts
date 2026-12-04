import * as Schema from "effect/Schema";
import { IsoDateTime, ProjectId, ProviderThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ThreadId } from "./baseSchemas.ts";
import {
  getProviderAttachmentLimitError,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ChatAttachment,
} from "./chatAttachment.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInteractionMode } from "./providerPolicy.ts";
import { SignInUrl } from "./providerSetup.ts";

export const ProviderSendTurnInput = Schema.Struct({
  threadId: ThreadId,
  /** Internal recovery: permits empty turns only for adapters supporting promptless continuation. */
  continuation: Schema.optional(Schema.Boolean),
  input: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)),
  ),
  attachments: Schema.optional(
    Schema.Array(ChatAttachment).check(
      Schema.makeFilter((attachments) => getProviderAttachmentLimitError(attachments) ?? true),
    ),
  ),
  modelSelection: Schema.optional(ModelSelection),
  interactionMode: Schema.optional(ProviderInteractionMode),
});
export type ProviderSendTurnInput = typeof ProviderSendTurnInput.Type;

export const ProviderUploadFeedbackInput = Schema.Struct({
  threadId: ThreadId,
  reason: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderUploadFeedbackInput = typeof ProviderUploadFeedbackInput.Type;

export const ProviderUploadFeedbackResult = Schema.Struct({
  feedbackId: TrimmedNonEmptyString,
});
export type ProviderUploadFeedbackResult = typeof ProviderUploadFeedbackResult.Type;

const McpServerName = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const CallbackOrigin = TrimmedNonEmptyString.check(Schema.isMaxLength(2048));
const OAuthFlowId = TrimmedNonEmptyString.check(Schema.isMaxLength(256));

/** One of an agent's MCP servers, in the thread whose session asked for a sign-in. */
export const ProviderMcpSignInStartInput = Schema.Struct({
  threadId: ThreadId,
  providerThreadId: ProviderThreadId,
  server: McpServerName,
  /** Reachable browser origin for direct OAuth callback auto-completion when available. */
  callbackOrigin: Schema.optional(CallbackOrigin),
});
export type ProviderMcpSignInStartInput = typeof ProviderMcpSignInStartInput.Type;

export const ProviderMcpSignInStartResult = Schema.Struct({
  /** The page to approve the sign-in on; null when the server needs none any more. */
  authorizationUrl: Schema.NullOr(SignInUrl),
  /** The environment's time when it found the server already signed in. */
  signedInAt: Schema.NullOr(IsoDateTime),
  /** Present when Skald Code manages the OAuth flow so clients can await browser callback completion. */
  flowId: Schema.optional(Schema.NullOr(OAuthFlowId)),
  /** True when the browser redirect targets Skald Code directly and finishes without pasting. */
  autoCallback: Schema.optional(Schema.Boolean),
});
export type ProviderMcpSignInStartResult = typeof ProviderMcpSignInStartResult.Type;

export const ProviderMcpSignInCompleteInput = Schema.Struct({
  threadId: ThreadId,
  providerThreadId: ProviderThreadId,
  server: McpServerName,
  /** The address the browser was sent to after approving, usually a localhost page. */
  callbackUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(16_384)),
});
export type ProviderMcpSignInCompleteInput = typeof ProviderMcpSignInCompleteInput.Type;

export const ProviderMcpSignInCompleteResult = Schema.Struct({
  /** The environment's time, so a later notice that needs a sign-in again offers one. */
  signedInAt: IsoDateTime,
});
export type ProviderMcpSignInCompleteResult = typeof ProviderMcpSignInCompleteResult.Type;

export const ProviderMcpSignInWaitInput = Schema.Struct({
  threadId: ThreadId,
  providerThreadId: ProviderThreadId,
  server: McpServerName,
  flowId: OAuthFlowId,
});
export type ProviderMcpSignInWaitInput = typeof ProviderMcpSignInWaitInput.Type;

/** Standalone (settings-level) OAuth sign-in / sign-out for an HTTP MCP server. */
export const McpServerAuthTargetInput = Schema.Struct({
  server: McpServerName,
  projectId: Schema.optional(ProjectId),
});
export type McpServerAuthTargetInput = typeof McpServerAuthTargetInput.Type;

export const McpServerAuthStartInput = Schema.Struct({
  ...McpServerAuthTargetInput.fields,
  callbackOrigin: Schema.optional(CallbackOrigin),
  force: Schema.optional(Schema.Boolean),
});
export type McpServerAuthStartInput = typeof McpServerAuthStartInput.Type;

export const McpServerAuthCompleteInput = Schema.Struct({
  ...McpServerAuthTargetInput.fields,
  callbackUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(16_384)),
});
export type McpServerAuthCompleteInput = typeof McpServerAuthCompleteInput.Type;

export const McpServerAuthWaitInput = Schema.Struct({
  ...McpServerAuthTargetInput.fields,
  flowId: OAuthFlowId,
});
export type McpServerAuthWaitInput = typeof McpServerAuthWaitInput.Type;

/** Safe to show: never carries the callback URL, codes or tokens. */
export class ProviderMcpSignInError extends Schema.TaggedError<ProviderMcpSignInError>()(
  "ProviderMcpSignInError",
  {
    server: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class ProviderUploadFeedbackError extends Schema.TaggedError<ProviderUploadFeedbackError>()(
  "ProviderUploadFeedbackError",
  {
    threadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to upload feedback for thread ${this.threadId}.`;
  }
}
