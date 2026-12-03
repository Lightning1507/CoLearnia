# SCRUM-130 — Deadline ACTIVITY

## Mục tiêu và nguồn

Triển khai TIMER-01 theo [group modes](../product/group-modes.md) và [lifecycle ACTIVITY](../contracts/activity-lifecycle.md). Đầu vào SCRUM-129/SCRUM-126 đã có trên main. Thời lượng dùng deadline server đã chốt; không thêm pause/extend/end thủ công, timer DISCUSSION hoặc collection mới.

## Hướng triển khai

Tái sử dụng lifecycle ACTIVITY và maintenance một giây của MAIN runtime. Khi hết hạn, cài deny và cleanup đúng round dưới Workspace gate; thu scope nhóm, share/help và pending, đưa người còn ở nhóm về MAIN sau xác nhận thu quyền. Người đã ở MAIN giữ nguyên thiết bị. Lỗi provider giữ ACTIVITY_ENDING và retry hữu hạn; byte cleanup tách khỏi xác nhận quyền. Callback/request cũ không được đổi round/generation mới.

Reconcile trước các đường cấp quyền và projection; deadline là ranh giới quyền ngay cả khi maintenance trễ hoặc host mất mạng. Dùng round/deadline/serverTime hiện hành cho countdown MAIN và nhóm, giữ capability tương thích client cũ. Không thêm đồng hồ ở client để quyết định authority.

## Các bước và kiểm chứng

1. Viết test lỗi trước triển khai: hết hạn khi host offline, nhóm rỗng, người tự về MAIN, scope cleanup chậm/lỗi, join/leave đang await, reconnect và callback đời cũ.
2. Bổ sung expiry vào cùng lifecycle, thu toàn scope và mọi handle bắt buộc trước GUIDANCE; nối gate/maintenance thật và dọn trạng thái khi end/restart.
3. Kiểm production Socket.IO, MongoDB và native media: nguồn nhóm bị đóng, MAIN không bị reset, projection nhất quán và DISCUSSION chỉ được nhận sau khi thu quyền xong. Guard chat/board không thay bằng chứng provider thật.
4. Cập nhật contract, chạy check/integration/media smoke và review diff. Commit/push, mở PR đúng template, request M3 review cùng M2/M5 kiểm cleanup; Jira In Review, chưa Done hoặc merge/deploy.

## Kết quả kiểm chứng ngày 02/12/2026

Trên Windows, Node 26.13.1 và pnpm 11.5.2:

- `pnpm check` đạt: harness, format, lint, typecheck, 1.368 unit test và build. Build web còn cảnh báo kích thước chunk trên 500 kB.
- Bộ tích hợp `activity-deadline`, `activity-lifecycle`, `activity-draft`, `discussion-lifecycle`, `host-transfer`, `host-succession`, `main-auth-media` đạt 23 test qua cấu hình database, với MongoDB replica set local và native mediasoup.
- `pnpm media:smoke` đạt; 203 test gần thay đổi tại lifecycle, registry và device media đạt.

Clock được điều khiển trong fixture; scheduler và gate sử dụng entry runtime thật. Chưa kiểm trình duyệt, TURN hoặc staging. Chat/frame/board chưa mount consumer thật trong composition này; guard không thay bằng chứng cleanup của provider. Phần tích hợp đó phải kiểm lại khi consumer được mở. Chờ review và nghiệm thu các bên theo Jira.
