import { useState } from 'react';
import { Check, CornerUpLeft, X } from 'lucide-react';
import type { ReplyTarget } from '../store/useVeonStore';
import { multiAnswer, type ReplyOption } from '../utils/reply';

interface Props {
  quote: Pick<ReplyTarget, 'senderName' | 'seq' | 'question' | 'excerpt' | 'quoteOnly'>;
  saved: boolean;
  busy: boolean;
  text: string;
  options: ReplyOption[];
  onCancel: () => void;
  onFill: (next: string) => void;
}

export function ReplyPreview({ quote, saved, busy, text, options, onCancel, onFill }: Props) {
  const [expanded, setExpanded] = useState(false);
  const original = quote.question?.text ?? quote.excerpt;
  const cancel = saved ? '取消回复并恢复草稿' : '取消关联回复';
  const label = expanded ? '收起原问题' : '查看原问题';
  const multiple = !!options[0]?.multiple;
  const mention = '@' + quote.senderName;
  const answer = text.slice(mention.length).trim();
  const selected = multiple ? options.filter((o) => o.choice && answer.includes(o.choice)) : [];
  // Custom edits in the composer take precedence over generated text.
  const show = options.length > 0 && text.startsWith(mention) && answer === multiAnswer(selected);
  function fill(option: ReplyOption) {
    const next = options.filter((other) => selected.includes(other) !== (other === option));
    onFill(mention + ' ' + (multiple ? multiAnswer(next) : option.text));
  }
  return (
    <>
      <div className="composer-reply-banner" role="status">
        <button type="button" className="composer-reply-banner-text" title={label} aria-expanded={expanded}
          aria-label={label + ' · ' + quote.senderName} onClick={() => setExpanded(!expanded)}>
          <CornerUpLeft size={13} aria-hidden />
          <strong>{quote.quoteOnly ? '引用 ' : '回复 @'}{quote.senderName}</strong>
          <span className="composer-reply-seq">#{quote.question?.seq ?? quote.seq}</span>
          {!expanded && <span className="composer-reply-excerpt">{quote.excerpt}</span>}
        </button>
        {saved && <small>已保留草稿</small>}
        <button type="button" className="icon-btn" aria-label={cancel} title={cancel} disabled={busy} onClick={onCancel}>
          <X size={13} />
        </button>
      </div>
      {expanded && <div className="reply-original" tabIndex={0}>{original}</div>}
      {show && (
        <div className="reply-options" role="group" aria-label="填入回复草稿">
          {multiple && <small>可多选</small>}
          {options.map((option) => (
            <button type="button" key={option.label} className="btn btn-secondary btn-sm"
              aria-pressed={multiple ? selected.includes(option) : undefined} disabled={busy}
              title={'填入回复 · ' + option.label} onClick={() => fill(option)}>
              {selected.includes(option) && <Check size={13} aria-hidden />}
              <span>{option.label}</span>
            </button>
          ))}
        </div>
      )}
    </>
  );
}
