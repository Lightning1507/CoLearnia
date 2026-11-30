import type { CommonErrorCode } from '@colearnia/contracts';

export class UploadError extends Error {
  constructor(
    readonly code: CommonErrorCode,
    message: string = code,
  ) {
    super(message);
  }
}
