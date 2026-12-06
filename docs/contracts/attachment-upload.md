# S2-M2-01 · Upload tệp đính kèm riêng tư

## HTTP và cách đối soát

- `GET /api/v1/channels/:channelId/uploads` trả `{ data: { ready }, requestId }` với cookie đăng nhập và `Cache-Control: no-store`. Đây là trạng thái admission toàn runtime, gồm cấu hình tắt hoặc preflight chưa sẵn sàng. PUT vẫn kiểm quyền, phạm vi và readiness khi nhận upload.

- `PUT /api/v1/channels/:channelId/uploads/:uploadId` nhận đúng một part `file` dạng `multipart/form-data`. Dùng cookie đăng nhập, Origin hiện hành và `X-CSRF-Token`. `X-Upload-Bytes` là kích thước chính xác của tệp. `X-Upload-Sha256` là SHA-256 hex thường của chính các byte đó. Client tạo UUIDv7 và giữ nguyên ID cùng digest khi retry. Upload ID có tuổi tối đa 15 phút và dung sai đồng hồ tương lai một phút.
- `GET /api/v1/channels/:channelId/uploads/:uploadId` dùng cookie cùng phiên. Khi mất phản hồi PUT, tra GET bằng cùng ID trước. `200 STAGED` trả metadata đã kiểm. `UPLOADING` báo lượt đang chạy. `CLEANUP_PENDING` báo lượt không thể cấp tệp và có thể vẫn giữ byte quota. Lặp PUT cùng ID và cùng tiêu đề nội dung chỉ trả trạng thái cũ, không mở writer thứ hai. Đổi nội dung hoặc stamp quyền thì trả `409`. `404` có thể là ID chưa reserve hoặc scope không còn nhìn thấy. Khi scope còn hợp lệ, retry dùng cùng ID.
- Receipt STAGED gồm `uploadId, fileId, state, expiresAt, originalName, mimeType, byteSize, dimensions`. TXT có `mimeType: text/plain` và `dimensions: null`. Không trả khóa R2, digest, đường dẫn tạm, dữ liệu ACL hoặc URL tải. Khi trùng trong lúc xử lý, PUT có thể trả `202 UPLOADING`. Cả ba trạng thái dùng envelope `{ data, requestId }`.
- Thiếu phiên hoặc CSRF trả `401/403`. Kênh không thấy, sai scope hoặc ID chưa tồn tại trả `404`. Chủ kênh PRIVATE thiếu grant nội dung vẫn bị từ chối. Hash hoặc multipart sai trả `400`, quá byte trả `413`, kiểu/nội dung sai trả `415`, hết quota hoặc intent cũ trả `409`, bận hoặc hạ tầng chưa xác minh trả `503`.

Server có thể đóng kết nối khi từ chối body chưa được đọc. Nếu client nhận lỗi mạng thay vì mã HTTP, dùng GET để đối soát cùng upload ID. Nginx có thể trả 413 trước API khi vượt trần request.

Giai đoạn này nhận upload cho CHANNEL của kênh TEXT, gồm WORKSPACE và PRIVATE có grant. Thread của kênh dùng cùng scope khi consumer kiểm root/thread và bind. DIRECT, chat cuộc họp, FRAME và recording cần authority riêng. Bản này mới cấp file tạm cho consumer.

## Giới hạn, thu quyền và dọn byte

- Tối đa 10 MiB/tệp, 64 KiB phụ trội multipart, 500 MiB/Workspace, hai lượt/người cùng lúc. Cấu hình bổ sung trần toàn process, số lượt/Workspace, pixel ảnh, deadline và query. Upload không xếp hàng chờ khóa. Quota tính `max(byteSize, reservedBytes)` trên mỗi document, gồm DELETE_PENDING. Pool còn chỗ cho auth, chat và thu quyền. Chưa đo tải kết hợp.
- Workspace gate giữ trong lúc kiểm quyền, đọc quota và thay metadata. Reserve STAGED trước khi đọc. Busboy stream qua byte counter và SHA-256 vào scratch riêng. File-type chỉ đọc mẫu đầu. Sharp kiểm JPEG/PNG/WebP một ảnh, giới hạn pixel và giải mã toàn ảnh từ tệp tạm. PDF kiểm chữ ký và dấu kết thúc. TXT kiểm UTF-8 và từ chối control/markup cơ bản. Đây là kiểm định dạng, chưa là quét malware hay phân tích toàn bộ PDF.
- Chỉ ghi R2 sau kiểm nội dung và ACL/stamp. Object key ngẫu nhiên do server cấp. Ghi WRITING bền trước PutObject. Kho xác nhận thì ghi STORED, kiểm lại ACL/stamp và công bố STAGED đã kiểm. Hủy request/thu quyền dừng luồng. Native decode giữ slot tới khi kết thúc. Kết quả PutObject chưa rõ giữ WRITING và reservation để đối soát. Không gửi lại mù hoặc nhả quota khi chưa rõ byte.
- Service chuẩn hóa ID kênh về hex thường trước khi lưu slot để fence nhận diện đúng writer. Fence đóng lượt đang chạy sau khi deny được cài. Drain chạy ngoài gate. Startup dọn scratch của process trước admission. Sau restart, upload chưa hoàn tất không khôi phục writer.
- Sweeper xử lý tối đa tám hàng hết hạn/lượt theo `cleanupAfter, _id`. Cursor trong process tiến qua cả hàng lỗi hoặc tạm bận và quay lại đầu khi hết hàng. Restart bắt đầu lại từ đầu trên metadata bền. Hàng lỗi giữ metadata và quota để thử lại ở vòng sau. Sweeper xác nhận xóa R2 rồi mới bỏ metadata và quota. Không dùng TTL để xóa metadata còn giữ byte.
- Mỗi PUT attachment mới ghi file ID do server cấp vào metadata riêng của object. Với WRITING đã hết hạn, chưa bind và không còn writer trong process, sweeper dùng HEAD ngoài gate để kiểm ID và số byte. Chỉ khi khớp cả hai, server mới ghi majority DELETE_PENDING/STORED dưới gate rồi xóa object ngoài gate. Trạng thái STORED giữ lần xác nhận qua restart hoặc mất ACK DELETE để lần sau thử xóa lại mà không cần thấy object nữa. Quota được trả sau ACK xóa.
- HEAD trả thiếu object, lỗi, sai metadata hoặc gặp object cũ chưa có file ID thì giữ WRITING và quota. HEAD 404 chỉ nói rằng object chưa tồn tại tại thời điểm đọc, vì PUT mất ACK có thể còn đang chạy phía kho. [Consistency model của Cloudflare R2](https://developers.cloudflare.com/r2/reference/consistency/#negative-reads-and-in-flight-writes).

## Bàn giao consumer

- [S2-M2-02](text-messaging.md#đính-kèm-tệp-vào-tin-gốc-text-s2-m2-02) dùng `fileId` của receipt STAGED. `bindStagedAttachmentsHeld` nhận snapshot quyền TEXT từ shared gate actor/Workspace hiện tại và MongoDB session của thao tác gửi, rồi chuyển STAGED sang READY cho đúng message bằng CAS. `findStagedAttachmentHeld` tiếp tục cung cấp tra STAGED đã kiểm quyền. Một file chỉ bind một đích.
- Consumer tải chỉ đọc nguồn READY đã bind hợp lệ, tái kiểm ACL khi đọc và áp Content-Disposition attachment, no-store và nosniff.

Đối chiếu [quy ước API](api-conventions.md), [vòng đời](../database/lifecycle.md), [giới hạn](../capacity.md) và [rollout](../runbooks/staging-configuration.md#upload-tệp-đính-kèm-s2-m2-01).
