import { commonErrorCodeSchema } from '@colearnia/contracts';
import { BoardFrameCaptureError } from './captureBoardFrame';

const labels = {
  reserve: 'Giữ chỗ',
  sync: 'Đồng bộ giữ chỗ',
  prepare: 'Chuẩn bị lưu ảnh',
  capture: 'Chụp và mã hóa PNG',
  preUpload: 'Kiểm tra trước upload',
  upload: 'Tải ảnh lên',
  commit: 'Xác nhận tạm dừng',
  download: 'Tải ảnh đã tạm dừng',
  cancel: 'Hủy giữ chỗ',
  resume: 'Trở lại hình trực tiếp',
} as const;

export type BoardFreezeStep = keyof typeof labels;

export class BoardFrameFailure extends Error {
  constructor(
    readonly code: string,
    readonly status?: number,
    readonly requestId?: string,
  ) {
    super(code);
  }
}

const hints: Record<string, string> = {
  FRAME_TOO_LARGE: 'Ảnh vượt giới hạn dung lượng. Hãy thử chia sẻ cửa sổ nhỏ hơn.',
  ENCODE_TIMEOUT: 'Trình duyệt hết thời gian mã hóa PNG.',
  ENCODE_FAILED: 'Trình duyệt không mã hóa được ảnh PNG.',
  CAPTURE_SECURITY: 'Trình duyệt chặn việc đọc hình từ nguồn chia sẻ.',
  VIDEO_NOT_READY: 'Nguồn chia sẻ chưa có hình để chụp.',
  SOURCE_CHANGED: 'Nguồn chia sẻ đã thay đổi.',
  BOARD_CHANGED: 'Trạng thái bảng đã thay đổi.',
  INTENT_EXPIRED: 'Lượt giữ chỗ đã hết hạn. Hãy thử lại.',
  DEPENDENCY_UNAVAILABLE: 'Dịch vụ lưu hình nhóm chưa sẵn sàng.',
  FORBIDDEN: 'Bạn không có quyền thực hiện thao tác trong phạm vi này.',
};

export function describeBoardFreezeFailure(step: BoardFreezeStep, error: unknown): string {
  const serverCode = commonErrorCodeSchema.safeParse(error instanceof Error ? error.message : null);
  const diagnostic = error instanceof BoardFrameFailure ? error : undefined;
  const code =
    diagnostic?.code ??
    (error instanceof BoardFrameCaptureError ? error.code : undefined) ??
    (serverCode.success ? serverCode.data : undefined) ??
    (error instanceof Error && error.name === 'TimeoutError'
      ? 'REQUEST_TIMEOUT'
      : 'UNEXPECTED_FAILURE');
  const reference = [code, diagnostic?.status && `HTTP ${diagnostic.status}`, diagnostic?.requestId]
    .filter(Boolean)
    .join(' · ');
  const hint = Object.hasOwn(hints, code) ? ` ${hints[code]}` : '';
  return `${labels[step]} thất bại [${reference}].${hint}`;
}
