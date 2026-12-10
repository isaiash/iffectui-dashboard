import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { cn } from '@iffectui/lib/utils';

export function Markdown({ text, className }: { text: string; className?: string }) {
  return <div className={cn('dash-md', className)}><ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown></div>;
}
