# Tải tệp đã bind vào tin nhắn TEXT

Nguồn công việc S2-M2-03. Phần hiện có phục vụ tệp đính kèm tin gốc TEXT của S2-M2-02.

## HTTP

- GET /api/v1/channels/:channelId/files/:fileId/content dùng phiên đăng nhập. Server kiểm quyền hiện hành của kênh, conversation còn mở, tệp READY/STORED trong bucket đã cấu hình và binding hai chiều với tin nhắn. Người thiếu quyền đọc và tệp ngoài phạm vi trả 404. GET lại, kể cả với Range, thực hiện các kiểm tra này lại.
- 200 trả toàn bộ tệp. 206 hỗ trợ một khoảng byte đóng, mở cuối hoặc suffix. Khoảng sai, không thỏa mãn hoặc nhiều khoảng trả 416 cùng Content-Range với kích thước sau khi đã kiểm quyền. Không phát validator. Nếu có If-Range, trả toàn bộ tệp. HEAD dùng cùng kiểm quyền và metadata, không đọc object.
- Nội dung dùng Content-Disposition attachment, Cache-Control private, no-store và X-Accel-Buffering no. Không trả URL, bucket hay storage key cho client. Lỗi trước byte đầu có JSON, stream đã bắt đầu thì kết thúc kết nối khi đọc lỗi.
- UI TEXT gửi request có cookie và giới hạn một lượt tải trong cùng client kênh. Tệp giới hạn 10 MiB theo upload contract. Khi chuyển phạm vi hoặc mất kết nối UI, lượt tải đang chờ bị hủy.

## Admission và thu quyền

- ATTACHMENT_DOWNLOAD_BUDGET_JSON nhận JSON với processInFlight và perWorkspaceInFlight. Mỗi giá trị từ 1 đến 8, giới hạn Workspace không vượt process. Ví dụ cho môi trường test là {"processInFlight":2,"perWorkspaceInFlight":1}. Cộng giới hạn tải, upload và một slot cleanup phải nhỏ hơn MONGO_MAX_POOL_SIZE. Thiếu hoặc sai cấu hình đóng lượt tải. Dùng chung preflight R2 private, index và pool của upload. Không bổ sung index.
- Giữ coordinator trong bước ACL và đăng ký, sau đó nhả trước khi đọc R2. Read có backpressure, timeout R2 và giới hạn theo thời gian còn lại của phiên. Client đóng hoặc deny barrier của M1 hủy đọc upstream. Hook hiện hành bindUploadFence đợi các stream đã bắt tại lúc thu quyền thoát. Callback đợi drain chỉ giữ các stream đã bắt.
- Registry nhận MessagingRevocationTarget. Target RUNTIME có session ID, epoch, scope, user và giới hạn policy revision. Runtime upload công bố registerDownload với actor, Workspace, channel và runtime scope nếu có. Consumer M4 cần gọi port này dưới admission gate sau ACL, truyền signal vào nguồn đọc và gọi release khi nguồn đã đóng. Khi thu quyền, gọi fence với đúng target. Bản này mới mount consumer TEXT và M1. Frame và recording chưa có reader/binding runtime trên nhánh gốc, nên chưa có xác nhận end-to-end cho leave/close của M4 với hai artifact đó.
- Tắt admission bằng cách bỏ ATTACHMENT_DOWNLOAD_BUDGET_JSON. Compose staging chuyển biến vào server. Startup reconciliation và purge byte thuộc S2-M2-04.
