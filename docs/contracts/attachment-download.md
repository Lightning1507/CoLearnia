# Tải tệp đã bind vào tin nhắn TEXT

Nguồn công việc S2-M2-03. Phần hiện có phục vụ tệp đính kèm tin gốc TEXT của S2-M2-02.

## HTTP

- GET /api/v1/channels/:channelId/files/:fileId/content dùng phiên đăng nhập. Server kiểm quyền hiện hành của kênh, conversation còn mở, tệp READY/STORED trong bucket đã cấu hình và binding hai chiều với tin nhắn. Người thiếu quyền đọc và tệp ngoài phạm vi trả 404. GET lại, kể cả với Range, thực hiện các kiểm tra này lại.
- 200 trả toàn bộ tệp. 206 hỗ trợ một khoảng byte đóng, mở cuối hoặc suffix. Khoảng sai, không thỏa mãn hoặc nhiều khoảng trả 416 cùng Content-Range với kích thước sau khi đã kiểm quyền. Không phát validator. Nếu có If-Range, trả toàn bộ tệp. HEAD dùng cùng kiểm quyền, bỏ qua Range và trả metadata của toàn bộ tệp mà không đọc object.
- Nội dung dùng Content-Disposition attachment, Cache-Control private, no-store và X-Accel-Buffering no. Không trả URL, bucket hay storage key cho client. Lỗi trước byte đầu có JSON, stream đã bắt đầu thì kết thúc kết nối khi đọc lỗi.
- UI TEXT gửi request có cookie và giới hạn một lượt tải trong cùng client kênh. Tệp giới hạn 10 MiB theo upload contract. Khi chuyển phạm vi hoặc mất kết nối UI, lượt tải đang chờ bị hủy.

## Admission và thu quyền

- ATTACHMENT_DOWNLOAD_BUDGET_JSON nhận JSON với processInFlight và perWorkspaceInFlight. Mỗi giá trị từ 1 đến 8, giới hạn Workspace không vượt process. Ví dụ cho môi trường test là {"processInFlight":2,"perWorkspaceInFlight":1}. Cộng giới hạn tải, upload và một slot cleanup phải nhỏ hơn MONGO_MAX_POOL_SIZE. Thiếu hoặc sai cấu hình đóng lượt tải. Dùng chung preflight R2 private, index và pool của upload. Không bổ sung index.
- Giữ coordinator trong bước ACL và đăng ký, sau đó nhả trước khi đọc R2. Read có backpressure, timeout R2 và giới hạn theo thời gian còn lại của phiên. Client đóng hoặc deny barrier của M1 hủy đọc upstream. Hook hiện hành bindUploadFence đợi các stream đã bắt tại lúc thu quyền thoát. Callback đợi drain chỉ giữ các stream đã bắt.
- Tắt admission bằng cách bỏ ATTACHMENT_DOWNLOAD_BUDGET_JSON. Compose staging chuyển biến vào server. Startup reconciliation và purge byte thuộc S2-M2-04.

## Bàn giao consumer runtime

- M2 (Minh Quân) quản lý admission, reader và việc đọc object private. M4 (Hoàng Quân) sở hữu entry và transition thu quyền. M5 (Minh) cung cấp vòng đời frame. M3 (Việt) cung cấp nguồn recording và vòng đời attempt. Theo dõi phần tích hợp còn mở trong S2-M2-03. Mã ticket consumer và điểm gọi cụ thể cần xác nhận với các bên nhận. [Phân công M2–M5](../proposals/m2-messaging-files.md) · [Vòng đời Activity](activity-lifecycle.md)
- Reader kiểm bản ghi, trạng thái và quyền đọc theo loại artifact dưới shared gate rồi gọi `registerDownload` khi gate vẫn còn giữ. Dùng actor từ phiên đã xác thực và Workspace/kênh từ bản ghi đã kiểm. Nếu lượt đọc phụ thuộc quyền LIVE, truyền session/epoch, participant, call generation, scope, audience epoch và policy revision từ authority M4. Đặt `requiresHostRole: true` khi quyền của lượt đọc phụ thuộc vai trò host. Reader truyền `signal` xuống nguồn, nhả gate trước khi đọc byte và gọi `release()` sau khi nguồn đã đóng, kể cả khi lỗi hoặc client hủy.
- `main.ts` nối closer download vào đường cleanup của M4. Transition đặt deny trước, rồi đợi đúng các reader cũ đã đóng trước khi ACK. Leave/revoke đối chiếu participant và call generation. Đổi phạm vi đối chiếu thêm scope và audience epoch, nên retry của lượt cũ không cắt lượt đọc sau khi vào lại. Đóng scope chỉ áp cho nhóm đang đóng hoặc cả scope được chỉ định khi kết thúc phiên. Đổi host chỉ thu lượt đọc cần vai trò host trong cutoff của lần chuyển quyền. Không đợi I/O dưới gate. Fence của M1 vẫn dùng các target và cutoff hiện hành.
- Composition hiện phục vụ TEXT. Test `main-runtime.integration.ts` đi qua Socket.IO `session.leave` và đăng ký reader fixture dưới LiveContext thật. Guard đối với metadata board/meeting đang giữ nguyên. [PoC MAIN động SCRUM-122](recording-dynamic-poc.md) chưa cung cấp reader hay bản ghi READY. Consumer frame/recording và các ca nguồn R2 thật vẫn cần ghép riêng.

## Xác minh trên môi trường tích hợp

Ghi lại commit/build, Node, MongoDB, proxy, cấu hình admission thực dùng và readiness. Dùng bucket R2 private dành cho test, dữ liệu tổng hợp và tài khoản test.

1. Tài khoản A upload và bind tệp vào tin TEXT. Tài khoản B tải từ timeline, đối chiếu byte và thử full GET và Range. Kiểm người ngoài, owner/admin thiếu grant PRIVATE, STAGED và sai kênh đều không lấy được byte. Sau khi cấp grant hợp lệ, kiểm B đọc được tin cũ còn lưu.
2. Giữ một lượt đọc đủ lâu rồi gọi kick, PRIVATE revoke hoặc logout qua entry thật. Kiểm HTTP và upstream dừng, request mới bị chặn, lượt ở scope khác tiếp tục và sau re-add cleanup cũ không cắt lượt mới. Ghi rõ build có mutation nào.
3. Hủy ở browser, đổi kênh, thử storage chậm hoặc lỗi và lấp đầy slot. Kiểm UI thoát trạng thái tải và một lượt hợp lệ tiếp theo lấy được slot.

Bài integration `attachment-upload.integration.ts` kiểm MongoDB, binding và HTTP logout bằng storage fixture. Ca logout giữ lượt đọc trước byte đầu, xác nhận cookie vừa thu bị từ chối và phiên độc lập của cùng user lấy lại được slot. Fixture áp dụng 2 slot/process và 1 slot/Workspace qua constructor. Các ca qua browser, proxy và R2 private vẫn cần chạy trên build tích hợp.
