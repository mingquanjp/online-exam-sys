/** @file Màn chọn CSV, kiểm lỗi, xem trước và theo dõi nhập ngân hàng. */
import { Fragment, useRef, useState } from 'react';
import type { AdminTopic } from '../../shared/desktop-api';
import { CSV_HEADERS, CSV_MAX_BYTES } from '../../shared/question-csv';
import type { CsvImportController } from './use-csv-import';
import { BankShell, Level } from './bank-parts';
import { Icon } from './room-icon';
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
  controller: CsvImportController; topics: AdminTopic[]; onClose(topics: boolean): void;
}) {
  const [page, setPage] = useState(1);
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [reading, setReading] = useState(false);
  const [confirmClose, setConfirmClose] = useState<boolean | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [editing, setEditing] = useState(false);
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
  if (batch.phase === 'preview' && batch.rows.length && !editing) {
    step = 2;
  } else if (started) {
    step = 3;
  }

  /** @brief Đọc tối đa 1 MiB, từ chối UTF-8 lỗi và bỏ kết quả cũ khi màn đã chuyển. */
  async function inspect() {
    if (!file || topicInvalid || configureLocked) {
      return;
    }
    setReading(true);
    setPage(1);
    setErrorsOnly(false);
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      if (!text) {
        controller.fileError('Tệp trống. Hãy chọn tệp có câu hỏi.');
        return;
      }
      await controller.preview(text, file.name, batch.topicId, batch.active);
      setEditing(false);
      window.scrollTo(0, 0);
    } catch {
      controller.fileError('Không đọc được file UTF-8. Lưu lại dưới dạng CSV UTF-8 rồi thử lại.');
    } finally {
      setReading(false);
    }
  }

  /** @brief Dùng cùng quy tắc cho tệp được kéo thả hoặc chọn qua hộp thoại. */
  function choose(files: FileList | null) {
    if (!files?.length || configureLocked) {
      return;
    }
    setFile(null);
    setEditing(true);
    if (files.length !== 1 || !files[0].name.toLowerCase().endsWith('.csv') || files[0].size > CSV_MAX_BYTES) {
      controller.fileError('Chọn file .csv UTF-8, dung lượng tối đa 1 MiB.');
      return;
    }
    controller.fileError('');
    setFile(files[0]);
  }

  /** @brief Không rời đợt chưa rõ kết quả, không xóa những câu đã ghi. */
  function close(topicsPage: boolean) {
    if (locked || batch.phase === 'unknown') {
      return;
    }
    if (started && batch.next < batch.rows.length) {
      setConfirmClose(topicsPage);
    } else {
      onClose(topicsPage);
    }
  }
  const destination = <>
    <label className="bselect">
      <select aria-label="Chủ đề nhận câu hỏi" name="csv_topic" value={batch.topicId} disabled={configureLocked}
        onChange={event => controller.configure(event.target.value, batch.active)}>
        <option value="">Chọn chủ đề</option>
        {topics.map(t => <option key={t.topic_id} value={t.topic_id}>{t.name}{!t.active && ' (ngừng dùng)'}</option>)}
      </select><Icon name="down"/>
    </label>
    <label className="ccheck"><input name="csv_active" type="checkbox" checked={batch.active} disabled={configureLocked}
      onChange={event => controller.configure(batch.topicId, event.target.checked)}/>
      Cho phép sử dụng câu hỏi sau khi nhập</label>
    {batch.topicId && topicInvalid && <p role="alert" className="balert">Chủ đề chưa khả dụng. Chọn chủ đề đang sử dụng hoặc bỏ chọn cho phép sử dụng.</p>}
  </>;
  return <BankShell current="Nhập CSV" mode="import19" topics={false} navigate={close} logoutBusy={locked} busy={locked || batch.phase === 'unknown'}>
    <section className="csv-import" aria-labelledby="csv-title">
      <header className="l-hero"><h1 id="csv-title">Nhập câu hỏi từ CSV</h1>
        {step === 1 && <button className="vbtn" aria-label="Tải file mẫu" onClick={downloadTemplate}><Icon name="download"/>Tải tệp mẫu</button>}
      </header>
      <div className="csteps" aria-label="Các bước nhập CSV">
        {['Chọn tệp','Kiểm tra và xem trước','Nhập và xem kết quả'].map((label, i) => <Fragment key={label}>
          {i > 0 && <i/>}
          <span className={'cstep ' + (i + 1 === step ? 'now' : i + 1 < step ? 'past' : '')}
            aria-current={i + 1 === step ? 'step' : undefined}><b>{i + 1 < step ? <Icon name="check"/> : i + 1}</b>{label}</span>
        </Fragment>)}
      </div>
      {!started && <input type="file" hidden className="csv-file-input" ref={fileInput} accept=".csv,text/csv"
        aria-label="Tệp câu hỏi CSV" onChange={event => { choose(event.target.files); event.target.value = ''; }}/>}
      {batch.message && <div role="alert" className="balert">{batch.message}</div>}
      {step === 1 && <>
        <div className="cgrid">
          <section className="l-box cbox csv-config"><div className="cpad">
            <strong className="ctext">Chủ đề nhận câu hỏi</strong>{destination}
            <div className="csection">
              <div className="crow"><span className="ctext">Tệp câu hỏi</span>
                {file && <button className="clink" disabled={locked} onClick={() => { setFile(null); controller.fileError(''); }}>Bỏ tệp</button>}
              </div>
              <button className={'cdrop ' + (dragging ? 'over' : '')} disabled={locked} onClick={() => fileInput.current?.click()}
                onDragOver={e => { e.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)}
                onDrop={e => { e.preventDefault(); setDragging(false); choose(e.dataTransfer.files); }}>
                <span className="cicon"><Icon name={file ? 'file' : 'upload'}/></span>
                <strong>{file?.name || 'Kéo và thả tệp CSV vào đây'}</strong>
                <span className="cmuted">{file ? Math.ceil(file.size / 1024) + ' KiB · CSV UTF-8' : 'Tối đa 1 MiB · 100 câu hỏi'}</span>
                <span className="caction">{file ? 'Chọn tệp khác' : 'Chọn tệp từ máy'}</span>
              </button>
            </div>
          </div>
          <div className="cactions">
            <button className="vbtn" disabled={locked} onClick={() => close(false)}>Hủy</button>
            <button className="vbtn navy" disabled={locked || !file || topicInvalid} onClick={() => void inspect()}>
              {reading ? 'Đang đọc và kiểm tra file…' : 'Kiểm tra tệp'}<Icon name="next"/></button>
          </div></section>
          <aside className="l-box cbox cguide cpad">
            <div className="crow"><span className="cicon"><Icon name="file"/></span><h2>Cấu trúc tệp CSV</h2></div>
            <p>Mỗi tệp dành cho một chủ đề. Giữ nguyên tên và thứ tự 7 cột trong tệp mẫu.</p>
            <div className="cshell"><table><thead><tr>{CSV_HEADERS.map(h => <th key={h}>{h}</th>)}</tr></thead>
              <tbody><tr><td>IPv4…</td><td>16</td><td>32</td><td>64</td><td>128</td><td>B</td><td>Dễ</td></tr>
                <tr><td>IPv6…</td><td>32</td><td>48</td><td>64</td><td>128</td><td>D</td><td>Dễ</td></tr></tbody></table></div>
            <ul>{['Lưu dạng CSV UTF-8, phân tách các cột bằng dấu phẩy.', 'Điền đủ bốn phương án và chọn một đáp án đúng A, B, C hoặc D.',
              'Dùng một trong ba mức Dễ, Trung bình hoặc Khó.', 'Tối đa 4.096 byte cho câu hỏi và 1.024 byte cho mỗi phương án.'].map(text =>
              <li key={text}><Icon name="check"/><span>{text}</span></li>)}</ul>
          </aside>
        </div>
        <div className="cinline"><Icon name="info"/>Kiểm tra tệp trên máy của bạn trước khi nhập vào ngân hàng.</div>
      </>}
      {step === 2 && <section className="l-box cbox">
        <div className="csummary">
          <div className="cfile"><span className="cicon"><Icon name="file"/></span><div>
            <strong>{batch.filename}</strong><p role="status">{errors.length ? errors.length + ' câu cần sửa' : batch.rows.length + ' câu hợp lệ'} · Chưa ghi vào ngân hàng</p>
          </div></div>
          <div className="ctabs">
            <button aria-pressed={!errorsOnly} onClick={() => { setErrorsOnly(false); setPage(1); }}>Tất cả ({batch.rows.length})</button>
            <button className="bad19" aria-label="Chỉ xem câu lỗi" disabled={!errors.length} aria-pressed={errorsOnly}
              onClick={() => { setErrorsOnly(true); setPage(1); }}>Có lỗi ({errors.length})</button>
          </div>
        </div>
        <div className="csv-config csummary">{destination}</div>
        <div className="csv-table" key={String(errorsOnly) + '-' + page}
          role="region" aria-label="Câu hỏi trên trang xem trước" tabIndex={0}>{shown.map(row =>
          <details key={row.number} className="cquestion">
            <summary><span className="bid">#{row.number}</span>
              <span className="cbody">{row.cells[0] || 'Thiếu nội dung'}{row.error && <span className="cerr">{row.error}</span>}</span>
              <span>{row.draft ? <Level value={row.draft.difficulty}/> : '—'}</span>
              <span className={'cinline ' + (row.error ? 'fail19' : '')}><Icon name={row.error ? 'info' : 'checkCircle'}/>{row.error ? 'Có lỗi' : 'Hợp lệ'}</span>
              <Icon name="down"/></summary>
            <div className="coptions">{['A','B','C','D'].map((key, i) => <div key={key}
              className={'banswer ' + (row.draft?.correct_option === key ? 'right' : '')}>
              <b>{key}</b><span>{row.cells[i + 1] || 'Chưa nhập'}</span>{row.draft?.correct_option === key && <Icon name="check"/>}
            </div>)}</div>
            {row.error && <div className="coptions">Đáp án {row.cells[5] || '—'} · Độ khó {row.cells[6] || '—'}</div>}
          </details>)}</div>
        <div className="bpage"><span>{batch.rows.length - errors.length} hợp lệ · {errors.length} có lỗi</span>
          <nav className="bflex" aria-label="Phân trang xem trước CSV">
            <button className="vbtn" disabled={page <= 1} onClick={() => setPage(page - 1)}>Trang trước</button>
            <b>Trang {page}/{pages}</b>
            <button className="vbtn" disabled={page >= pages} onClick={() => setPage(page + 1)}>Trang tiếp</button>
          </nav>
        </div>
        <div className="cactions csv-submit">
          <span className="cmsg">{errors.length ? 'Sửa các câu có lỗi trong tệp gốc rồi chọn lại tệp.' : 'Nhập lại cùng tệp sẽ tạo thêm câu hỏi.'}</span>
          <div className="cbuttons"><button className="vbtn" disabled={locked} onClick={() => setEditing(true)}>Đổi tệp</button>
            <button className="vbtn navy" disabled={!canImport} onClick={() => void controller.start()}>Nhập {batch.rows.length} câu hỏi</button>
          </div>
        </div>
      </section>}
    {started && <section className="l-box cbox cresults csv-progress" aria-labelledby="csv-progress-title">
      <div className="cpad"><div className="crow"><h2 id="csv-progress-title">{batch.phase === 'done' ? 'Nhập câu hỏi hoàn tất' : 'Tiến độ nhập câu hỏi'}</h2><strong>{Math.floor(batch.next * 100 / batch.rows.length)}%</strong></div>
      <p>{batch.filename} · {topic?.name ?? 'Chủ đề đã chọn'}</p>
      <progress max={batch.rows.length} value={batch.next} aria-label="Số câu đã xác nhận lưu" />
      <div className="csv-metrics cmetrics"><div><strong>{batch.next}</strong><span>Đã lưu thành công</span></div>
        <div><strong>{batch.phase === 'unknown' ? 1 : 0}</strong><span>Chưa xác nhận kết quả</span></div>
        <div><strong>{batch.rows.length - batch.next - Number(batch.phase === 'unknown')}</strong><span>Cần nhập tiếp</span></div></div>
      {batch.phase === 'unknown' && <div className="balert" role="status">Đã tạm dừng. Không nhập lại file khi chưa xác nhận câu đang chờ.</div>}
      {batch.phase === 'running' && <p role="status">Đang xử lý câu số {Math.min(batch.next + 1, batch.rows.length)} / {batch.rows.length}…</p>}
      {batch.phase === 'done' && <p role="status">Đã nhập thành công {batch.next} câu hỏi. Máy chủ đã xác nhận toàn bộ.</p>}
      <div className="cactions">
        {batch.phase === 'paused' && <button className="vbtn" disabled={locked} onClick={() => close(false)}>Dừng nhập</button>}
        {batch.phase === 'done' && <button className="vbtn" onClick={() => { setFile(null); setEditing(false); setConfirmClose(null); controller.open(); }}>Nhập tệp khác</button>}
        {batch.phase === 'unknown' && <button className="vbtn navy" disabled={locked} onClick={() => void controller.checkReceipt()}>Kiểm tra biên nhận câu đang chờ</button>}
        {batch.phase === 'paused' && <button className="vbtn navy" disabled={locked} onClick={() => { setConfirmClose(null); void controller.start(); }}>Tiếp tục nhập {batch.rows.length - batch.next} câu</button>}
        {batch.phase === 'done' && <button className="vbtn navy" onClick={() => onClose(false)}>Xem ngân hàng câu hỏi</button>}
      </div>
      <p className="bank-editor-hint">Giữ cửa sổ mở để giữ tiến độ. Tải lại hoặc đóng toàn bộ cửa sổ sẽ mất tiến độ đợt nhập trong bộ nhớ; các câu đã lưu vẫn còn trên máy chủ.</p>
    </div></section>}
    {confirmClose !== null && <div className="balert" role="alert"><p>Đã lưu {batch.next} câu. Kết thúc sẽ bỏ {batch.rows.length - batch.next} câu chưa nhập khỏi đợt này, không xóa câu đã lưu.</p>
      <div className="cactions"><button className="vbtn" onClick={() => setConfirmClose(null)}>Ở lại</button>
        <button className="vbtn" onClick={() => onClose(confirmClose)}>Kết thúc đợt nhập</button></div></div>}
  </section></BankShell>;
}
