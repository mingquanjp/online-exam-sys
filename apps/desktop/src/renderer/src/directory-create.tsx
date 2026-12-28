import { useState, type ReactNode } from 'react';
import type { Available, RoomDraft, Topic } from '../../shared/desktop-api';
import { CloseButton, Modal, Meter, levels } from './directory-parts';
import { Icon } from './room-icon';

const keys = ['easy', 'medium', 'hard'] as const;
export interface RoomInputs {
  name: string; topic: string; minutes: string; seconds: string; amounts: string[];
}
const defaults: RoomInputs = { name: '', topic: '', minutes: '30', seconds: '0', amounts: ['8','8','4'] };

/**
 * @brief Dùng chung form tạo/sửa phòng, chỉ kiểm dự báo trước khi gọi callback.
 * @param props Catalog, bản nháp và trạng thái khóa từ bộ điều phối phòng.
 * @return Dialog cấu hình; khi sửa, Rooms giữ version từ lúc mở để gửi kèm lệnh.
 * @note Máy chủ vẫn quyết định kho khả dụng, quyền và version; form không ghi trực tiếp.
 */
export function CreateRoom({ editing = false, catalog, blocked, busy, feedback, saved, dismiss, submit }: {
  editing?: boolean;
  catalog: { topics: Topic[]; all: Available | null; reload: () => void; catalogError: string };
  blocked: boolean; busy: boolean; feedback: ReactNode; saved: RoomInputs | null;
  dismiss: (data: RoomInputs | null) => void; submit: (draft: RoomDraft) => void;
}) {
  const [input, setInput] = useState(saved ?? defaults);
  const [attempted, setAttempted] = useState(false);
  const { name, topic, minutes, seconds, amounts } = input;
  const counts = amounts.map(Number);
  const total = counts.reduce((n, c) => n+c, 0);
  const available = topic ? catalog.topics.find(t => t.topic_id === topic)?.available : catalog.all;
  const duration = Number(minutes)*60 + Number(seconds);
  const close = () => dismiss(input);
  let title = 'Tạo phòng thi';
  let backLabel = 'Hủy';
  let saveLabel = 'Tạo phòng';
  let saveIcon: 'save' | 'plus' = 'plus';
  let waitingNote = '50 chỗ · Thời gian chờ tối đa 30 phút';
  if (editing) {
    title = 'Sửa cấu hình phòng';
    backLabel = 'Quay lại';
    saveLabel = 'Lưu cấu hình';
    saveIcon = 'save';
    waitingNote = 'Sửa cấu hình không gia hạn thời gian chờ.';
  }
  function change(index: number, value: string) {
    setInput({ ...input, amounts: amounts.map((old, i) => i === index ? value : old) });
  }
  let error = '';
  if (!name.trim()) {
    error = 'Hãy nhập tên phòng.';
  } else if (new TextEncoder().encode(name.trim()).length > 100) {
    error = 'Tên phòng vượt quá 100 byte. Hãy rút ngắn tên.';
  } else if (!available) {
    error = 'Hãy chọn chủ đề còn khả dụng.';
  } else if (!minutes || !Number.isInteger(+minutes) || !Number.isInteger(+seconds) || +seconds < 0 || +seconds > 59 || duration < 60 || duration > 7200) {
    error = 'Thời lượng phải từ 1 đến 120 phút, số giây từ 0 đến 59.';
  } else if (total < 1 || total > 100) {
    error = 'Mỗi đề cần từ 1 đến 100 câu hỏi.';
  } else {
    const invalid = counts.findIndex((n,i) => !Number.isInteger(n) || n < 0 || n > available[keys[i]]);
    if (invalid >= 0) {
      error = levels[invalid] + ' chỉ có ' + available[keys[invalid]] + ' câu. Hãy nhập số nguyên phù hợp.';
    }
  }
  return <Modal form busy={busy} close={close}>
    <form id="room-form" noValidate onSubmit={event => {
      event.preventDefault();
      setAttempted(true);
      if (!error && !blocked && !busy) {
        submit({ name: name.trim(), config: { topic_id: topic || null, duration_seconds: duration,
          easy_count: counts[0], medium_count: counts[1], hard_count: counts[2] } });
      }
    }}>
      <div className="new-head"><CloseButton close={close} busy={busy} /><h2 id="modal-heading">{title}</h2></div>
      <div className="form-content">
        {feedback}
        {catalog.catalogError && <p role="alert">{catalog.catalogError} <button type="button" onClick={catalog.reload}>Tải lại ngân hàng</button></p>}
        <fieldset disabled={blocked || busy}>
          <label className="field">Tên phòng<input id="room-name" name="room_name" autoFocus required autoComplete="off"
            placeholder="Nhập tên phòng thi" maxLength={100} value={name} onChange={e=>setInput({...input,name:e.target.value})} /></label>
          <div className="side-fields">
            <label className="field">Chủ đề<span className="select-wrap">
              <select id="room-topic" name="topic_id" value={topic} onChange={e=>setInput({...input,topic:e.target.value})}>
                <option value="">Tất cả chủ đề</option>
                {topic && !available && <option value={topic}>Chủ đề không còn khả dụng</option>}
                {catalog.topics.map(t=><option value={t.topic_id} key={t.topic_id}>{t.name}</option>)}
              </select><Icon name="down" /></span></label>
            <label className="field">Thời lượng<span className="duration-wrap"><input id="room-minutes" name="duration_minutes"
              type="number" min={0} max={120} value={minutes} onChange={e=>setInput({...input,minutes:e.target.value})}/><span>phút</span></span></label>
          </div>
          <div className="question-title"><strong>Cấu trúc đề</strong><span aria-live="polite">{total} / 100 câu</span></div>
          <Meter counts={counts} />
          <div className="levels difficulty-grid">
            {keys.map((key,i)=>{
              const max = available?.[key] ?? 0;
              return <div key={key} className="level">
                <label htmlFor={'count-'+i}>{levels[i]}</label>
                <div className="stepper">
                  <button type="button" aria-label={'Giảm số câu '+levels[i].toLowerCase()} disabled={counts[i]<=0}
                    onClick={()=>change(i,String(counts[i]-1))}><Icon name="minus" /></button>
                  <input id={'count-'+i} name={'count_'+i} type="number" value={amounts[i]} placeholder="0" min={0} max={max}
                    aria-describedby={'qty-'+key} onChange={e=>change(i,e.target.value)} />
                  <button type="button" aria-label={'Tăng số câu '+levels[i].toLowerCase()} disabled={counts[i]>=max || total>=100}
                    onClick={()=>change(i,String(counts[i]+1))}><Icon name="plus" /></button>
                </div>
                <small id={'qty-'+key}>{max} câu có sẵn</small>
              </div>;
            })}
          </div>
          <div className="recap"><strong>{total} câu hỏi · {minutes || 0} phút{+seconds ? ' '+seconds+' giây' : ''}</strong>
            <span>{waitingNote}</span></div>
          <details className="extra-options" open={editing || undefined}><summary>Tuỳ chọn nâng cao</summary>
            <label className="field">Giây bổ sung<input name="duration_extra_seconds" id="room-seconds" type="number" min={0} max={59}
              value={seconds} onChange={e=>setInput({...input,seconds:e.target.value})} /></label>
            <div className="room-duration-presets">{[5,10,15,20,30,60].map(m=>
              <button type="button" key={m} aria-pressed={+minutes===m&&!+seconds}
                onClick={()=>setInput({...input,minutes:String(m),seconds:'0'})}>{m} phút</button>)}</div>
            <button type="button" className="btn detail" onClick={catalog.reload}>Tải lại số lượng</button>
          </details>
        </fieldset>
        {error && (attempted || name.trim()) && <div id="form-error" role="alert">{error}</div>}
      </div>
      <div className="dialog-foot room-setup-actions">
        <button type="button" className="btn detail secondary" disabled={busy} onClick={()=>dismiss(null)}>{backLabel}</button>
        <button className="btn primary" type="submit" disabled={blocked || busy || !available || Boolean(error && name.trim())}>
          <Icon name={saveIcon} />{saveLabel}</button>
      </div>
    </form>
  </Modal>;
}
