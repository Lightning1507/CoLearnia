# Board ACTIVITY — SCRUM-137

`source-s2-m5-05` · S2-M5-05 · FR-06-02–05 / FR-10-01 / FR-14-02.

## Runtime, identity và source

ACTIVITY dùng cùng board/intent/frame runtime, HTTP API, private storage provider,
renderer và capture decoded video với [DISCUSSION FRAME](discussion-frames.md).
Không thêm event, collection, storage provider, timer hoặc cấu hình production.
Snapshot/stroke giữ [wire contract nhóm](group-board-intents.md).

M4 `registry.withContext` phân giải session epoch, currentLocation, group mở,
roundId/deadline hiện hành, membership và host help. Mỗi start tạo round UUID
và group UUID mới; groupId không được tái sử dụng giữa các lượt. Vì vậy bộ
session/epoch/groupId cùng boardId/contextVersion đã định danh đời board và ref;
không thêm round field vào DTO FRAME. Source lấy từ SCREEN PUBLISHING thuộc đúng
group qua `resolveBoardSource`, kèm sourceId/generation/revision và share lease.
Không nhận MAIN hoặc nguồn nhóm khác khi ACTIVITY chưa share.

Frame read/prepare/commit/resume chỉ nhận GROUP. DISCUSSION cần GUIDANCE;
ACTIVITY cần ACTIVE context do M4 cấp, phase ACTIVITY và deadline chưa hết theo
server. Commit kiểm lại sau bind/publication I/O. FROZEN giữ nguồn/frame đã chốt
khi SCREEN dừng/đổi; resume bỏ context cũ và lấy SCREEN hiện hành hoặc no-source.
RoomShell giữ board mounted khi ACTIVITY mất nguồn để vẫn tải/render frame;
quyền đọc board không tự bật share layout. Khi chưa share hoặc Resume về no-source,
lưới camera tiếp tục hiển thị; stage lớn chỉ bật khi có nguồn hình hoặc snapshot
FROZEN hiện hành. Subscription board vẫn mounted trong stage ẩn để nhận frame.
Board không giữ media track hoặc tự phát lại video. Cache hook tách thêm roundId ngoài
session/epoch/callGeneration/audienceEpoch/group, hủy request cũ khi đổi lượt.
GET frame gặp 503 do slot/dependency bận được retry tối đa hai lần (250/500 ms)
trong cùng deadline 15 giây; không retry deny/stale hoặc replay write. Đổi scope/
help hủy cả request và backoff. Không tăng trần FRAME/pool để phục vụ hai nhóm.

## Quyền, help và lifecycle

Host chỉ đọc/vẽ/clear nhóm đang help theo context M4; role HOST không tự mở mọi
nhóm. Get frame, intent lookup và mutation đều đi qua gate hiện hành. Event
fanout chỉ gửi peers cùng scope với call/audience/policy stamp của từng người.
Undo chỉ nét của actor; clear theo frame owner/live source owner hoặc host có
quyền context, vẫn cần UI confirmation.

Production composition đã mount `cleanup.board` vào cùng revocation/reconnect/
end adapters M4. Start cancellation và expiry dùng SCOPE cleanup; self-return,
help leave/switch và host transition dùng cleanup theo identity đã chụp. Board
revoke hủy intent; actor leave không xóa shared frame. Download closer thu transfer
và staged upload của actor; artifact closer đánh dấu frame của scope đóng;
M2 sweeper dọn ref/bytes có ownership đúng. Quyền bị thu trước khi grant scope
mới; `cleanupPending` phản ánh byte cleanup riêng, không giữ quyền đọc frame.

Deadline và callback cũ thuộc lifecycle M4, không có timer board cạnh tranh.
Partial-start chưa cấp GROUP trước atomic commit, nên không thể tạo board/frame
qua API trong phase STARTING; cancellation vẫn thu các scope của attempt đó.
Cleanup lượt cũ chỉ nhắm group UUID cũ, không chạm frame của lượt mới.

Cold bootstrap hiện có dùng durable files/session metadata để đánh dấu FRAME
cũ trước admission, không restore grant/board từ DB. Test bootstrap ACTIVITY
kiểm allocation/bind thật trong Mongo và canary không liên quan, nhưng dùng
object double và không kill OS process. Không coi đây là nghiệm thu crash/R2.

## Kiểm chứng và review

Xem [evidence SCRUM-137](../test-evidence/2026-12-08-scrum-137-activity-board.md).
M4 review lifecycle/authority; M3 review source/capture/media; M2 review
private provider/ref/cold cleanup. R2 thật, kill/restart, thiết bị thật/hai mạng/
TURN và tải kết hợp vẫn cần acceptance riêng trước rollout. Không chọn thêm
quota/retention/schema trong task này.
