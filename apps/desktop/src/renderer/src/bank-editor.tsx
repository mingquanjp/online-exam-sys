/** @file Giữ bản nháp chỉnh sửa chủ đề hoặc câu hỏi cho tới khi người dùng gửi form. */

import { useState, type FormEvent } from 'react';
import type { AdminTopic, Choice, QuestionDraft, QuestionListItem } from '../../shared/desktop-api';

export const difficultyLabels = { EASY: 'Dễ', MEDIUM: 'Trung bình', HARD: 'Khó' };
const choices: Choice[] = ['A', 'B', 'C', 'D'];
const requiredMessages: Record<string, string> = {
  topic_id: 'Chọn chủ đề.', prompt: 'Nhập nội dung câu hỏi.',
  A: 'Nhập nội dung phương án A.', B: 'Nhập nội dung phương án B.',
  C: 'Nhập nội dung phương án C.', D: 'Nhập nội dung phương án D.',
  correct_option: 'Chọn 1 đáp án đúng cho câu hỏi.',
};

export type BankEditor = { kind: 'topic'; item: AdminTopic | null }
  | { kind: 'question'; item: QuestionListItem | null };

interface EditorProps {
  editor: BankEditor;
  topics: AdminTopic[];
  locked: boolean;
  onCancel(): void;
  onSaveTopic(name: string, active: boolean): void;
  onSaveQuestion(draft: QuestionDraft): void;
}

/**
 * @brief Sửa bản đã đọc hoặc nhập mới. Component được tạo lại khi người dùng tải phiên bản mới.
 * @param props Bản hiện hành, chủ đề và callback lưu/hủy của màn ngân hàng.
 * @return Form quản trị dùng callback và kiểm dữ liệu của bridge/server hiện có.
 */
export function BankEditorForm({ editor, topics, locked, onCancel, onSaveTopic, onSaveQuestion }: EditorProps) {
  const question = editor.kind === 'question' ? editor.item : null;
  const topic = editor.kind === 'topic' ? editor.item : null;
  const [name, setName] = useState(topic?.name ?? '');
  const [topicId, setTopicId] = useState(question?.topic_id ?? '');
  const [difficulty, setDifficulty] = useState(question?.difficulty ?? 'EASY');
  const [prompt, setPrompt] = useState(question?.prompt ?? '');
  const [options, setOptions] = useState(question?.options ?? { A: '', B: '', C: '', D: '' });
  const [correct, setCorrect] = useState<Choice | ''>(question?.correct_option ?? '');
  let initialActive = String(editor.item?.active ?? '');
  if (editor.kind === 'question' && editor.item === null) {
    initialActive = 'true';
  }
  const [active, setActive] = useState(initialActive);
  const [errors, setErrors] = useState<Record<string, string>>({});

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
      setErrors(missing);
      if (!form.checkValidity()) {
        form.querySelector<HTMLElement>('input:invalid, select:invalid, textarea:invalid')?.focus();
        return;
      }
    }
    if (editor.kind === 'topic') {
      onSaveTopic(name, active === 'true');
    } else if (correct !== '' && active !== '') {
      onSaveQuestion({ topic_id: topicId, difficulty, prompt, options, correct_option: correct, active: active === 'true' });
    }
  }

  let target = 'chủ đề';
  let title = 'Thêm chủ đề';
  let formClass = 'bank-panel bank-editor';
  if (editor.kind === 'question') {
    target = 'câu hỏi';
    title = 'Thêm câu hỏi';
    formClass += ' bank-question-editor';
  }
  if (editor.item !== null) {
    title = 'Sửa ' + target;
  }

  return <form className={formClass} onSubmit={submit} noValidate={editor.kind === 'question'} onChange={(event) => {
    const control = event.target;
    if (control instanceof HTMLInputElement || control instanceof HTMLSelectElement || control instanceof HTMLTextAreaElement) {
      if (errors[control.name]) {
        setErrors((current) => ({ ...current, [control.name]: '' }));
      }
    }
  }}>
    <h2>{title}</h2>
    {Object.values(errors).some(Boolean) && <div className="bank-form-errors" role="alert">
      <strong>Kiểm tra các mục sau trước khi lưu:</strong>
      <ul>{Object.keys(requiredMessages).filter((field) => errors[field]).map((field) => {
        let id = 'bank-field-' + field;
        if (field === 'correct_option') {
          id = 'bank-correct-A';
        }
        return <li key={field}><a href={'#' + id} onClick={(event) => {
          event.preventDefault();
          document.getElementById(id)?.focus();
        }}>{errors[field]}</a></li>;
      })}</ul>
    </div>}
    <fieldset disabled={locked}>
      {editor.kind === 'topic' && <label>Tên chủ đề<input name="name" required value={name}
        onChange={(event) => setName(event.target.value)} /></label>}
      {editor.kind === 'question' && <>
        <div className="bank-editor-meta">
          <label>Chủ đề<select id="bank-field-topic_id" name="topic_id" required value={topicId}
            aria-invalid={Boolean(errors.topic_id)} aria-describedby="bank-error-topic_id" onChange={(event) => setTopicId(event.target.value)}>
            <option value="">Chọn chủ đề</option>
            {topics.map((item) => <option key={item.topic_id} value={item.topic_id}>
              {item.name}{!item.active && ' (ngừng dùng)'}</option>)}
          </select><span className="bank-field-error" id="bank-error-topic_id">{errors.topic_id}</span></label>
          <label>Độ khó<select name="difficulty" value={difficulty}
            onChange={(event) => setDifficulty(event.target.value as QuestionDraft['difficulty'])}>
            {Object.entries(difficultyLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
        </div>
        <label>Nội dung câu hỏi<textarea id="bank-field-prompt" name="prompt" required rows={3} value={prompt}
          aria-invalid={Boolean(errors.prompt)} aria-describedby="bank-error-prompt" onChange={(event) => setPrompt(event.target.value)} />
          <span className="bank-field-error" id="bank-error-prompt">{errors.prompt}</span></label>
        <p className="bank-editor-hint">Các trường nội dung và cả 4 phương án đều bắt buộc.</p>
        <fieldset className="bank-options" aria-describedby="bank-answer-hint bank-error-correct_option">
          <legend>Phương án trả lời</legend>
          <div className="bank-options-heading"><p id="bank-answer-hint" className="bank-editor-hint">Nhập đủ 4 phương án và chọn duy nhất 1 đáp án đúng.</p>
            <span className="bank-answer-status" role="status">{correct === '' ? 'Chưa chọn đáp án đúng' : 'Đáp án đúng: ' + correct}</span></div>
          {choices.map((choice) => <div className="bank-option" data-correct={correct === choice} key={choice}>
            <label className="bank-option-letter" htmlFor={'bank-field-' + choice}>{choice}</label>
            <div className="bank-option-content">
              <label className="bank-option-name" htmlFor={'bank-field-' + choice}>Nội dung phương án {choice}</label>
              <textarea id={'bank-field-' + choice} name={choice} required rows={2} value={options[choice]}
                aria-invalid={Boolean(errors[choice])} aria-describedby={'bank-error-' + choice}
                onChange={(event) => setOptions({ ...options, [choice]: event.target.value })} />
              <p className="bank-field-error" id={'bank-error-' + choice}>{errors[choice]}</p>
            </div>
            <label className="bank-correct-label"><input id={'bank-correct-' + choice} type="radio" name="correct_option" required value={choice}
              checked={correct === choice} aria-invalid={Boolean(errors.correct_option)} aria-describedby="bank-answer-hint bank-error-correct_option"
              onChange={() => setCorrect(choice)} /> Đáp án đúng<span className="bank-option-name"> {choice}</span></label>
          </div>)}
          <p className="bank-field-error" id="bank-error-correct_option">{errors.correct_option}</p>
        </fieldset>
        <label className="bank-usage"><input type="checkbox" name="active" checked={active === 'true'}
          onChange={(event) => setActive(String(event.target.checked))} />
          <span><strong>Cho phép chọn câu này vào đề mới</strong><span className="bank-editor-hint">Bỏ chọn để lưu câu hoàn chỉnh vào ngân hàng nhưng chưa đưa vào nguồn sinh đề.<br />Không ảnh hưởng các đề và kết quả đã có.</span></span>
        </label>
      </>}
      {editor.kind === 'topic' && editor.item !== null && <label>Trạng thái
        <select name="active" required value={active} onChange={(event) => setActive(event.target.value)}>
          <option value="">Chọn trạng thái</option><option value="true">Đang dùng</option><option value="false">Ngừng dùng</option>
        </select>
      </label>}
      {editor.kind === 'topic' && active === 'false' && <p>Ngừng dùng chỉ ảnh hưởng nguồn câu cho lượt thi mới.</p>}
    </fieldset>
    <div className="bank-actions">
      {editor.kind === 'question' && <p className="bank-editor-hint">Chỉ lưu khi bạn bấm nút. Đề đã tạo và điểm đã chấm được giữ nguyên.</p>}
      <button className="bank-button" type="button" onClick={onCancel}>Hủy</button>
      <button className="bank-button primary" type="submit" disabled={locked}>Lưu {target}</button>
    </div>
  </form>;
}
