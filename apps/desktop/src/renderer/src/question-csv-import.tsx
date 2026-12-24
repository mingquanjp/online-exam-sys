/** @file Màn chọn CSV, kiểm lỗi, xem trước và theo dõi nhập ngân hàng. */
import { useRef, useState, type ChangeEvent } from 'react';
import type { AdminTopic } from '../../shared/desktop-api';
import { CSV_HEADERS, CSV_MAX_BYTES } from '../../shared/question-csv';
import type { CsvImportController } from './use-csv-import';
import { difficultyLabels } from './bank-editor';
import './question-csv-import.css';

const PAGE_SIZE = 5;

/** @brief Tải CSV UTF-8 có BOM; mẫu không chứa dữ liệu ngân hàng thật. */
function downloadTemplate(): void {
  const csv = '\uFEFF' + CSV_HEADERS.join(',') + '\r\n' +
    'TCP cung cấp kiểu dịch vụ nào?,Luồng byte tin cậy,Datagram,Quảng bá,Không kết nối,A,Dễ\r\n';
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = 'mau-cau-hoi.csv';
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * @brief Chỉ chọn/hiển thị file ở renderer; main kiểm nội dung, bridge/server quyết định lưu.
 * @param props Controller của App giữ qua reconnect, chủ đề và callback quay về ngân hàng.
 * @return Workspace nhập CSV có phân trang, không tạo vùng cuộn dọc bên trong bảng.
 */
export function QuestionCsvImport({ controller, topics, onClose }: {
  controller: CsvImportController; topics: AdminTopic[]; onClose(): void;
}) {
  const [page, setPage] = useState(1);
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [reading, setReading] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const batch = controller.state!;
  const locked = controller.busy || reading;
  const errors = batch.rows.filter((row) => row.error !== '');
  const rows = errorsOnly ? errors : batch.rows;
  const shown = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const started = ['running', 'paused', 'unknown', 'done'].includes(batch.phase);
  const configureLocked = locked || started;
  const topic = topics.find((item) => item.topic_id === batch.topicId);
  const topicInvalid = topic === undefined || (batch.active && !topic.active);
  const canImport = batch.rows.length > 0 && errors.length === 0 && !batch.message && !topicInvalid && !locked;
  let step = 1;
  if (batch.phase === 'preview') {
    step = 2;
  } else if (started) {
    step = 3;
  }

  /** @brief Đọc tối đa 1 MiB, từ chối UTF-8 lỗi và bỏ kết quả cũ khi màn đã chuyển. */
  async function chooseFile(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file === undefined || locked || configureLocked) {
      return;
    }
    setReading(true);
    setPage(1);
    setErrorsOnly(false);
    try {
      if (!file.name.toLowerCase().endsWith('.csv') || file.size > CSV_MAX_BYTES) {
        controller.fileError('Chọn file .csv UTF-8, dung lượng tối đa 1 MiB.');
        return;
      }
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      await controller.preview(text, file.name, batch.topicId, batch.active);
    } catch {
      controller.fileError('Không đọc được file UTF-8. Lưu lại dưới dạng CSV UTF-8 rồi thử lại.');
    } finally {
      setReading(false);
    }
  }

  /** @brief Đóng đợt nhập khi đã rõ kết quả; xác nhận riêng nếu còn câu chưa gửi. */
  function close(): void {
    if (locked || batch.phase === 'unknown') {
      return;
    }
    if (batch.next > 0 && batch.next < batch.rows.length) {
      setConfirmClose(true);
    } else {
      onClose();
    }
  }

  return <section className="csv-import" aria-labelledby="csv-title">
    <div className="bank-controls-heading"><div><h1 id="csv-title">Nhập câu hỏi từ CSV</h1>
      <p>Mỗi file nhập vào một chủ đề. Xem trước và kiểm tra trước khi lưu.</p></div>
      <button className="bank-button" disabled={locked || batch.phase === 'unknown'} onClick={close}>Về ngân hàng</button>
    </div>
    <ol className="csv-steps" aria-label="Các bước nhập CSV">{['Chọn file', 'Kiểm tra và xem trước', 'Nhập và kết quả'].map((label, index) =>
      <li key={label} aria-current={step === index + 1 ? 'step' : undefined} data-complete={step > index + 1}>
        <span>{index + 1}</span>{label}</li>)}</ol>
    {!started && <section className="bank-panel bank-editor csv-config" aria-labelledby="csv-file-title">
      <h2 id="csv-file-title">Chuẩn bị câu hỏi</h2>
      <label>Chủ đề nhận câu hỏi<select name="csv_topic" value={batch.topicId} disabled={configureLocked}
        onChange={(event) => controller.configure(event.target.value, batch.active)}>
        <option value="">Chọn chủ đề</option>{topics.map((item) => <option key={item.topic_id} value={item.topic_id}>
          {item.name}{!item.active && ' (tạm ngừng sử dụng)'}</option>)}</select></label>
      <label className="bank-usage"><input name="csv_active" type="checkbox" checked={batch.active} disabled={configureLocked}
        onChange={(event) => controller.configure(batch.topicId, event.target.checked)} />
        <span><strong>Cho phép sử dụng các câu hỏi sau khi nhập</strong><span className="bank-editor-hint">
          Các câu hỏi này có thể được chọn khi tạo đề mới. Bạn có thể thay đổi sau trong ngân hàng.</span></span></label>
      {batch.topicId !== '' && topicInvalid && <p role="alert" className="bank-field-error">Chủ đề chưa khả dụng. Chọn chủ đề đang sử dụng hoặc bỏ chọn cho phép sử dụng.</p>}
      <div className="csv-file"><div><strong>{batch.filename || 'Chưa chọn file'}</strong>
        <p>CSV UTF-8 · Tối đa 100 câu · Tối đa 1 MiB</p></div><div className="bank-actions">
        <button className="bank-button" disabled={locked || batch.topicId === ''} onClick={() => fileInput.current?.click()}>
          {batch.filename ? 'Chọn file khác' : 'Chọn file CSV'}</button>
        <button className="bank-button" disabled={locked} onClick={downloadTemplate}>Tải file mẫu</button>
      </div></div>
      <input ref={fileInput} className="csv-file-input" type="file" accept=".csv,text/csv" aria-label="File câu hỏi CSV" onChange={(event) => void chooseFile(event)} />
      <p className="bank-editor-hint">7 cột theo mẫu: Nội dung, A, B, C, D, Đáp án đúng, Độ khó. Độ khó: Dễ, Trung bình hoặc Khó.
        Nội dung tối đa 4096 byte UTF-8; mỗi phương án tối đa 1024 byte. Số câu là thứ tự bản ghi, không phải số dòng khi ô có xuống dòng.</p>
    </section>}
    {reading && <p role="status">Đang đọc và kiểm tra file…</p>}
    {batch.message && <div className="csv-alert" role="alert">{batch.message}</div>}
    {!started && batch.rows.length > 0 && <>
      <div className="csv-alert" data-error={errors.length > 0} role="status">
        {errors.length > 0 ? `${errors.length} câu cần sửa — chưa nhập câu nào. Sửa file rồi chọn lại.` : `${batch.rows.length} câu hợp lệ — chưa ghi vào ngân hàng.`}
      </div>
      <section className="bank-panel" aria-labelledby="csv-preview-title"><div className="bank-controls-heading csv-table-heading">
        <div><h2 id="csv-preview-title">Xem trước câu hỏi</h2><p>{batch.rows.length - errors.length} hợp lệ · {errors.length} cần sửa</p></div>
        {errors.length > 0 && <button className="bank-button" onClick={() => {
          setErrorsOnly(!errorsOnly);
          setPage(1);
        }}>{errorsOnly ? 'Xem tất cả' : 'Chỉ xem câu lỗi'}</button>}
      </div>
      <table className="csv-table"><thead><tr><th>Câu</th><th>Nội dung và phương án</th><th>Độ khó</th><th>Đáp án</th></tr></thead>
        <tbody>{shown.map((row) => <tr key={row.number} data-error={Boolean(row.error)}><td>{row.number}</td>
          <td><p className="csv-prompt">{row.cells[0]}</p>{row.error && <p className="bank-field-error">{row.error}</p>}
            <details><summary>Xem phương án câu {row.number}</summary><dl>{['A', 'B', 'C', 'D'].map((choice, index) =>
              <div key={choice}><dt>{choice}.</dt><dd>{row.cells[index + 1] || '(Chưa có nội dung)'}</dd></div>)}</dl></details></td>
          <td>{row.draft && difficultyLabels[row.draft.difficulty]}{!row.draft && row.cells[6]}</td><td>{row.cells[5]}</td></tr>)}</tbody>
      </table>
      <div className="bank-pagination"><p>Câu hiển thị {(page - 1) * PAGE_SIZE + 1}–{Math.min(page * PAGE_SIZE, rows.length)} / {rows.length}</p>
        <nav className="list-pagination" aria-label="Phân trang xem trước CSV"><button className="bank-button" disabled={page <= 1} onClick={() => setPage(page - 1)}>Trang trước</button>
          <span aria-current="page">Trang {page}/{pages}</span><button className="bank-button" disabled={page >= pages} onClick={() => setPage(page + 1)}>Trang tiếp</button></nav></div>
      </section>
      <div className="bank-actions csv-submit"><p className="bank-editor-hint">Thêm câu mới, không cập nhật đè. Nhập lại cùng file sẽ tạo thêm câu hỏi.</p>
        <button className="bank-button primary" disabled={!canImport} onClick={() => void controller.start()}>Nhập {batch.rows.length} câu hỏi</button></div>
    </>}
    {started && <section className="bank-panel bank-editor csv-progress" aria-labelledby="csv-progress-title">
      <h2 id="csv-progress-title">{batch.phase === 'done' ? 'Nhập câu hỏi hoàn tất' : 'Tiến độ nhập câu hỏi'}</h2>
      <p>{batch.filename} · {topic?.name ?? 'Chủ đề đã chọn'}</p>
      <progress max={batch.rows.length} value={batch.next} aria-label="Số câu đã xác nhận lưu" />
      <div className="csv-metrics"><div><strong>{batch.next}</strong><span>Đã lưu thành công</span></div>
        <div><strong>{batch.phase === 'unknown' ? 1 : 0}</strong><span>Chưa xác nhận kết quả</span></div>
        <div><strong>{batch.rows.length - batch.next - Number(batch.phase === 'unknown')}</strong><span>Cần nhập tiếp</span></div></div>
      {batch.phase === 'unknown' && <div className="csv-alert" role="status">Đã tạm dừng. Không nhập lại file khi chưa xác nhận câu đang chờ.</div>}
      {batch.phase === 'running' && <p role="status">Đang xử lý câu số {Math.min(batch.next + 1, batch.rows.length)} / {batch.rows.length}…</p>}
      {batch.phase === 'done' && <p role="status">Đã nhập thành công {batch.next} câu hỏi. Máy chủ đã xác nhận toàn bộ.</p>}
      <div className="bank-actions">
        {batch.phase === 'unknown' && <button className="bank-button primary" disabled={locked} onClick={() => void controller.checkReceipt()}>Kiểm tra biên nhận câu đang chờ</button>}
        {batch.phase === 'paused' && <button className="bank-button primary" disabled={locked} onClick={() => void controller.start()}>Tiếp tục nhập {batch.rows.length - batch.next} câu</button>}
        {batch.phase === 'done' && <button className="bank-button primary" onClick={onClose}>Xem ngân hàng câu hỏi</button>}
      </div>
      <p className="bank-editor-hint">Giữ cửa sổ mở để giữ tiến độ. Tải lại hoặc đóng toàn bộ cửa sổ sẽ mất tiến độ đợt nhập trong bộ nhớ; các câu đã lưu vẫn còn trên máy chủ.</p>
    </section>}
    {confirmClose && <div className="csv-alert" role="alert"><p>Đã lưu {batch.next} câu. Kết thúc sẽ bỏ {batch.rows.length - batch.next} câu chưa nhập khỏi đợt này, không xóa câu đã lưu.</p>
      <div className="bank-actions"><button className="bank-button" onClick={() => setConfirmClose(false)}>Ở lại</button>
        <button className="bank-button" onClick={onClose}>Kết thúc đợt nhập</button></div></div>}
  </section>;
}
