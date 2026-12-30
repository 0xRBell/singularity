export type CodeSessionErrorCode =
  | 'NOT_FOUND'
  | 'WORKTREE_LOCKED'
  | 'DIRTY_WORKTREES'
  | 'WORKTREE_IN_USE'
  | 'ARCHIVED'
  | 'TURN_RUNNING'
  | 'UNSUPPORTED_CODE_MODE'
  | 'FORBIDDEN'
  | 'INVALID_MOUNT'
  | 'DUPLICATE_MOUNT'
  | 'INVALID_STATE'
  | 'INVALID_SKILL'
  | 'INVALID_MODEL'
  | 'OPEN_PULL_REQUEST'
  | 'UNINTEGRATED_COMMITS'
  | 'INVALID_PR_REF'
  | 'PR_NOT_FOUND'
  | 'PR_BINDING_NOT_FOUND'
  | 'GH_UNAVAILABLE'
  | 'BRANCH_CHECKED_OUT'
  | 'PARENT_HEAD_UNAVAILABLE'
  | 'INVALID_ATTACHMENT'
  | 'worktree_busy'
  | 'agent_busy'
  | 'AUTO_POLICY_DISABLED'
  | 'INVALID_CWD'
  | 'AGENT_ARCHIVED'
  | 'PROVIDER_AMBIGUOUS'
  | 'PROVIDER_NOT_FOUND';

export class CodeSessionError extends Error {
  public readonly status: 400 | 403 | 404 | 409 | 422 | 500 | 502;
  public readonly code: CodeSessionErrorCode | string;
  public readonly extra: Record<string, unknown>;

  constructor(
    status: 400 | 403 | 404 | 409 | 422 | 500 | 502,
    code: CodeSessionErrorCode | string,
    message: string,
    extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'CodeSessionError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }

  public toResponseBody(): Record<string, unknown> {
    return {
      error: this.message,
      code: this.code,
      ...this.extra,
    };
  }
}
