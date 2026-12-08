# SCRUM-114 — reservation và writer runtime

Provider `createRecordingRuntime` nhận MongoDB, Workspace coordinator, hàm xác minh host/session từ M4, scratch path và ngân sách đã cấu hình. Consumer M3/M4 gọi provider nội bộ trong SCRUM-123. Chạy index preflight trước khi cấp reservation. Tài nguyên byte nằm ở variant `RECORDING` trong `files`. Lượt cấp reservation ghi đồng thời recording và file theo transaction.

Cài manifest `recordingIndexes` trên database triển khai theo quy trình [index preflight](../runbooks/mongodb-transactions.md). Runtime yêu cầu thư mục tạm riêng và các giới hạn process, mỗi bản ghi, kích thước chunk, lease và deadline query. Các giá trị do build tích hợp cung cấp. Retry Start giữ nguyên định danh theo actor/session/ý định. Consumer phải chờ mỗi lần ghi trước khi gửi chunk tiếp theo.

Lease hết hạn chặn lần ghi hoặc claim mới. Cleanup chỉ thu tài nguyên khớp attempt và yêu cầu chứng cứ writer đã đóng nếu đã claim. Reservation còn giữ nếu chưa xác minh dừng hoặc chưa xóa byte tạm. Handoff chỉ diễn ra sau khi nguồn xác nhận đã dừng và writer hợp lệ đã đóng. SCRUM-115 nhận artifact để kiểm media và lưu R2.

Phạm vi kiểm ở PR này là provider nội bộ với MongoDB replica set và tệp thật. Gắn với recorder động và kiểm cut-off giữa lần ghi thuộc lượt tích hợp SCRUM-123. TBD cho rollout tích hợp gồm ngân sách byte/lease hiệu lực, quyền scratch trên host, khả năng phục hồi sau crash và cơ chế pipeline gọi provider.

## Finalizer SCRUM-115

Sau khi recorder gọi handoff và ghi `PROCESSING`, worker của server dùng artifact đã đóng để xác minh media, lưu R2 và commit receipt. Worker chạy khi đường upload riêng tư đã qua preflight, có index `ix_recording_pending_finalization` trên `files` với key `{ purpose: 1, "recordingArtifact.temporary.deletedAt": 1, _id: 1 }`, và có đường dẫn tuyệt đối `RECORDING_SCRATCH_ROOT` và `RECORDING_FFPROBE_PATH`. Dùng cùng scratch bền của recorder, tách khỏi scratch attachment. Image server có `/usr/bin/ffprobe`.

Attempt có lỗi artifact xác định trước transfer chuyển sang `FAILED` và file sang `DELETE_PENDING` trong một transaction. Worker giữ reservation tới khi xác nhận xóa tệp. Sau khi bắt đầu transfer, retry dùng operation và bucket đã ghi bền. Kết quả chưa rõ tiếp tục chờ đối soát.
