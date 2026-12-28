import { PhoneCall } from 'lucide-react';
import { MarkdownMessage } from './MarkdownMessage';

interface Props {
  content: string;
  participantNames: string[];
}

export function OpeningCardMessage({ content, participantNames }: Props) {
  return (
    <div className="opening-brief-card">
      <div className="opening-brief-head">
        <PhoneCall size={13} />
        <span>开场问题</span>
      </div>
      <div className="msg-text">
        <MarkdownMessage text={content} participantNames={participantNames} />
      </div>
    </div>
  );
}
