import { MessageCircle } from 'lucide-react';
import { MarkdownMessage } from './MarkdownMessage';

interface Props {
  content: string;
  participantNames: string[];
}

const LEADING_OPENING_HEADING = /^\*\*开场问题\*\*\s*\n+/;

export function OpeningCardMessage({ content, participantNames }: Props) {
  const body = content.replace(LEADING_OPENING_HEADING, '');
  return (
    <div className="opening-brief-card">
      <div className="opening-brief-head">
        <MessageCircle size={13} />
        <span>开场问题</span>
      </div>
      <div className="msg-text">
        <MarkdownMessage text={body} participantNames={participantNames} />
      </div>
    </div>
  );
}
