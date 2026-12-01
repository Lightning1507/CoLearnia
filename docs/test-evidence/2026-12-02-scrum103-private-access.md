# SCRUM-103 — PRIVATE grant management

Ngày: 02/12/2026. Nhánh `feature/SCRUM-103-private-channel-access`, nền `origin/main` 18d5f0d. Working tree chưa commit/push/PR/deploy. Giữ nguyên thay đổi planning có sẵn.

## Đầu ra

- Contract/API/panel PRIVATE đã mount vào Workspace router/main và Quản lý kênh ứng dụng. OWNER/ADMIN quản lý độc lập quyền nội dung, thêm chính mình; server từ chối member/outsider, target incarnation/revision cũ và membership đang bị loại.
- Optional grant receipt bền, hai index, channel CAS, exact replay/read-back; shared durable PENDING deny qua restart, bounded recovery và retirement đúng capture. Internal cleanup UUID tách domain với operation client.
- TEXT/LIVE/active-upload fence dùng provider hiện có. Re-add không hồi tài nguyên hoặc STAGED cũ. privateGrantRevision giữ upload người khác hợp lệ khi channel revision thay đổi. READY history còn lưu theo ACL hiện hành. Cache/operation PRIVATE nằm trong lifecycle auth/Workspace và được dọn đúng scope.
- Script preflight/apply riêng cho operator; startup chỉ đọc. Chưa apply validator/index trên DB local/staging của người dùng.

## Kết quả cuối

| Kiểm                            | Kết quả / phạm vi                                                                                                                                                                                                                                   |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm check`                    | Exit 0: harness 55 tests /162 required source links và pins; prettier, eslint, types/build; 109 files /1348 unit và DOM tests đạt                                                                                                                   |
| Database integration            | 5 suites /48 đạt +1 ca R2 thật opt-in chưa chạy: private-access, private-access-runtime, attachment-upload, workspace-members-runtime, workspace-members                                                                                            |
| `pnpm media:smoke`              | Exit 0, native mediasoup worker/Router Opus/VP8; không chứng minh browser mic/camera/TURN                                                                                                                                                           |
| Chrome thật, web/API/DB fixture | Đăng nhập → Workspace → quản lý kênh PRIVATE khi chưa có grant → self-add → sidebar xuất hiện → dialog Hủy/Escape trả focus → gỡ → sidebar biến mất → re-add xuất hiện lại. Viewport 1414×820, không overflow ngang, kiểm bằng snapshot và ảnh thực |

DB test Mongo 8.0.16 replica set rs0, UUID database trên container không volume, loopback 27039; HTTP/Socket.IO/native media thật, storage object fixture. Một suite browser opt-in chạy riêng hoàn tất và tự dọn UUID DB; API 3107/web 5182. Không dùng MONGO_URI hoặc dữ liệu ứng dụng để seed/reset.

Các ca DB gồm: ACL/admin chưa có grant/self-add; stale membership; hai admin tranh revision; exact replay không gỡ grant mới; PENDING deny sau restart; recovery không phụ thuộc actor giữ role; completed+cleanupPending rồi re-add; capture watermark cũ không fence lại; cursor scope; mất response sau commit thật; provider chưa bind không nhận intent.

Ca consumer thật: thu PRIVATE LIVE đóng đúng native transport, subscription TEXT kênh khác còn nhận event; thu TEXT invalidates đúng subscription, auth/membership còn hiệu lực; re-add truy cập được. Upload/bind HTTP+DB: thay grant peer không phá bind, revoke chặn gửi, re-add không bind STAGED cũ, history đã bind đọc lại. Writer đang chạy bị upload fence abort, response 403, scratch dọn; DELETE_PENDING giữ quota khi chưa xác nhận xóa object, không lấy quyền đã thu làm bằng chứng byte đã xóa.

DOM regression gồm confirm/name, self-add/stamps, unknown response giữ operation/read-back không auto replay, completed+cleanupPending, hide list/actions sau confirmed denial và dọn cache PRIVATE/picker/operation khi mất Workspace, không dọn Workspace khác.

Lượt đầu kiểm có lỗi format/type/dependency effect, đã sửa và cổng cuối đạt. Lượt DB chạy cùng fixture browser trùng native port 40188, đã dừng fixture và chạy lại đủ 5 suites đạt. Timeout của test runtime do fixture tạo subscription trùng rồi invalidation đồng thời kích hoạt backpressure guard; đã sửa fixture kiểm event trên subscription hiện có, không bỏ guard hoặc tăng timeout.

## Giới hạn / bàn giao

- Download/Range consumer chưa có trong checkout nền: chưa chứng minh đóng stream tải thật. M2 S2-M2-03 phải nối hot closer/cold invalidation, giữ channel/user/generation; không dùng subscription thay evidence stream.
- R2 private thật chưa chạy. Artifact byte WRITING/DELETE_PENDING cần lifecycle/reconcile của provider M2; receipt grant không là ledger cleanup kho vô hạn. Chưa nghiệm thu group/board artifact, hai browser nghe/nhìn nhau, mobile/contrast, staging/hai mạng/TURN từ các test trên. M4 S2-M4-08 kiểm build tích hợp.
- Browser thật đã kiểm luồng quản trị một tài khoản; hai tài khoản/ACL/event/native được kiểm qua HTTP/Socket.IO. Không gọi fixture storage là kho R2 thật hoặc native media là camera/mic browser thật.
- Web build vẫn có cảnh báo chunk >500 kB hiện hữu; không chỉnh ngưỡng để che cảnh báo. Không log nội dung private/credential. Container test, API/Vite fixture, tab browser và sentinel đã dọn; không dừng dev server người dùng.
- Chưa chuyển Jira Done: cần review M4/M2, áp dụng preflight có kiểm soát và evidence consumer còn thiếu, checks/merge theo workflow.

## Sửa sau review trước commit

ADD mới cho grant còn hiệu lực cùng incarnation trả CONFLICT trước ghi, giữ nguyên receipt, grantedAt, Channel.revision và issuance watermark; exact replay vẫn trả receipt cũ. UI nhận diện grant đang hiệu lực trong trang đã tải và báo thành viên đã có quyền. Re-add sau revoke hoặc đổi incarnation vẫn được phép theo CAS/ACL hiện hành.

Regression DB kiểm cả receipt hiện hành và grant legacy chưa có receipt; HTTP upload → ADD thừa trả 409 → gửi attachment vẫn 201. Ca revoke/re-add tiếp tục chặn STAGED cũ. DOM kiểm không gửi ADD mới cho thành viên đã có grant. Năm suite DB chạy lại đạt 48, một ca kho R2 thật vẫn chưa chạy. Container test riêng đã dọn, không áp dụng migration lên DB ứng dụng.

Lượt `pnpm check` đầu sau sửa bị sandbox chặn bind loopback (`EPERM`); chạy lại nguyên lệnh với quyền loopback phù hợp, không sửa test/guard để né lỗi môi trường.
