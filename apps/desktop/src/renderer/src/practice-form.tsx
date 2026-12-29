/** @file Cấu hình luyện tập cá nhân. Máy chủ kiểm tra lại kho khi bắt đầu lượt. */
import { useEffect, useRef, useState } from 'react';
import type { Available, RoomConfig, Topic } from '../../shared/desktop-api';
import { Icon } from './room-icon';
import { ResultShell } from './result-shell';
import './practice.css';

const levels = ['Dễ', 'Trung bình', 'Khó'];
const presets = [10, 15, 20, 30];

interface PracticeProps {
  busy: boolean;
  message: string;
  submit(config: RoomConfig): Promise<void>;
  back(): void;
  catalog: { topics: Topic[]; all: Available | null; catalogError: string; reload(): void };
}

/** @brief Giữ giá trị đã áp dụng nếu người dùng nhấn Escape hoặc Hủy. */
function DurationPicker({ seconds, change }: { seconds: number; change(value: number): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const minutes = useRef<HTMLInputElement>(null);
  const remainder = useRef<HTMLInputElement>(null);
  const [error, setError] = useState('');
  const custom = !presets.includes(seconds / 60);
  function open() {
    if (!minutes.current || !remainder.current) return;
    minutes.current.value = String(Math.floor(seconds / 60));
    remainder.current.value = String(seconds % 60);
    setError('');
    dialog.current?.showModal();
    minutes.current.select();
  }
  return <>
    <h2 className="plabel" id="ptime-label">Thời lượng</h2>
    <div className="ptime" role="group" aria-labelledby="ptime-label">
      {presets.map(n => <button key={n} type="button" aria-pressed={seconds === n * 60}
        onClick={() => change(n * 60)}>{n} phút</button>)}
      <button type="button" className="pchoice" aria-label="Tùy chỉnh" aria-pressed={custom}
        aria-haspopup="dialog" onClick={open}><Icon name="clock"/>
        {custom ? [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':') : 'Tùy chỉnh'}
      </button>
    </div>
    <dialog id="pop" ref={dialog} aria-labelledby="clock-title">
      <form noValidate onSubmit={event => {
        event.preventDefault();
        const m = minutes.current!.valueAsNumber;
        const s = remainder.current!.valueAsNumber;
        const value = m * 60 + s;
        if (!Number.isInteger(m) || !Number.isInteger(s) || s < 0 || s > 59 || value < 60 || value > 7200) {
          setError('Nhập từ 1 đến 120 phút, phần giây từ 0 đến 59 và tổng không quá 120 phút.');
          return;
        }
        change(value);
        dialog.current?.close();
      }}>
        <div className="pophead"><h2 id="clock-title">Thời lượng tùy chỉnh</h2>
          <button type="button" className="vbtn" aria-label="Đóng" onClick={() => dialog.current?.close()}><Icon name="x"/></button>
        </div>
        <div className="popbody">
          <div className="pclock">
            <label>Phút<input ref={minutes} name="practice_minutes" type="number" min="1" max="120" required/></label>
            <label>Giây<input ref={remainder} name="practice_seconds" type="number" min="0" max="59" required/></label>
          </div>
          <p>Từ 1 phút đến 120 phút.</p>
          {error && <p className="perror" role="alert">{error}</p>}
        </div>
        <div className="popactions">
          <button type="button" className="vbtn" onClick={() => dialog.current?.close()}>Hủy</button>
          <button type="submit" className="vbtn blue">Áp dụng</button>
        </div>
      </form>
    </dialog>
  </>;
}

/** @brief Tỷ lệ theo số câu thực chọn, kể cả khi người dùng đang sửa cấu hình vượt kho. */
function Distribution({ values, total }: { values: number[]; total: number }) {
  const valid = values.every(n => Number.isInteger(n) && n >= 0 && n <= 100);
  return <>
    <div className="pring" aria-live="polite">
      <svg viewBox="0 0 120 120" fill="none" strokeWidth="11" aria-hidden="true">
        {!valid || !total ? <circle cx="60" cy="60" r="52" stroke="#e7edf7"/> : values.map((n, i) => {
          if (!n) return null;
          const size = n * 100 / total;
          const start = values.slice(0, i).reduce((a, b) => a + b, 0) * 100 / total;
          const gap = size === 100 ? 0 : Math.min(.8, size * .2);
          return <circle key={i} className={'lv' + i} cx="60" cy="60" r="52" stroke="var(--tone)" pathLength="100"
            strokeDasharray={String(size - gap) + ' 100'} strokeDashoffset={-start - gap / 2}/>;
        })}
      </svg>
      <b>{valid ? total : '–'}</b>câu hỏi
    </div>
    <div className="plegend">{levels.map((name, i) =>
      <span key={name} className={'lv' + i}><i/>{name} <b>{valid ? values[i] : '–'}</b></span>)}</div>
  </>;
}

/** @brief Dùng chung catalog với phòng thi và gửi đúng RoomConfig cho luồng practice.start. */
export function PracticeForm({ catalog, busy, submit, back, message }: PracticeProps) {
  const { topics, all, catalogError, reload } = catalog;
  const [topic, setTopic] = useState('');
  const [draft, setDraft] = useState<string[] | null>(null);
  // Chỉ điều chỉnh cấu hình ban đầu. Đổi chủ đề hay tải lại không ghi đè bản nháp.
  useEffect(() => {
    if (all) setDraft(previous => previous ?? [
      String(Math.min(8, all.easy)), String(Math.min(8, all.medium)), String(Math.min(4, all.hard))
    ]);
  }, [all]);
  const entries = draft ?? ['', '', ''];
  const [seconds, setSeconds] = useState(900);
  const available = topic ? topics.find(item => item.topic_id === topic)?.available : all;
  const stock = [available?.easy ?? 0, available?.medium ?? 0, available?.hard ?? 0];
  const counts = entries.map(Number);
  const total = counts.reduce((sum, n) => sum + n, 0);
  const invalid = counts.some(n => !Number.isInteger(n) || n < 0 || n > 100);
  let error = catalogError;
  if (all && draft) {
    if (!available) error = 'Chủ đề không còn khả dụng. Hãy chọn chủ đề khác.';
    else if (invalid) error = 'Nhập số nguyên từ 0 đến 100 cho từng mức độ.';
    else if (total > 100) error = 'Tổng số câu vượt quá 100. Hãy giảm bớt ' + (total - 100) + ' câu.';
    else if (!total) error = 'Chọn ít nhất 1 câu để bắt đầu.';
    else if (counts.some((n, i) => n > stock[i])) error = 'Số câu đã chọn vượt quá số câu có sẵn. Hãy giảm số câu ở mức được đánh dấu.';
  }
  const locked = busy || !draft || !all || !!error;
  function update(index: number, value: string) {
    setDraft(previous => (previous ?? entries).map((item, i) => i === index ? value : item));
  }
  return <ResultShell title="Luyện tập cá nhân" section="practice" setup busy={busy} onHome={back}>
    <div className="l-hero"><h1>Luyện tập cá nhân</h1>
      <button className="vbtn" aria-label="Cập nhật ngân hàng" disabled={busy || (!all && !catalogError)} onClick={reload}>
        <Icon name="refresh"/><span>Cập nhật ngân hàng</span>
      </button>
    </div>
    {message && <p role="alert" className="notice error">{message}</p>}
    {!all && !catalogError && <p role="status">Đang tải chủ đề và số câu khả dụng…</p>}
    <div className="paper" aria-busy={busy}>
      <fieldset disabled={busy || !draft} className="l-box pform" aria-label="Cấu hình luyện tập">
        <div><label className="plabel" htmlFor="room-topic">Chủ đề</label>
          <div className="ptopic"><Icon name="books"/>
            <select id="room-topic" name="topic_id" value={topic} onChange={event => setTopic(event.target.value)}>
              <option value="">Tất cả chủ đề</option>
              {topic && !available && <option value={topic}>Chủ đề không còn khả dụng</option>}
              {topics.map(item => <option key={item.topic_id} value={item.topic_id}>{item.name}</option>)}
            </select><Icon name="down"/>
          </div>
        </div>
        <div><DurationPicker seconds={seconds} change={setSeconds}/></div>
        <div className="pgroup">
          <div className="pbar"><h2 className="plabel">Phân bổ câu hỏi</h2><span className="psub">Tối đa 100 câu</span></div>
          {levels.map((name, i) => {
            const count = counts[i];
            const max = Math.min(100, stock[i]);
            const bad = !Number.isInteger(count) || count < 0 || count > 100 || (!!all && count > max);
            return <div key={name} className={'pentry lv' + i + (bad ? ' invalid' : '')}>
              <label className="pname" htmlFor={'count-' + i}><span className="picon" aria-hidden="true">
                {levels.map((label, j) => <i key={label} className={j > i ? 'dim' : ''}/>)}</span>{name}</label>
              <small id={'stock-' + i}>{all && available ? stock[i] + ' câu có sẵn' : '—'}</small>
              <div className="pcontrol">
                <button type="button" aria-label={'Giảm số câu ' + name} disabled={count <= 0}
                  onClick={() => update(i, String(Math.max(0, count - 1)))}><Icon name="minus"/></button>
                <input id={'count-' + i} name={'count_' + i} type="number" min="0" max={max} inputMode="numeric"
                  aria-invalid={bad} aria-describedby={'stock-' + i} value={entries[i]} form="practice-start"
                  onChange={event => update(i, event.target.value)}/>
                <button type="button" aria-label={'Tăng số câu ' + name} disabled={!all || total >= 100 || count >= max}
                  onClick={() => update(i, String(count + 1))}><Icon name="plus"/></button>
              </div>
            </div>;
          })}
          {error && <p className="perror" role="alert">{error}</p>}
        </div>
      </fieldset>
      <aside className="l-box paside">
        <h2 className="ptitle">Bài luyện tập của bạn</h2>
        <Distribution values={counts} total={total}/>
        <div className="pstats">
          <div className="pstat"><span><Icon name="clock"/>Thời lượng</span>
            <b>{Math.floor(seconds / 60)} phút{seconds % 60 ? ' ' + seconds % 60 + ' giây' : ''}</b></div>
          <div className="pstat"><span><Icon name="chart"/>Trung bình mỗi câu</span>
            <b>{total && !invalid ? (seconds / total).toLocaleString('vi-VN', { maximumFractionDigits: 1 }) + ' giây' : '—'}</b></div>
        </div>
        <form className="pfoot" id="practice-start" onSubmit={event => {
          event.preventDefault();
          if (!locked) void submit({ topic_id: topic || null, easy_count: counts[0], medium_count: counts[1],
            hard_count: counts[2], duration_seconds: seconds });
        }}>
          <span className="pcompact">{invalid ? 'Kiểm tra số câu' : total + ' câu'} · {Math.floor(seconds / 60)} phút
            {seconds % 60 ? ' ' + seconds % 60 + ' giây' : ''}</span>
          <button type="submit" className="vbtn navy" disabled={locked}><Icon name="play"/>
            {busy ? 'Đang xác nhận…' : 'Bắt đầu luyện tập'}</button>
          <small>Xem kết quả ngay sau khi nộp bài.</small>
        </form>
      </aside>
    </div>
  </ResultShell>;
}
