/** @file Giữ bản nháp chỉnh sửa chủ đề hoặc câu hỏi cho tới khi người dùng gửi form. */

import { Icon } from './room-icon';
import { BankDialog, difficultyLabels } from './bank-parts';
import { useState, useEffect, useLayoutEffect, type FormEvent } from 'react';
import type { AdminTopic, Choice, QuestionDraft, QuestionListItem } from '../../shared/desktop-api';

const choices: Choice[] = ['A', 'B', 'C', 'D'];
const requiredMessages: Record<string, string> = {
  topic_id: 'Chọn chủ đề.', prompt: 'Nhập nội dung câu hỏi.',
  A: 'Nhập nội dung phương án A.', B: 'Nhập nội dung phương án B.',
  C: 'Nhập nội dung phương án C.', D: 'Nhập nội dung phương án D.',
  correct_option: 'Chọn 1 đáp án đúng cho câu hỏi.',
};

export type BankEditor = { kind: 'topic'; item: AdminTopic | null }
  | { kind: 'question'; item: QuestionListItem | null };

/** Dữ liệu nhập cục bộ, không chứa mật khẩu, token hoặc mã thao tác. */
export interface BankDraft {
  editor: BankEditor;
  name: string;
  topicId: string;
  difficulty: QuestionDraft['difficulty'];
  prompt: string;
  options: QuestionDraft['options'];
  correct: Choice | '';
  active: string;
  initialTopic: string;
  initialDifficulty: QuestionDraft['difficulty'];
}

const encoder = new TextEncoder();

/**
 * @brief Đo đúng số byte UTF-8, không cắt ký tự hay thay đổi nội dung gửi.
 * @param value Nội dung quản trị viên đang nhập.
 * @param limit Giới hạn byte theo hợp đồng dữ liệu hiện có.
 * @return Thông báo số byte vượt hoặc chuỗi rỗng khi hợp lệ.
 */
function byteError(value: string, limit: number): string {
  const extra = encoder.encode(value).length - limit;
  if (extra > 0) {
    return 'Vượt ' + extra.toLocaleString('vi-VN') + ' byte. Tối đa ' + limit.toLocaleString('vi-VN') + ' byte UTF-8.';
  }
  return '';
}

interface EditorProps {
  restored?: BankDraft;
  editor: BankEditor;
  topics: AdminTopic[];
  locked: boolean;
  initialTopic: string;
  initialDifficulty: QuestionDraft['difficulty'];
  onDirty(value: BankDraft | null): void;
  onCancel(): void;
  onSaveTopic(name: string, active: boolean): void;
  onSaveQuestion(draft: QuestionDraft): void;
}

/**
 * @brief Sửa bản đã đọc hoặc nhập mới. Component được tạo lại khi người dùng tải phiên bản mới.
 * @param props Bản hiện hành, chủ đề và callback lưu/hủy của màn ngân hàng.
 * @return Form quản trị dùng callback và kiểm dữ liệu của bridge/server hiện có.
 */
export function BankEditorForm({ restored, editor, topics, locked, initialTopic, initialDifficulty, onDirty, onCancel, onSaveTopic, onSaveQuestion }: EditorProps) {
  const question = editor.kind === 'question' ? editor.item : null;
  const topic = editor.kind === 'topic' ? editor.item : null;
  const [name, setName] = useState(restored?.name ?? topic?.name ?? '');
  const [topicId, setTopicId] = useState(restored?.topicId ?? question?.topic_id ?? initialTopic);
  const [difficulty, setDifficulty] = useState(restored?.difficulty ?? question?.difficulty ?? initialDifficulty);
  const [prompt, setPrompt] = useState(restored?.prompt ?? question?.prompt ?? '');
  const [options, setOptions] = useState(restored?.options ?? question?.options ?? { A: '', B: '', C: '', D: '' });
  const [correct, setCorrect] = useState<Choice | ''>(restored?.correct ?? question?.correct_option ?? '');
  const [trial, setTrial] = useState<Choice | null>(null);
  const [zoom, setZoom] = useState(false);
  useEffect(() => { setTrial(null); }, [prompt, options]);
  let initialActive = String(editor.item?.active ?? '');
  if (editor.kind === 'question' && editor.item === null) {
    initialActive = 'true';
  }
  const [active, setActive] = useState(restored?.active ?? initialActive);
  useLayoutEffect(() => {
    // Chụp nháp trước khi form bị tháo do mất kết nối; App giữ ownership theo phiên.
    let changed: boolean;
    if (editor.kind === 'topic') {
      changed = name !== (topic?.name ?? '') || active !== String(topic?.active ?? '');
    } else {
      changed = prompt !== (question?.prompt ?? '') || topicId !== (question?.topic_id ?? initialTopic) ||
        difficulty !== (question?.difficulty ?? initialDifficulty) || active !== String(question?.active ?? true) ||
        correct !== (question?.correct_option ?? '') || choices.some(c => options[c] !== (question?.options[c] ?? ''));
    }
    if (changed) {
      onDirty({ editor, name, topicId, difficulty, prompt, options, correct, active, initialTopic, initialDifficulty });
    } else {
      onDirty(null);
    }
  });
  const [errors, setErrors] = useState<Record<string, string>>(() => {
    if (!restored || editor.kind !== 'question') {
      return {};
    }
    const initial: Record<string, string> = { prompt: byteError(prompt, 4096) };
    for (const choice of choices) {
      initial[choice] = byteError(options[choice], 1024);
    }
    return initial;
  });

  /**
   * @brief Dùng constraint validation sẵn có cho lỗi bắt buộc, rồi gọi đúng callback lưu cũ.
   * @param event Sự kiện submit; không gửi khi đang khóa hoặc nội dung chưa hợp lệ.
   * @note Giới hạn byte, quyền và version vẫn do main/server kiểm như trước.
   */
  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (locked) {
      return;
    }
    if (editor.kind === 'question') {
      const form = event.currentTarget;
      const missing: Record<string, string> = {};
      for (const control of form.elements) {
        if ((control instanceof HTMLInputElement || control instanceof HTMLSelectElement || control instanceof HTMLTextAreaElement) &&
            !control.validity.valid) {
          missing[control.name] = requiredMessages[control.name] ?? control.validationMessage;
        }
      }
      for (const field of ['prompt', ...choices] as const) {
        const error = byteError(field === 'prompt' ? prompt : options[field], field === 'prompt' ? 4096 : 1024);
        if (error) {
          missing[field] = error;
        }
      }
      setErrors(missing);
      if (Object.keys(missing).length > 0) {
        const first = Array.from(form.elements).find(control => Object.hasOwn(missing, control.getAttribute('name') ?? ''));
        if (first instanceof HTMLElement) {
          first.focus();
        }
        return;
      }
    }
    if (editor.kind === 'topic') {
      onSaveTopic(name, active === 'true');
    } else if (correct !== '' && active !== '') {
      onSaveQuestion({ topic_id: topicId, difficulty, prompt, options, correct_option: correct, active: active === 'true' });
    }
  }

  const title = (editor.item ? 'Sửa ' : 'Thêm ') + (editor.kind === 'question' ? 'câu hỏi' : 'chủ đề');
  const status = <label className="bank-usage">Trạng thái<span className="bselect">
    <select name="active" required value={active} onChange={event => setActive(event.target.value)}>
      <option value="true">Đang dùng</option><option value="false">Tạm ngừng</option>
    </select><Icon name="down"/></span></label>;

  if (editor.kind === 'topic') {
    return <form className="bank-editor ed l-box topic-edit" onSubmit={submit}>
      <h1>{title}</h1>
      <fieldset disabled={locked}>
        <label>Tên chủ đề<input name="name" required value={name} placeholder="Nhập tên chủ đề"
          onChange={event => setName(event.target.value)}/></label>
        {topic && status}
      </fieldset>
      {active === 'false' && <p>Ngừng dùng chỉ ảnh hưởng nguồn câu cho lượt thi mới.</p>}
      <div className="bopts"><button className="vbtn" type="button" onClick={onCancel}>Hủy</button>
        <button className="vbtn navy" type="submit" disabled={locked}>Lưu chủ đề</button></div>
    </form>;
  }

  /** @brief Bản thử dùng state riêng, không nằm trong form gửi đáp án. */
  const preview = (big: boolean) => <>
    <div className="wbody">
      <h3 className={prompt.trim() ? '' : 'faded'}>{prompt.trim() ? prompt : 'Nội dung câu hỏi sẽ hiện ở đây.'}</h3>
      <p>Chọn một đáp án</p>
      {choices.map(c => <label className={'opt ' + (options[c].trim() ? '' : 'faded')} key={c}>
        <input type="radio" name={big ? 'expandedTrial' : 'trial'} value={c} disabled={!options[c].trim()}
          checked={trial === c} onChange={() => setTrial(c)}/>
        <strong>{c}</strong><span>{options[c].trim() ? options[c] : 'Phương án ' + c}</span><em><Icon name="check"/></em>
      </label>)}
    </div>
    <div className="wbottom"><span>{trial ? 'Bạn đang chọn thử ' + trial : 'Chọn thử như khi làm bài'}</span>
      <button disabled={!trial} onClick={() => setTrial(null)}>Bỏ chọn</button></div>
  </>;
  const bytes = encoder.encode(prompt).length;
  return <>
    <header className="l-hero"><h1>{title}{question && ' #' + question.question_id}</h1>
      <div className="bflex">
        <button className="vbtn" onClick={onCancel}>Hủy</button>
        <button className="vbtn quick18" onClick={() => setZoom(true)}>Xem trước</button>
        <button className="vbtn navy" type="submit" form="editor" disabled={locked} aria-label="Lưu câu hỏi">
          <Icon name="save"/>{question ? 'Lưu thay đổi' : 'Lưu câu hỏi'}</button>
      </div>
    </header>
    <div className="wgrid">
      <form id="editor" className="l-box ed bank-editor" noValidate onSubmit={submit} onChange={event => {
        const field = event.target.getAttribute('name') ?? '';
        const error = event.target instanceof HTMLTextAreaElement ? byteError(event.target.value, field === 'prompt' ? 4096 : 1024) : '';
        if (errors[field] || error) {
          setErrors(current => ({ ...current, [field]: error }));
        }
      }}>
        {Object.values(errors).some(Boolean) && <div className="bank-form-errors balert" role="alert">Kiểm tra các mục được đánh dấu trước khi lưu.</div>}
        <fieldset disabled={locked}>
          <div className="wfields">
            <label>Chủ đề<span className="bselect"><select name="topic_id" required value={topicId}
              aria-invalid={!!errors.topic_id} aria-describedby="error-topic" onChange={e => setTopicId(e.target.value)}>
              <option value="">Chọn chủ đề</option>
              {topics.map(t => <option key={t.topic_id} value={t.topic_id}>{t.name}{!t.active && ' (ngừng dùng)'}</option>)}
            </select><Icon name="down"/></span><span id="error-topic" className="err18">{errors.topic_id}</span></label>
            <label>Độ khó<span className="bselect"><select name="difficulty" value={difficulty}
              onChange={e => setDifficulty(e.target.value as QuestionDraft['difficulty'])}>
              {Object.entries(difficultyLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select><Icon name="down"/></span></label>
            {status}
          </div>
          <div><div className="bline"><label htmlFor="prompt17">Nội dung câu hỏi</label>
            <small>{bytes.toLocaleString('vi-VN')} / 4.096 byte</small></div>
            <textarea name="prompt" id="prompt17" placeholder="Nhập nội dung câu hỏi…" required value={prompt}
              aria-invalid={!!errors.prompt} aria-describedby="error-prompt" onChange={e => setPrompt(e.target.value)}/>
            <span id="error-prompt" className="err18">{errors.prompt}</span></div>
          <div className="wanswers">
            <div className="bline"><b>Phương án trả lời</b><small>Tối đa 1.024 byte mỗi phương án · Chọn một đáp án đúng</small></div>
            {choices.map(c => <div className="wopt bank-option" key={c} data-correct={correct === c}>
              <span className="tag18">{c}</span>
              <textarea name={c} required rows={1} aria-label={'Phương án ' + c} placeholder={'Nhập phương án ' + c + '…'}
                aria-invalid={!!errors[c]} aria-describedby={'error-' + c} value={options[c]}
                onChange={e => setOptions({ ...options, [c]: e.target.value })}/>
              <label className="bank-correct-label" title={'Chọn ' + c + ' làm đáp án đúng'}>
                <input type="radio" name="correct_option" required value={c} aria-label={'Đáp án đúng ' + c}
                  checked={correct === c} onChange={() => setCorrect(c)} aria-invalid={!!errors.correct_option}
                  aria-describedby="error-key"/><em><Icon name="check"/></em>
              </label>
              <span id={'error-' + c} className="err18">{errors[c]}</span>
            </div>)}
            <span className="err18" id="error-key">{errors.correct_option}</span>
          </div>
          <div className="bnote"><Icon name="info"/>{active === 'false' ? 'Câu hỏi tạm ngừng sẽ không xuất hiện trong đề mới.'
            : topics.some(t => t.topic_id === topicId && !t.active) ? 'Chủ đề đã ngừng dùng. Đổi chủ đề hoặc tạm ngừng câu hỏi.'
            : 'Thay đổi chỉ áp dụng cho đề mới. Đề đã phát được giữ nguyên.'}</div>
        </fieldset>
      </form>
      <section className="l-box wpreview" aria-label="Bản xem trước">
        <div className="whead"><div className="bflex"><Icon name="monitor"/>Góc nhìn thí sinh</div>
          <button className="bico" onClick={() => setZoom(true)} aria-label="Mở rộng bản xem trước"><Icon name="expand"/></button>
        </div>{preview(false)}
      </section>
    </div>
    {zoom && <BankDialog title="Góc nhìn thí sinh" variant="big18" close={() => setZoom(false)}>{preview(true)}</BankDialog>}
  </>;
}
