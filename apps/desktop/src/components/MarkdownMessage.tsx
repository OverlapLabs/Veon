import {
  Children,
  cloneElement,
  isValidElement,
  useMemo,
  type ReactElement,
  type ReactNode,
} from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

interface MarkdownMessageProps {
  text: string;
  participantNames: string[];
}

function renderMentionText(text: string, participantNames: string[]): ReactNode {
  const names = participantNames
    .filter((name) => name.trim().length > 0)
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

  if (names.length === 0) return text;

  const pattern = new RegExp(
    `(?<![A-Za-z0-9_])(@(?:${names.join('|')}))(?=$|[^A-Za-z0-9_-])`,
    'gi',
  );
  const parts: ReactNode[] = [];
  let cursor = 0;

  for (const match of text.matchAll(pattern)) {
    const mention = match[0];
    const start = match.index ?? 0;
    if (start > cursor) parts.push(text.slice(cursor, start));
    parts.push(
      <span key={`${start}-${mention}`} className="msg-mention">
        {mention}
      </span>,
    );
    cursor = start + mention.length;
  }

  if (cursor === 0) return text;
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

function highlightMentionChildren(children: ReactNode, participantNames: string[]): ReactNode {
  return Children.map(children, (child) => {
    if (typeof child === 'string') return renderMentionText(child, participantNames);
    if (!isValidElement(child)) return child;

    const element = child as ReactElement<{ children?: ReactNode; className?: string }>;
    const tagName = typeof element.type === 'string' ? element.type : '';
    if (
      tagName === 'code' ||
      tagName === 'pre' ||
      tagName === 'a' ||
      (tagName === 'span' && element.props.className === 'msg-mention')
    ) {
      return child;
    }
    if (!('children' in element.props)) return child;

    return cloneElement(element, {
      children: highlightMentionChildren(element.props.children, participantNames),
    });
  });
}

function safeExternalHref(href: string | undefined): string | null {
  if (!href) return null;
  try {
    const url = new URL(href, window.location.href);
    if (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'mailto:') {
      return url.toString();
    }
  } catch {
    return null;
  }
  return null;
}

export function MarkdownMessage({ text, participantNames }: MarkdownMessageProps) {
  const components = useMemo<Components>(() => {
    const inline = (children: ReactNode) =>
      highlightMentionChildren(children, participantNames);

    return {
      p: ({ children }) => <p className="md-paragraph">{inline(children)}</p>,
      h1: ({ children }) => <h1 className="md-heading md-heading-1">{inline(children)}</h1>,
      h2: ({ children }) => <h2 className="md-heading md-heading-2">{inline(children)}</h2>,
      h3: ({ children }) => <h3 className="md-heading md-heading-3">{inline(children)}</h3>,
      h4: ({ children }) => <h4 className="md-heading md-heading-4">{inline(children)}</h4>,
      li: ({ children }) => <li>{inline(children)}</li>,
      th: ({ children }) => <th>{inline(children)}</th>,
      td: ({ children }) => <td>{inline(children)}</td>,
      blockquote: ({ children }) => <blockquote className="md-blockquote">{children}</blockquote>,
      ul: ({ children }) => <ul className="md-list md-list-unordered">{children}</ul>,
      ol: ({ children }) => <ol className="md-list md-list-ordered">{children}</ol>,
      table: ({ children }) => (
        <div className="md-table-wrap">
          <table>{children}</table>
        </div>
      ),
      pre: ({ children }) => <pre className="md-code-block">{children}</pre>,
      code: ({ children, className }) => (
        <code className={className ?? 'md-inline-code'}>{children}</code>
      ),
      a: ({ children, href }) => {
        const safeHref = safeExternalHref(href);
        return safeHref ? (
          <a href={safeHref} target="_blank" rel="noreferrer">
            {children}
          </a>
        ) : (
          <span>{children}</span>
        );
      },
      input: ({ checked, type }) => (
        <input
          className="md-task-checkbox"
          type={type}
          checked={Boolean(checked)}
          disabled
          readOnly
          aria-label={checked ? '已完成' : '未完成'}
        />
      ),
      hr: () => <hr className="md-rule" />,
    };
  }, [participantNames]);

  return (
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={components} skipHtml>
      {text}
    </ReactMarkdown>
  );
}
