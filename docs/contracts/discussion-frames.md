# DISCUSSION FRAME — SCRUM-136

`source-s2-m5-04` · FR-06-02–05. Tái sử dụng board/intent M5-03,
StageCanvasOverlay, M3 source/stage, M4 authority/closers và R2/parser/Sharp M2.
ACTIVITY dùng cùng luồng theo [SCRUM-137](activity-boards.md); MAIN không có FRAME.

## API và quyền

Socket BEGIN giữ chỗ, POST prepare ghi allocation, browser capture intrinsic
decoded video thành PNG, PUT upload private, POST commit recheck rồi publish.
Upload/storage I/O ở ngoài mutation gate; gate chỉ giữ validation và bounded DB
write. Không tin actor/source/owner do browser khai. Mỗi biên kiểm auth/socket,
group membership/location/mode/phase, epoch/call/audience/policy và board/source.

Endpoint dưới `/api/v1/live-sessions/board/frames`, envelope JSON hiện hành:

| Method/path            | Input                                                                                              | Output                               |
| ---------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------ |
| POST `/prepare`        | `BoardFramePrepare`                                                                                | `{fileId, limits: BoardFrameConfig}` |
| PUT `/:fileId`         | multipart `file`, header `X-Board-Context: BoardFrameRequest`, `X-Upload-Bytes`, `X-Upload-Sha256` | `BoardFrozenFrame`                   |
| POST `/commit`         | `BoardFrameCommit`                                                                                 | event `FRAME`                        |
| POST `/resume`         | `BoardFrameResume`                                                                                 | `{resumed:true}`                     |
| GET `/:fileId/content` | `X-Board-Context: BoardFrameRequest`                                                               | PNG private/no-store                 |

Mutations cần CSRF. GET kiểm current runtime frame trước storage read và trước
gửi byte, không public URL/cache. Sai quyền 403, stale/source/context 409,
metadata không có 404, payload/MIME 413/415, dependency chưa sẵn sàng 503.
Chỉ DISCUSSION/GUIDANCE được tạo frame. Browser không stop/pause track,
Consumer/transport hoặc AudioGraph khi freeze/resume.

Snapshot nhóm thêm `frame` nullable; event FRAME chỉ có context nhóm. Nét FROZEN
mang frameId, không TTL; LIVE nhóm giữ TTL hiện hành. Clear kiểm chủ frame hiện
còn quyền hoặc host đủ quyền context; undo chỉ nét actor. Source đổi/dừng trước
publish từ chối commit; sau publish giữ frame/nét, resume về source hiện tại hoặc
không nguồn. Hình và overlay dùng chung contain rectangle, không capture CSS/DOM.

## Nét vẽ và tẩy

MAIN giữ nét thường tới khi đổi nguồn hoặc xóa. Tùy chọn nét tạm MAIN hiện
hết hạn sau 3 giây. TTL nét LIVE của nhóm vẫn lấy từ cấu hình nhóm. Nét
FROZEN giữ cho tới khi resume hoặc đóng context. `ERASE` chỉ xóa nét của
chính tác giả khi người đó vẫn có quyền vẽ trên board hiện hành và dùng
cùng event xóa nét với `UNDO`.

## Ownership, retry và cleanup

`files.boardFrame` giữ allocation đầy đủ, INTENT/BIND/retirement command,
releaseOperationId ổn định, publication marker và danh sách ref. Một ref thuộc
group context, không thuộc socket. Member leave chỉ thu transfer/intent chưa
công bố của actor; không rút frame chung. Scope/session close dùng marker M2/M4.

BIND ghi ref tạm còn expiry; marker publication mới bỏ expiry. Commit kiểm lại
sau DB I/O rồi mới công bố FROZEN. Port trả completed/rejected/pending kèm command
đối soát đầy đủ; timeout không được coi rollback. Retry giữ ref/frame/version/
sequence. Resume fence nét trong khi durable release chưa rõ, đối soát journal
rồi hoàn tất context RAM; late retry không resume frame thay thế.

Compensation rút đúng ref, dùng retry set bị chặn bởi admission prepare và sweep
hiện có. Upload lỗi giữ key/ownership/DELETE_PENDING; PUT chưa xác định vẫn
pending cho tới khi object identity được xác nhận. Sweeper batch hữu hạn không
xóa ref lạ. Receipt giữ trong phiên; session ENDED và hết byte/ref mới dọn record.
Cold bootstrap M2 hiện có đánh dấu FRAME cũ trước admission; sweeper mới xử lý
đúng epoch/allocation. Sweeper legacy bỏ qua record có boardFrame. Không restore
board hoặc grant từ metadata khi restart.

## Cấu hình và provision

`BOARD_FRAME_CONFIG_JSON` mặc định rỗng; cần object gồm `maxBytes`, `maxWidth`,
`maxHeight`, `maxPixels`, `workspaceBytes`, `processInFlight`. PNG là profile đầu
tiên; trần 10 MiB, side 8192, 16 triệu pixel, 1–4 slots. Quota/rollout cụ thể cần
review M2/M3/M4; fixture không là mặc định production.

Dùng chung ATTACHMENT_UPLOAD_ENABLED, private R2/privacy preflight và upload
budget; download budget hợp lệ tham gia tính pool. FRAME + upload + download +
cleanup slots phải nhỏ hơn Mongo pool; FRAME slots × maxBytes không vượt
processBytes của upload profile. Thiếu config/index/validator thì fail closed.

Provision có review trên DB riêng: ghép `boardFrameFileValidator` vào `$and` của
validator files hiện có, giữ nguyên attachment/recording clauses, strict/error;
tạo `boardFrameIndexes` từ `apps/server/src/files/board-frame-service.ts` cùng
index M2 hiện có. Dùng chung `ix_board_frame_cleanup` với meeting-artifact
sweeper. Trên DB đã có `ix_frame_pending_cleanup` tương đương, preflight chấp nhận
tên cũ và runtime dùng hint theo key. Đối chiếu key theo thứ tự và options bằng
`getIndexes()` trước khi provision. Nếu thiếu cả hai, tạo tên chuẩn. Nếu index
hiện có khác định nghĩa, giữ nguyên và chuyển DBA review. Kiểm thêm các index
`ix_frame_group_close`, `ix_meeting_group_close` và các index dọn chat trong
[runbook cleanup](session-bootstrap-metadata.md#dọn-byte-và-tham-chiếu-sau-khi-phiên-kết-thúc).
Startup chỉ preflight, không tự collMod/createIndex DB người
dùng. Compose đã forward biến mới; không có secret mới hoặc deploy trong task.

Xem [evidence và giới hạn](../test-evidence/2026-12-08-scrum-136-dependency-review.md).
Server không chứng thực từng pixel ảnh client đúng nguồn. Browser fixture có
video synthetic WebRTC/object double; không suy thành R2 thật, thiết bị thật,
hai mạng/TURN hoặc OS crash/restart. M2 review provider/ref/schema, M3 source/media,
M4 lifecycle/cold barrier trước nghiệm thu và rollout.
