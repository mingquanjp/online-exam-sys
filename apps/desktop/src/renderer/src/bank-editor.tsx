import { useState, type FormEvent } from 'react';
import type { AdminTopic, Choice, QuestionDraft, QuestionListItem } from '../../shared/desktop-api';

export const difficultyLabels = { EASY: 'Dễ', MEDIUM: 'Trung bình', HARD: 'Khó' };
const choices: Choice[] = ['A', 'B', 'C', 'D'];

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
  const [active, setActive] = useState(String(editor.item?.active ?? ''));

  /** @brief Gửi nội dung form; main và server kiểm lại kiểu, kích thước byte và quyền. */
  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (locked) {
      return;
    }
    if (editor.kind === 'topic') {
      onSaveTopic(name, active === 'true');
    } else if (correct !== '' && active !== '') {
      onSaveQuestion({ topic_id: topicId, difficulty, prompt, options, correct_option: correct, active: active === 'true' });
    }
  }

  const target = editor.kind === 'topic' ? 'chủ đề' : 'câu hỏi';
  return <form className="bank-panel bank-editor" onSubmit={submit}>
    <h2>{editor.item === null ? 'Thêm' : 'Sửa'} {target}</h2>
    <fieldset disabled={locked}>
      {editor.kind === 'topic' && <label>Tên chủ đề<input name="name" required value={name}
        onChange={(event) => setName(event.target.value)} /></label>}
      {editor.kind === 'question' && <>
        <label>Chủ đề<select name="topic_id" required value={topicId} onChange={(event) => setTopicId(event.target.value)}>
          <option value="">Chọn chủ đề</option>
          {topics.map((item) => <option key={item.topic_id} value={item.topic_id}>
            {item.name}{!item.active && ' (ngừng dùng)'}</option>)}
        </select></label>
        <label>Độ khó<select name="difficulty" value={difficulty}
          onChange={(event) => setDifficulty(event.target.value as QuestionDraft['difficulty'])}>
          {Object.entries(difficultyLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        <label>Nội dung câu hỏi<textarea name="prompt" required rows={3} value={prompt}
          onChange={(event) => setPrompt(event.target.value)} /></label>
        <div className="bank-options" role="group" aria-label="Phương án và đáp án đúng">
          {choices.map((choice) => <div className="bank-option" key={choice}>
            <label>Phương án {choice}<textarea name={choice} required rows={2} value={options[choice]}
              onChange={(event) => setOptions({ ...options, [choice]: event.target.value })} /></label>
            <label><input type="radio" name="correct_option" required value={choice} checked={correct === choice}
              onChange={() => setCorrect(choice)} /> Đáp án {choice} đúng</label>
          </div>)}
        </div>
      </>}
      {(editor.kind === 'question' || editor.item !== null) && <label>Trạng thái
        <select name="active" required value={active} onChange={(event) => setActive(event.target.value)}>
          <option value="">Chọn trạng thái</option><option value="true">Đang dùng</option><option value="false">Ngừng dùng</option>
        </select>
      </label>}
      {active === 'false' && <p>Ngừng dùng chỉ ảnh hưởng nguồn câu cho lượt thi mới.</p>}
    </fieldset>
    <div className="bank-actions">
      <button className="bank-button" type="button" onClick={onCancel}>Quay lại</button>
      <button className="bank-button primary" type="submit" disabled={locked}>Lưu {target}</button>
    </div>
  </form>;
}
